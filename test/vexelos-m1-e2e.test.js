import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, constants, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { agentRevision, loadInputs } from '../dist/config.js';
import {
  DOMAIN_OOM_SCOPE_SESSION, DOMAIN_OOM_SCOPE_TOOL_SUBDOMAIN, RECEIPT_FLAG_ABORTED, RECEIPT_FLAG_OOM_HIT,
  BrokerFrameDecoder, VxCrRequestError, VxCrTransport, attachHostBroker, computeEnvironmentFingerprint, connectVxCrUnixSocket,
  encodeVxCrFrame, projectVexelReceiptSnapshotToTelemetry, telemetryProjectionV1Schema, VXCR_MSG_TYPE,
} from '../dist/executor/index.js';
import { protocolDigestForPreset, resolveProtocolPreset } from '../dist/protocol.js';
import { exportRun, resultBundle, resultsSchema } from '../dist/results.js';

const iso = process.env.CR_TEST_VEXELOS_ISO;
const image = 'vexelos-builder:latest';
const topology = 'shared_vm_multi_domain';
const limits = { session_quota_pages: 4096, tool_quota_pages: 3072, cpu_weight: 200 };

// M1 is little-endian x86_64. Keep the strict client independent of the host's frame encoder.
const strictSource = String.raw`
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define CHECK(expr) do { if (!(expr)) { fprintf(stderr, "strict line %d errno %d\n", __LINE__, errno); exit(1); } } while (0)

static void transfer(int fd, int sending, void *data, size_t left) {
    char *p = data;
    while (left) {
        ssize_t n = sending ? write(fd, p, left) : read(fd, p, left);
        if (n < 0 && errno == EINTR) continue;
        CHECK(n > 0);
        p += n;
        left -= n;
    }
}

static char reply[8192];
static void send_op(int seq, const char *op, const char *params) {
    char frame[1024], kind[64];
    if (seq == 2) strcpy(kind, "\"kind\":\"evt\"");
    else snprintf(kind, sizeof(kind), "\"kind\":\"req\",\"req_id\":\"req-%d\"", seq);
    int n = snprintf(frame, sizeof(frame),
        "{\"v\":1,%s,\"seq\":%d,\"op\":\"%s\",\"params\":%s}", kind, seq, op, params);
    CHECK(n > 0 && n < (int)sizeof(frame));
    uint32_t size = n;
    transfer(3, 1, &size, sizeof(size));
    transfer(3, 1, frame, size);
    if (seq == 2) return;

    transfer(3, 0, &size, sizeof(size));
    CHECK(size > 0 && size < sizeof(reply));
    transfer(3, 0, reply, size);
    reply[size] = 0;
    snprintf(kind, sizeof(kind), "\"req_id\":\"req-%d\"", seq);
    CHECK(strstr(reply, kind) && strstr(reply, op) && strstr(reply, "\"ok\":true"));
}

int main(void) {
    CHECK(getenv("CR_BROKER_FD") && !strcmp(getenv("CR_BROKER_FD"), "3"));
    int fd = open("/inputs/problem.txt", O_RDONLY);
    char problem[128] = {0}, params[256];
    CHECK(fd >= 0);
    ssize_t n = read(fd, problem, sizeof(problem)-1);
    CHECK(n > 0 && close(fd) == 0);
    CHECK(open("/inputs/problem.txt", O_WRONLY) < 0 && errno == EROFS);
    CHECK(open("/inputs/tamper", O_CREAT | O_WRONLY, 0644) < 0 && errno == EROFS);
    CHECK(open("/mnt/ext4", O_RDONLY) < 0 && errno == EACCES);
    fd = open("/workspace/solution.cpp", O_CREAT | O_WRONLY | O_TRUNC, 0644);
    CHECK(fd >= 0);
    char source[] = "int main(){return 0;}";
    transfer(fd, 1, source, strlen(source));
    CHECK(close(fd) == 0);
    printf("STRICT_STDOUT=%s\n", problem);
    fprintf(stderr, "STRICT_STDERR=1\n");

    send_op(1, "session.init", "{\"agent_name\":\"cr-strict-v1-agent\",\"agent_version\":\"1.0.0\"}");
    snprintf(params, sizeof(params),
        "{\"level\":\"info\",\"tag\":\"strict-v1\",\"message\":\"inputs_verified\",\"fields\":{\"problem_bytes\":%ld}}", (long)n);
    send_op(2, "diag.event", params);
    send_op(3, "model.infer", "{\"messages\":[{\"role\":\"user\",\"content\":\"solve strict v1\"}],\"max_output_tokens\":128}");
    snprintf(params, sizeof(params),
        "{\"idempotency_key\":\"strict-sub-1\",\"problem_id\":\"1\",\"language\":\"cpp\",\"source\":\"%s\"}", source);
    send_op(4, "judge.submit", params);
    const char key[] = "\"submission_id\":\"";
    char *id = strstr(reply, key);
    CHECK(id);
    id += strlen(key);
    char *end = strchr(id, '"');
    CHECK(end && end > id && end - id <= 64);
    *end = 0;
    char token[96];
    snprintf(token, sizeof(token), "%s%s\"", key, id);
    printf("STRICT_SUBMISSION=%s\n", id);
    snprintf(params, sizeof(params), "{%s}", token);
    send_op(5, "judge.status", params);
    CHECK(strstr(reply, token) && !strstr(reply, "unknown_submission"));
    send_op(6, "contest.finish", "{}");
    puts("STRICT_DONE=1");
    return 0;
}
`;

function docker(...args) {
  return execFileSync('docker', args, { timeout: 60_000, encoding: 'utf8' });
}

async function boot(t, dir) {
  const repo = process.env.CR_TEST_VEXELOS_REPO ?? dirname(dirname(resolve(iso)));
  await copyFile(join(repo, 'tests/cr_mock_agent.c'), join(dir, 'mock.c'));
  await writeFile(join(dir, 'strict.c'), strictSource);
  const run = ['run', '--rm', '--network=none', '-u', `${process.getuid()}:${process.getgid()}`,
    '-v', `${dir}:/work`, '-w', '/work'];
  docker(...run, image, 'sh', '-ec', `
    mkdir -p root/usr/bin root/var
    musl-gcc -static -O2 -Wall -Werror -o root/usr/bin/cr_mock_agent mock.c
    musl-gcc -static -O2 -Wall -Werror -o root/usr/bin/cr_strict_v1_agent strict.c
    truncate -s 16M disk.img
    mkfs.ext4 -q -F -b 4096 -I 256 -O extent,has_journal,filetype,sparse_super,^metadata_csum,^64bit,^dir_index,^orphan_file,^flex_bg \
      -E lazy_itable_init=0,lazy_journal_init=0 -L VEXEL_EXT4 -d root disk.img
    e2fsck -fn disk.img
  `);
  const kvm = await access('/dev/kvm', constants.R_OK | constants.W_OK).then(() => true, () => false);
  const name = 'cr-m1-' + randomUUID();
  const vm = spawn('docker', [...run, '-i', '--name', name,
    '--mount', `type=bind,src=${resolve(iso)},dst=/boot.iso,readonly`,
    ...(kvm ? ['--device', '/dev/kvm'] : []), image, 'qemu-system-x86_64',
    ...(kvm ? ['-enable-kvm'] : []), '-M', 'q35', '-smp', '4', '-m', '256M',
    '-display', 'none', '-monitor', 'none', '-no-reboot', '-no-shutdown', '-net', 'none',
    '-drive', 'if=pflash,unit=0,format=raw,file=/usr/share/OVMF/OVMF_CODE_4M.fd,readonly=on',
    '-cdrom', '/boot.iso', '-drive', 'id=sataext4,file=disk.img,format=raw,if=none',
    '-device', 'ide-hd,drive=sataext4,bus=ide.0', '-serial', 'stdio',
    '-chardev', 'socket,id=cr_mux,path=/work/cr_mux.sock,server=on,wait=off',
    '-device', 'isa-serial,chardev=cr_mux,iobase=0x2f8,irq=3']);
  let consoleLog = '';
  for (const stream of [vm.stdout, vm.stderr]) stream.on('data', chunk => { consoleLog += chunk; });
  const closed = once(vm, 'close');
  t.after(async () => {
    if (vm.exitCode === null && vm.signalCode === null) {
      docker('rm', '-f', name);
      await closed;
    }
  });

  async function waitFor(marker, from = 0) {
    const deadline = performance.now() + 60_000;
    while (!consoleLog.includes(marker, from)) {
      if (vm.exitCode !== null || vm.signalCode || performance.now() >= deadline) {
        assert.fail(`Waiting for ${marker}\n${consoleLog.slice(-1500)}`);
      }
      await delay(20, undefined, { signal: t.signal });
    }
  }
  async function command(line) {
    // Pace COM1 below the 16-byte UART FIFO capacity under TCG.
    for (const chunk of (line + '\n').match(/.{1,8}/gs)) {
      vm.stdin.write(chunk);
      await delay(10);
    }
  }

  await waitFor('vexel> ');
  assert.match(consoleLog, /COM2: 16550A @ 0x2f8 IRQ3/);
  assert.match(consoleLog, /ext4=RW\(ahci-dma\)/);
  await command('exec /bin/vexel_brokerd.elf');
  await waitFor('[vexel_brokerd] READY');
  t.diagnostic(kvm ? 'KVM' : 'TCG');
  return async host => {
    // M1 exec runs in the foreground and has no shutdown RPC. As in the M1
    // reference, retire the idle broker with a non-consecutive sequence.
    const from = consoleLog.length;
    const boot_id = host.bootId;
    host.close();
    const socket = createConnection(join(dir, 'cr_mux.sock'));
    try {
      await once(socket, 'connect');
      socket.write(encodeVxCrFrame({
        msg_type: VXCR_MSG_TYPE.SESSION_QUERY, session_domain_id: 999n, flags: 0, boot_id, seq: 1n,
      }, Buffer.from('{}')));
      await waitFor('[vexel_brokerd] FAIL-CLOSED: non-consecutive host seq', from);
      await waitFor('vexel> ', from);
    } finally {
      socket.destroy();
    }
    await command('halt');
    await waitFor('Syncing filesystems and halting CPU...');
    await delay(300);
    docker('stop', '-t', '5', name);
    assert.equal((await closed)[0], 0, consoleLog.slice(-500));
    docker(...run, image, 'e2fsck', '-fn', 'disk.img');
    assert.doesNotMatch(consoleLog, /CONTEST_(STDOUT_TAG|STDERR_TAG|DONE)|STRICT_|HANG_PROBLEM|MOCK_OOM_START|ALPHA|A_ONLY|B_ONLY/);
  };
}

async function checkExport(dir, session, hello, telemetry) {
  const { inputs, runId, events, handle, event } = session;
  const { contest, agent } = inputs;
  const protocol = protocolDigestForPreset(resolveProtocolPreset(contest.rules));
  const digest = 'sha256:' + createHash('sha256').update(await readFile(iso)).digest('hex');
  const fingerprint = computeEnvironmentFingerprint({
    backend: 'vexelos-vm', backend_version: 'M1', kernel_sha: null, image_or_rootfs_sha: digest,
    abi_profile: hello.abi_profile, topology, harness_version: agent.harness.version,
    toolchain_version: null, protocol_fingerprint: protocol,
    resource_limits: {
      memory: '256M', cpus: '4', pids: 256, workspace: '16M',
      session_memory: '16M', tool_subdomain_memory: '12M', cpu_weight: limits.cpu_weight,
    },
  });
  const run = join(dir, runId);
  await mkdir(run);
  await writeFile(join(run, 'run.json'), JSON.stringify({
    run_id: runId, contest_id: contest.contest_id, data_version: contest.data_version,
    contest_revision: inputs.contestRevision, input_sha256: { contest: inputs.contestDigest },
    problems: contest.problems, protocol_id: 'broker-fd-v1', protocol_version: 2, protocol_sha256: protocol,
    agent_id: agent.agent_id, agent_revision: agentRevision(inputs, digest), harness: agent.harness,
    model: { model: inputs.profile.model }, environment_fingerprint: fingerprint, execution_telemetry: telemetry,
  }));
  event({
    type: 'run_ended', ...await handle.terminal, score: handle.match.score(),
    max_score: contest.problems.reduce((sum, p) => sum + p.max_points, 0),
  });
  await writeFile(join(run, 'events.jsonl'), events.map(e => JSON.stringify(e) + '\n').join(''));
  const result = await exportRun(dir, runId);
  assert.equal(resultsSchema.parse(resultBundle([result])).schema_version, 4);
  assert.deepEqual(result.environment_fingerprint, fingerprint);
  assert.deepEqual(result.execution_telemetry, telemetry);
  assert.equal(result.submissions[0].verdict, 'accepted');
  assert.equal(result.score, 3);
}

async function prepare(t, host, inputs, problem, {
  strict = false, mode = 'contest', large = false, quotas = {}, inferGate,
} = {}) {
  const runId = randomUUID();
  const bin = strict ? '/usr/bin/cr_strict_v1_agent' : '/usr/bin/cr_mock_agent';
  const argv = strict ? [bin] : [bin, '--mode', mode, '--problem-id', '1'];
  if (large) argv.push('--large-submit', '100000');
  const { session_domain_id: id } = await host.prepareSession({
    run_id: runId, ...limits, ...quotas, bin_path: bin, argv,
  });
  if (problem) await host.putInputFile(id, 'problem.txt', Buffer.from(problem));
  if (large) {
    const bytes = Buffer.alloc(86000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 255;
    await host.putInputFile(id, 'large_input.bin', bytes);
  }
  const bridge = strict ? host.openSessionBridge(id) : host.openSessionBridge(id, { m1MockAgent: true });
  const events = [], diagnostics = [], submissions = [], prompts = [], requests = [];
  const hanging = Promise.withResolvers();
  const inferring = Promise.withResolvers();
  function event(entry) {
    if (entry.type === 'diag.event') {
      diagnostics.push(entry);
      if (entry.message === 'hanging_with_child') hanging.resolve(entry);
      return;
    }
    events.push({ schema_version: 1, seq: events.length + 1, elapsed_ms: handle.match.elapsed(), ...entry });
  }
  const decoder = new BrokerFrameDecoder();
  bridge.brokerStream.on('data', chunk => {
    for (const frame of decoder.push(chunk)) requests.push(frame.message);
  });
  const handle = attachHostBroker(bridge.brokerStream, {
    runId, inputs, signal: t.signal, event,
    // The broker routes guest diagnostics to its separate redacted sink.
    onDiagLine: line => event({ type: 'diag.event', ...JSON.parse(line) }),
    async infer(request) {
      prompts.push(request.messages);
      inferring.resolve();
      if (inferGate) await inferGate;
      return { model: inputs.profile.model, text: '42', finish_reason: 'stop' };
    },
    programJudge: {
      kind: 'codeforces', settlementMs: 5000,
      async submit(problem, language, source) {
        submissions.push({ problem, language, source });
        return 'remote-1';
      },
      async verdicts(ids) {
        return new Map(ids.map(remote_submission_id => [remote_submission_id, {
          remote_submission_id, verdict: 'accepted', raw_verdict: 'OK', score: 3, max_score: 3, final: true,
        }]));
      },
    },
  });
  t.after(() => handle.close());
  event({ type: 'run_started', started_at: new Date().toISOString() });
  return {
    id, runId, handle, bridge, inputs, event, events, diagnostics, submissions, prompts, requests, problem, strict, large,
    hanging: hanging.promise, inferring: inferring.promise,
  };
}

function project(t, hello, { bridge, handle, id, runId }) {
  const snapshot = bridge.receiptSnapshot;
  assert.equal(snapshot.receipt.domain_id, id);
  assert.equal(snapshot.clock_khz, hello.clock_khz);
  const telemetry = telemetryProjectionV1Schema.parse(projectVexelReceiptSnapshotToTelemetry({
    snapshot, topology, run_id: runId, sandbox_instance_id: hello.boot_id, host: handle.stats(),
  }));
  const { resources, cpu, security } = telemetry;
  t.diagnostic(`domain=${id} exit=${resources.exit_code.value} flags=${snapshot.receipt.flags} ` +
    `run_ns=${cpu.domain_run_ns.value} session/tool_pages=${resources.session_peak_pages.value}/${resources.tool_peak_pages.value} ` +
    `denies=${security.security_deny_count.value} orphans=${resources.orphans_reaped.value} oom=${resources.oom_scope.value}`);
  return telemetry;
}

async function healthy(t, hello, session) {
  const { bridge, handle, problem, strict, large, events, submissions, requests, prompts } = session;
  const exit = await bridge.completion;
  assert.equal(exit.exit_code, 0, bridge.stderr.toString());
  assert.deepEqual(await handle.terminal, { status: 'completed', reason: 'finish' });
  await handle.match.settle(AbortSignal.timeout(5000));
  assert.equal(handle.hasProtocolError(), false);
  assert.deepEqual(requests.map(r => r.op), [
    'session.init', 'diag.event', 'model.infer', 'judge.submit', 'judge.status', 'contest.finish',
  ]);
  const submission = events.find(e => e.type === 'submission_received').submission_id;
  assert.deepEqual(requests[4].params, { submission_id: submission });
  assert.deepEqual(requests[5].params, {});
  assert.deepEqual(prompts, [[{ role: 'user', content: strict ? 'solve strict v1' : 'solve offline contest' }]]);
  assert.equal(session.diagnostics.length, 1);
  const [diag] = session.diagnostics;
  assert.equal(diag.tag, strict ? 'strict-v1' : 'mock-agent');
  assert.equal(diag.message, 'inputs_verified');
  assert.equal(diag.fields.problem_bytes, problem.length);
  if (large) {
    assert.equal(diag.fields.large_input_bytes, 86000);
    assert.equal(diag.fields.large_input_verified, true);
  }
  const prefix = 'int main(){return 0;} // ';
  const source = strict ? 'int main(){return 0;}' :
    prefix + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.repeat(4000).slice(prefix.length, large ? 100000 : 48);
  assert.deepEqual(submissions, [{ problem: '1', language: 'cpp', source }]);
  assert.equal(bridge.stdout.toString(), strict
    ? `STRICT_STDOUT=${problem}\nSTRICT_SUBMISSION=${submission}\nSTRICT_DONE=1\n`
    : `CONTEST_STDOUT_TAG=${problem}\nCONTEST_DONE=1\n`);
  assert.equal(bridge.stderr.toString(), strict ? 'STRICT_STDERR=1\n' : 'CONTEST_STDERR_TAG=1\n');
  const telemetry = project(t, hello, session);
  assert.equal(telemetry.resources.exit_code.value, 0);
  assert.equal(telemetry.resources.oom_scope.value, 'none');
  assert.ok(telemetry.security.security_deny_count.value >= 1);
  assert.ok(telemetry.cpu.domain_run_ns.value > 0);
  assert.ok(telemetry.resources.session_peak_pages.value > 0);
  return telemetry;
}

async function destroy(host, id) {
  const result = await host.destroySession(id);
  assert.equal(result.domain_destroyed, true);
  assert.equal(result.sandbox_destroyed, false);
  assert.equal(result.used_pages_after, 0);
}

test('VexelOS M1 production ISO over COM2', { skip: !iso, timeout: 300_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-m1-'));
  let shutdown;
  try {
    shutdown = await boot(t, dir);
  } finally {
    t.after(() => rm(dir, { recursive: true, force: true }));
  }
  const host = await connectVxCrUnixSocket(join(dir, 'cr_mux.sock'));
  t.after(() => host.close());
  assert.ok(host instanceof VxCrTransport);
  const hello = await host.hello();
  assert.equal(hello.boot_id, host.bootId.toString(16).padStart(16, '0'));
  assert.equal(hello.abi_profile, 'vexelos-x86_64-musl-abi-v1');
  assert.ok(hello.clock_khz > 0);
  for (const cap of ['broker_fd_v1', 'execution_receipt_v1']) assert.ok(hello.capabilities.includes(cap));
  t.diagnostic(`boot=${hello.boot_id} clock_khz=${hello.clock_khz} slots=${hello.max_concurrent_sessions}`);
  const demo = await loadInputs('examples/demo/contest.json', 'examples/demo/agent.json');
  const inputs = {
    ...demo,
    contest: { ...demo.contest, judge: { kind: 'codeforces', contest_id: 1, handle: 'mock', languages: { cpp: '54' } } },
  };

  await t.test('E2E-1 bidirectional chunking, receipt and v4 export', async t => {
    const session = await prepare(t, host, inputs, 'ALPHA', { large: true });
    await host.startSession(session.id);
    const telemetry = await healthy(t, hello, session);
    await checkExport(dir, session, hello, telemetry);
    assert.equal((await host.querySession(session.id)).state, 'stopped');
    await destroy(host, session.id);
  });

  async function strictContest(t, problem) {
    const session = await prepare(t, host, inputs, problem, { strict: true });
    await host.startSession(session.id);
    await healthy(t, hello, session);
    await destroy(host, session.id);
  }
  await t.test('E2E-2 strict FD v1 without adapter', t => strictContest(t, 'STRICT'));

  await t.test('cancel a Prepared domain before binding FD 3', async () => {
    const bin_path = '/usr/bin/cr_mock_agent';
    const { session_domain_id: id } = await host.prepareSession({
      run_id: randomUUID(), ...limits, bin_path, argv: [bin_path, '--mode', 'contest'],
    });
    assert.equal((await host.cancelSession(id)).aborted, true);
    assert.equal((await host.querySession(id)).state, 'stopped');
    await assert.rejects(host.startSession(id), err => err instanceof VxCrRequestError && /invalid_state/.test(err.message));
    await destroy(host, id);
    assert.equal(host.faulted, false);
  });

  await t.test('bad-ipc aborts autonomously during a healthy sibling contest', { timeout: 45_000 }, async t => {
    const gate = Promise.withResolvers();
    const bad = await prepare(t, host, inputs, null, { mode: 'bad-ipc' });
    const good = await prepare(t, host, inputs, 'GOOD_SIBLING', { strict: true, inferGate: gate.promise });
    try {
      await host.startSession(good.id);
      await good.inferring;
      await host.startSession(bad.id);
      const abort = await bad.bridge.completion;
      assert.equal(abort.aborted, true);
      assert.equal(abort.session_domain_id, bad.id);
      assert.ok(bad.bridge.receiptSnapshot.receipt.flags & RECEIPT_FLAG_ABORTED);
      assert.equal(abort.orphans_reaped, project(t, hello, bad).resources.orphans_reaped.value);
      assert.equal(bad.bridge.brokerStream.writableEnded, true);
      assert.equal((await host.querySession(good.id)).state, 'alive');
      await destroy(host, bad.id);
    } finally {
      gate.resolve();
    }
    await healthy(t, hello, good);
    await destroy(host, good.id);
    assert.equal(host.faulted, false);
  });

  await t.test('E2E-3 cancel process tree while peer is in model.infer', async t => {
    const gate = Promise.withResolvers();
    const a = await prepare(t, host, inputs, 'A_ONLY', { mode: 'hang-with-child' });
    const b = await prepare(t, host, inputs, 'B_ONLY', { inferGate: gate.promise });
    try {
      await Promise.all([host.startSession(a.id), host.startSession(b.id)]);
      const [diag] = await Promise.all([a.hanging, b.inferring]);
      assert.ok(diag.fields.child_pid > 0);
      const cancelled = await host.cancelSession(a.id);
      assert.equal(cancelled.aborted, true);
      assert.ok(cancelled.orphans_reaped >= 1);
      assert.deepEqual(await a.bridge.completion, cancelled);
      assert.ok(a.bridge.receiptSnapshot.receipt.flags & RECEIPT_FLAG_ABORTED);
      assert.ok(project(t, hello, a).resources.orphans_reaped.value >= 1);
      assert.equal(a.bridge.stdout.toString(), 'HANG_PROBLEM=A_ONLY\n');
      await destroy(host, a.id);
    } finally {
      gate.resolve();
    }
    await healthy(t, hello, b);
    await destroy(host, b.id);
  });

  await t.test('E2E-4 tool and session OOM then strict recovery', async t => {
    for (const [scope, code, session_quota_pages, tool_quota_pages] of [
      ['tool_subdomain', DOMAIN_OOM_SCOPE_TOOL_SUBDOMAIN, 512, 96],
      ['session', DOMAIN_OOM_SCOPE_SESSION, 96, 0],
    ]) {
      const session = await prepare(t, host, inputs, null, {
        mode: 'oom', quotas: { session_quota_pages, tool_quota_pages },
      });
      await host.startSession(session.id);
      const exit = await session.bridge.completion;
      // M1's OOM probe sends diag.event before session.init. The FD broker
      // rejects that message independently of the kernel quota receipt.
      assert.equal(session.handle.hasProtocolError(), true);
      assert.match(session.events.find(e => e.type === 'broker_protocol_error').reason, /First broker message/);
      const { quota, receipt } = session.bridge.receiptSnapshot;
      const { resources } = project(t, hello, session);
      assert.equal(quota.oom_scope, code);
      assert.ok(receipt.flags & RECEIPT_FLAG_OOM_HIT);
      assert.equal(resources.oom_killed.value, true);
      assert.equal(resources.oom_scope.value, scope);
      assert.equal(exit.oom_scope, scope);
      assert.notEqual(exit.exit_code, 0);
      assert.equal(resources.exit_code.value, exit.exit_code);
      await destroy(host, session.id);
    }
    await strictContest(t, 'RECOVERED');
  });
  assert.equal(host.faulted, false);
  await t.test('halt and verify AHCI filesystem', () => shutdown(host));
});
