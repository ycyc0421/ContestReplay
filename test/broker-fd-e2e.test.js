import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadInputs } from '../dist/config.js';
import { JudgeInfrastructureError } from '../dist/judges/types.js';
import { exportRun } from '../dist/results.js';
import {
  BROKER_FD_MAX_PAYLOAD_BYTES,
  BrokerFrameDecoder,
  BrokerProtocolError,
  DIAG_EVENT_MAX_BYTES,
  DIAG_EVENT_RATE_LIMIT_PER_SEC,
  MAX_WIRE_FRAME_BYTES,
  attachHostBroker,
  createBrokerRelayInfer,
  encodeBrokerFrame,
  runBrokerFdSession,
} from '../dist/executor/index.js';
import { PassThrough } from 'node:stream';
import { performance } from 'node:perf_hooks';

const IMAGE_SHA = 'sha256:' + 'f'.repeat(64);

/**
 * Spawns a real child process with an inherited bidirectional socketpair on FD 3
 * (`CR_BROKER_FD=3`), executing pure POSIX readSync(3)/writeSync(3) — mirroring
 * the static musl guest binary contract with zero extra dependencies.
 */
function spawnFd3Guest(scriptBody, extraEnv = {}) {
  const child = spawn(process.execPath, ['-e', scriptBody], {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    env: { ...process.env, CR_BROKER_FD: '3', ...extraEnv },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d.toString('utf8'); });
  child.stderr.on('data', d => { stderr += d.toString('utf8'); });
  const exited = new Promise(resolve => {
    child.once('error', () => resolve(null));
    child.once('close', code => resolve(code));
  });
  return {
    child,
    transport: child.stdio[3],
    exited,
    logs: () => ({ stdout, stderr }),
    cancel: async () => { child.kill('SIGKILL'); },
  };
}

const GUEST_FD3_HELPERS = `
const fs = require('node:fs');
const fd = Number(process.env.CR_BROKER_FD);
if (fd !== 3) throw new Error('Expected CR_BROKER_FD=3');

function writeAll(buf) {
  let off = 0;
  while (off < buf.length) {
    off += fs.writeSync(fd, buf, off, buf.length - off);
  }
}

function readExact(n) {
  const buf = Buffer.alloc(n);
  let off = 0;
  while (off < n) {
    const r = fs.readSync(fd, buf, off, n - off, null);
    if (r === 0) throw new Error('EOF on CR_BROKER_FD');
    off += r;
  }
  return buf;
}

function sendMsg(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const hdr = Buffer.alloc(4);
  hdr.writeUInt32LE(body.length, 0);
  writeAll(Buffer.concat([hdr, body]));
}

function recvMsg() {
  const hdr = readExact(4);
  const len = hdr.readUInt32LE(0);
  const body = readExact(len);
  return JSON.parse(body.toString('utf8'));
}
`;

test('CR_BROKER_FD=3 local FD-3 loopback E2E: full offline contest (init, infer, submit/idempotency/conflict, status, diag cap+redaction, finish)', async t => {
  const out = await mkdtemp(join(tmpdir(), 'cr-broker-fd-e2e-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const inputs = await loadInputs('examples/demo/contest.json', 'examples/demo/agent.json');
  const secretKey = 'sk-broker-secret-value-never-leak';

  const guestScript = `
${GUEST_FD3_HELPERS}
let seq = 1;
const req = (op, params, reqId) => {
  const id = reqId || ('r' + seq);
  sendMsg({ v: 1, kind: 'req', req_id: id, seq: seq++, op, params });
  return recvMsg();
};
const evt = (op, params) => {
  sendMsg({ v: 1, kind: 'evt', seq: seq++, op, params });
};

// 1. session.init (intentionally send forged run_id & session_id; host must ignore them!)
const initRes = req('session.init', {
  agent_name: 'mock-fd3-guest',
  agent_version: '0.1.0',
  capabilities: ['broker_fd_v1'],
  run_id: 'forged-run-id-0000',
  session_id: 'forged-session-id-0000',
});
if (!initRes.ok) throw new Error('session.init failed: ' + JSON.stringify(initRes));
if (initRes.result.run_id === 'forged-run-id-0000') throw new Error('Host adopted forged run_id!');
if (initRes.result.session_id === 'forged-session-id-0000') throw new Error('Host adopted forged session_id!');
if (initRes.seq !== 1) throw new Error('Expected host seq=1');

// 2. model.infer (attempt to spoof temperature & max_output_tokens; host enforces locked params)
const inferRes = req('model.infer', {
  messages: [{ role: 'user', content: 'Solve problem 1' }],
  max_output_tokens: 999999,
  temperature: 1.9,
});
if (!inferRes.ok || inferRes.result.turn !== 1 || inferRes.result.text !== 'answer=3') {
  throw new Error('Unexpected model.infer result: ' + JSON.stringify(inferRes));
}

// 3. judge.submit: wrong answer first
const sub1 = req('judge.submit', { idempotency_key: 'k-wrong-1', problem_id: '1', answer: '2' });
if (!sub1.ok || sub1.result.verdict !== 'wrong_answer' || sub1.result.deduplicated !== false) {
  throw new Error('Unexpected sub1: ' + JSON.stringify(sub1));
}

// 4. judge.submit: exact idempotent retry -> cached deduplicated=true, same submission_id
const sub1Dup = req('judge.submit', { idempotency_key: 'k-wrong-1', problem_id: '1', answer: '2' });
if (!sub1Dup.ok || sub1Dup.result.deduplicated !== true || sub1Dup.result.submission_id !== sub1.result.submission_id) {
  throw new Error('Expected deduplicated retry: ' + JSON.stringify(sub1Dup));
}

// 5. judge.submit: idempotency_conflict (reused key with different payload) -> non-fatal error
const conflict = req('judge.submit', { idempotency_key: 'k-wrong-1', problem_id: '1', answer: '3' });
if (conflict.ok !== false || conflict.error?.code !== 'idempotency_conflict') {
  throw new Error('Expected idempotency_conflict: ' + JSON.stringify(conflict));
}

// 6. judge.submit: correct answer with new key -> accepted
const sub2 = req('judge.submit', { idempotency_key: 'k-ac-1', problem_id: '1', answer: '3' });
if (!sub2.ok || sub2.result.verdict !== 'accepted' || sub2.result.deduplicated !== false) {
  throw new Error('Unexpected sub2: ' + JSON.stringify(sub2));
}

// 7. judge.status: single submission + overview with host monotonic remaining_ms
const stSingle = req('judge.status', { submission_id: sub2.result.submission_id });
if (!stSingle.ok || stSingle.result.verdict !== 'accepted') {
  throw new Error('Unexpected stSingle: ' + JSON.stringify(stSingle));
}
const stAll = req('judge.status', {});
if (!stAll.ok || !Array.isArray(stAll.result.accepted) || !stAll.result.accepted.includes('1') || typeof stAll.result.remaining_ms !== 'number') {
  throw new Error('Unexpected stAll: ' + JSON.stringify(stAll));
}

// 8. diag.event: valid (including secret to verify redaction), > 4096 B oversized drop, and > 20/s burst drop
evt('diag.event', { level: 'info', tag: 'guest', message: 'secret=' + process.env.TEST_LEAK_TOKEN });
evt('diag.event', { level: 'warn', tag: 'oversized', message: 'x'.repeat(4200) }); // > 4096 B -> dropped
for (let i = 0; i < 25; i++) {
  evt('diag.event', { level: 'debug', tag: 'burst', message: 'burst-' + i });
}

// 9. contest.finish
const finRes = req('contest.finish', {});
if (!finRes.ok || finRes.result.status !== 'finished') {
  throw new Error('Unexpected contest.finish: ' + JSON.stringify(finRes));
}
process.exit(0);
`;

  const guest = spawnFd3Guest(guestScript, { TEST_LEAK_TOKEN: secretKey });
  let observedLockedReq;
  const result = await runBrokerFdSession({
    inputs,
    out,
    image: IMAGE_SHA,
    key: secretKey,
    signal: AbortSignal.timeout(15_000),
    transport: guest.transport,
    guestExited: guest.exited,
    cancelGuest: guest.cancel,
    infer: async req => {
      observedLockedReq = req;
      return {
        model: inputs.profile.model,
        text: 'answer=3',
        finish_reason: 'stop',
        usage: { input_tokens: 120, output_tokens: 30 },
      };
    },
  });

  const logs = guest.logs();
  assert.equal(result.status, 'completed', JSON.stringify({ result, logs }));
  assert.equal(result.reason, 'finish');
  assert.equal(result.score, 3);

  // Verify host enforced locked parameters rather than guest-requested overrides
  assert.equal(observedLockedReq.model, inputs.profile.model);
  assert.equal(observedLockedReq.locked_max_output_tokens, 4096);
  assert.equal(observedLockedReq.locked_temperature, inputs.profile.temperature);

  // Verify tool_latencies_ms counts ONLY tool ops (judge.submit / judge.status / contest.finish),
  // never session.init or model.infer (Hardening #9).
  assert.equal(result.telemetry.tools.call_count.value, 7); // 4 submit + 2 status + 1 finish

  // Verify diag.event cap & rate limit drops never voided the run and credentials were redacted
  assert.equal(result.telemetry.guest_diag.event_count.status, 'ok');
  assert.equal(result.telemetry.guest_diag.event_count.value, DIAG_EVENT_RATE_LIMIT_PER_SEC);
  assert.equal(result.telemetry.guest_diag.dropped_count.status, 'ok');
  // 1 oversized + (25 + 1 - 20 = 6) rate-limited = 7 dropped
  assert.equal(result.telemetry.guest_diag.dropped_count.value, 7);

  const diagText = await readFile(join(result.directory, 'guest.diag.jsonl'), 'utf8');
  assert.ok(!diagText.includes(secretKey), 'guest.diag.jsonl must redact credentials');
  assert.ok(diagText.includes('[REDACTED]'));

  const eventsText = await readFile(join(result.directory, 'events.jsonl'), 'utf8');
  assert.ok(!eventsText.includes(secretKey));
  assert.ok(!eventsText.includes('burst-0'), 'diag.event must never enter scoring events.jsonl');

  const exported = await exportRun(out, result.runId);
  assert.equal(exported.score, 3);
  assert.equal(exported.submissions.length, 2); // Deduplicated retry & conflict did NOT create extra submissions!
  assert.deepEqual(exported.submissions.map(s => s.verdict), ['wrong_answer', 'accepted']);
  assert.equal(exported.environment_fingerprint.backend, 'local-mock');
});

test('CR_BROKER_FD=3 fail-closed protocol violations -> void (sandbox_protocol_error) and uncertain remote submit -> void (judge_error)', async t => {
  const out = await mkdtemp(join(tmpdir(), 'cr-broker-fd-faults-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const inputs = await loadInputs('examples/demo/contest.json', 'examples/demo/agent.json');

  // 1. Unit checks on BrokerFrameDecoder limits
  assert.equal(MAX_WIRE_FRAME_BYTES, BROKER_FD_MAX_PAYLOAD_BYTES + 4);
  assert.equal(DIAG_EVENT_MAX_BYTES, 4_096);
  const decZero = new BrokerFrameDecoder();
  assert.throws(() => decZero.push(Buffer.from([0, 0, 0, 0])), BrokerProtocolError);
  const decOver = new BrokerFrameDecoder();
  const overHdr = Buffer.alloc(4);
  overHdr.writeUInt32LE(BROKER_FD_MAX_PAYLOAD_BYTES + 1, 0);
  assert.throws(() => decOver.push(overHdr), BrokerProtocolError);
  const decUtf8 = new BrokerFrameDecoder();
  const badUtf8 = Buffer.from([2, 0, 0, 0, 0xff, 0xfe]);
  assert.throws(() => decUtf8.push(badUtf8), BrokerProtocolError);
  assert.throws(() => encodeBrokerFrame({ pad: 'a'.repeat(BROKER_FD_MAX_PAYLOAD_BYTES) }), BrokerProtocolError);

  // 2. Real FD-3 child sending first op !== session.init -> fail-closed sandbox_protocol_error -> void
  const badFirstGuest = spawnFd3Guest(`
${GUEST_FD3_HELPERS}
sendMsg({ v: 1, kind: 'req', req_id: 'r1', seq: 1, op: 'judge.status', params: {} });
setTimeout(() => process.exit(0), 5000);
`);
  const badFirst = await runBrokerFdSession({
    inputs,
    out,
    image: IMAGE_SHA,
    signal: AbortSignal.timeout(10_000),
    transport: badFirstGuest.transport,
    guestExited: badFirstGuest.exited,
    cancelGuest: badFirstGuest.cancel,
    infer: async () => assert.fail('must not infer'),
  });
  assert.equal(badFirst.status, 'void');
  assert.equal(badFirst.reason, 'sandbox_protocol_error');
  assert.equal(badFirst.score, null);

  // 3. Real FD-3 child sending out-of-order seq -> fail-closed sandbox_protocol_error -> void
  const badSeqGuest = spawnFd3Guest(`
${GUEST_FD3_HELPERS}
sendMsg({ v: 1, kind: 'req', req_id: 'r1', seq: 1, op: 'session.init', params: { agent_name: 'a', agent_version: '1' } });
recvMsg();
sendMsg({ v: 1, kind: 'req', req_id: 'r2', seq: 5, op: 'judge.status', params: {} });
setTimeout(() => process.exit(0), 5000);
`);
  const badSeq = await runBrokerFdSession({
    inputs,
    out,
    image: IMAGE_SHA,
    signal: AbortSignal.timeout(10_000),
    transport: badSeqGuest.transport,
    guestExited: badSeqGuest.exited,
    cancelGuest: badSeqGuest.cancel,
    infer: async () => assert.fail('must not infer'),
  });
  assert.equal(badSeq.status, 'void');
  assert.equal(badSeq.reason, 'sandbox_protocol_error');
  assert.equal(badSeq.score, null);

  // 4. Uncertain remote submit (submission_unconfirmed) -> NEVER blind retry, NEVER WA -> void (judge_error)
  const remoteContestPath = join(out, 'remote-contest.json');
  await writeFile(remoteContestPath, JSON.stringify({
    schema_version: 2,
    contest_id: 'cf-mock-broker',
    data_version: 1,
    title: 'CF Mock Broker',
    source: { name: 'Fixture' },
    materials: { entrypoint: { kind: 'pdf', path: join(process.cwd(), 'examples/demo/problems.pdf') } },
    problems: [{ id: 'A', max_points: 100 }],
    judge: {
      kind: 'codeforces',
      contest_id: 1,
      handle: 'tester',
      languages: { cpp20: '54' },
    },
    rules: { time_limit_ms: 60_000, max_submissions: 10 },
  }));
  const remoteInputs = await loadInputs(remoteContestPath, 'examples/demo/agent.json');

  let remoteSubmitCalls = 0;
  const uncertainJudge = {
    kind: 'codeforces',
    settlementMs: 5_000,
    async submit() {
      remoteSubmitCalls++;
      throw new JudgeInfrastructureError('submission_unconfirmed', 'Upstream timed out after POST; state unknown', { platform: 'codeforces' });
    },
    async verdicts() {
      return new Map();
    },
  };

  const uncertainGuest = spawnFd3Guest(`
${GUEST_FD3_HELPERS}
sendMsg({ v: 1, kind: 'req', req_id: 'r1', seq: 1, op: 'session.init', params: { agent_name: 'a', agent_version: '1' } });
const init = recvMsg();
if (!init.ok) throw new Error('init failed');
sendMsg({ v: 1, kind: 'req', req_id: 'r2', seq: 2, op: 'judge.submit', params: { idempotency_key: 'remote-1', problem_id: 'A', language: 'cpp20', source: 'int main(){}' } });
const sub = recvMsg();
if (sub.ok !== false || sub.error?.code !== 'submission_unconfirmed' || sub.error?.retryable !== false) {
  throw new Error('Expected non-retryable submission_unconfirmed, got: ' + JSON.stringify(sub));
}
process.exit(0);
`);

  const uncertainRes = await runBrokerFdSession({
    inputs: remoteInputs,
    out,
    image: IMAGE_SHA,
    programJudge: uncertainJudge,
    signal: AbortSignal.timeout(10_000),
    transport: uncertainGuest.transport,
    guestExited: uncertainGuest.exited,
    cancelGuest: uncertainGuest.cancel,
    infer: async () => assert.fail('must not infer'),
  });
  assert.equal(remoteSubmitCalls, 1, 'must NEVER blind retry an unconfirmed remote submit');
  assert.equal(uncertainRes.status, 'void');
  assert.equal(uncertainRes.reason, 'judge_error');
  assert.equal(uncertainRes.score, null);
  const uncertainEvents = (await readFile(join(uncertainRes.directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(!uncertainEvents.some(e => e.type === 'submission_judged' && e.verdict === 'wrong_answer'));
  assert.ok(uncertainEvents.some(e => e.type === 'judge_error'));

  // 5. model.infer max_turns -> completed (turn_limit) & duplicate active req_id -> sandbox_protocol_error
  const turnLimitGuest = spawnFd3Guest(`
${GUEST_FD3_HELPERS}
let seq = 1;
const req = (op, params) => {
  sendMsg({ v: 1, kind: 'req', req_id: 'r' + seq, seq: seq++, op, params });
  return recvMsg();
};
const init = req('session.init', { agent_name: 'a', agent_version: '1' });
if (!init.ok) throw new Error('init failed');
for (let i = 0; i < 64; i++) {
  const r = req('model.infer', { messages: [{ role: 'user', content: 'turn ' + i }] });
  if (!r.ok) throw new Error('unexpected fail on turn ' + i + ': ' + JSON.stringify(r));
}
const over = req('model.infer', { messages: [{ role: 'user', content: 'turn 65' }] });
if (over.ok !== false || over.error?.code !== 'turn_limit') {
  throw new Error('Expected turn_limit, got: ' + JSON.stringify(over));
}
process.exit(0);
`);
  const turnLimitRes = await runBrokerFdSession({
    inputs,
    out,
    image: IMAGE_SHA,
    signal: AbortSignal.timeout(15_000),
    transport: turnLimitGuest.transport,
    guestExited: turnLimitGuest.exited,
    cancelGuest: turnLimitGuest.cancel,
    infer: async () => ({ model: inputs.profile.model, text: 'thinking', finish_reason: 'stop' }),
  });
  assert.equal(turnLimitRes.status, 'completed');
  assert.equal(turnLimitRes.reason, 'turn_limit');
  assert.equal(turnLimitRes.telemetry.model.model_turns.value, 64);

  // 6. Duplicate active req_id (sent concurrently while infer is pending) -> fail-closed sandbox_protocol_error -> void
  // Must abort in-flight model.infer immediately (P1 #2) rather than stalling for 10s!
  const dupStart = performance.now();
  const dupReqGuest = spawnFd3Guest(`
${GUEST_FD3_HELPERS}
sendMsg({ v: 1, kind: 'req', req_id: 'r1', seq: 1, op: 'session.init', params: { agent_name: 'a', agent_version: '1' } });
recvMsg();
sendMsg({ v: 1, kind: 'req', req_id: 'dup', seq: 2, op: 'model.infer', params: { messages: [{ role: 'user', content: 'slow' }] } });
sendMsg({ v: 1, kind: 'req', req_id: 'dup', seq: 3, op: 'judge.status', params: {} });
setTimeout(() => process.exit(0), 5000);
`);
  let inferAborted = false;
  const dupReqRes = await runBrokerFdSession({
    inputs,
    out,
    image: IMAGE_SHA,
    signal: AbortSignal.timeout(10_000),
    transport: dupReqGuest.transport,
    guestExited: dupReqGuest.exited,
    cancelGuest: dupReqGuest.cancel,
    infer: async (_req, sig) => new Promise((_res, rej) => {
      sig.addEventListener('abort', () => {
        inferAborted = true;
        rej(new Error('aborted'));
      }, { once: true });
    }),
  });
  const dupElapsedMs = performance.now() - dupStart;
  assert.equal(dupReqRes.status, 'void');
  assert.equal(dupReqRes.reason, 'sandbox_protocol_error');
  assert.equal(dupReqRes.score, null);
  assert.equal(inferAborted, true, 'in-flight model.infer must be aborted immediately on terminal transition');
  assert.ok(dupElapsedMs < 2_500, `dupReqGuest teardown took ${Math.round(dupElapsedMs)}ms, expected < 2500ms`);
});

test('CR_BROKER_FD=3 P1 regressions: time_limit settlement, concurrent submit idempotency & deadlock prevention, oversized reply, split writable error, exit(0) protocol race, and relay service_tier', async t => {
  const out = await mkdtemp(join(tmpdir(), 'cr-broker-fd-p1-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const baseInputs = await loadInputs('examples/demo/contest.json', 'examples/demo/agent.json');

  // --- P1 #1: time_limit_ms expiry ends as completed (time_limit), cancels guest, and settles solved problems ---
  const shortContestPath = join(out, 'short-deadline-contest.json');
  await writeFile(shortContestPath, JSON.stringify({
    schema_version: 2,
    contest_id: 'cf-deadline-broker',
    data_version: 1,
    title: 'CF Deadline Broker',
    source: { name: 'Fixture' },
    materials: { entrypoint: { kind: 'pdf', path: join(process.cwd(), 'examples/demo/problems.pdf') } },
    problems: [{ id: 'A', max_points: 100 }],
    judge: {
      kind: 'codeforces',
      contest_id: 1,
      handle: 'tester',
      languages: { cpp20: '54' },
    },
    rules: { time_limit_ms: 60_000, max_submissions: 10 },
  }));
  const loadedDeadline = await loadInputs(shortContestPath, 'examples/demo/agent.json');
  const deadlineInputs = {
    ...loadedDeadline,
    contest: {
      ...loadedDeadline.contest,
      rules: { ...loadedDeadline.contest.rules, time_limit_ms: 250 },
    },
  };

  let deadlineCancelCalled = false;
  let deadlineInferAborted = false;
  const settlingJudge = {
    kind: 'codeforces',
    settlementMs: 5_000,
    async submit() {
      return 'remote-sub-1';
    },
    async verdicts(ids) {
      const m = new Map();
      for (const id of ids) {
        m.set(id, { remote_submission_id: id, verdict: 'accepted', raw_verdict: 'OK', score: 100, max_score: 100, final: true });
      }
      return m;
    },
  };
  const deadlineGuest = spawnFd3Guest(`
${GUEST_FD3_HELPERS}
let seq = 1;
const req = (op, params) => {
  sendMsg({ v: 1, kind: 'req', req_id: 'r' + seq, seq: seq++, op, params });
  return recvMsg();
};
req('session.init', { agent_name: 'deadline-agent', agent_version: '1' });
const sub = req('judge.submit', { idempotency_key: 'sub-1', problem_id: 'A', language: 'cpp20', source: 'int main(){}' });
if (!sub.ok) throw new Error('submit failed');
// Stall in model.infer until contest time_limit_ms expires
sendMsg({ v: 1, kind: 'req', req_id: 'r' + seq, seq: seq++, op: 'model.infer', params: { messages: [{ role: 'user', content: 'wait' }] } });
setTimeout(() => process.exit(0), 5000);
`);
  const deadlineRes = await runBrokerFdSession({
    inputs: deadlineInputs,
    out,
    image: IMAGE_SHA,
    programJudge: settlingJudge,
    signal: AbortSignal.timeout(10_000),
    transport: deadlineGuest.transport,
    guestExited: deadlineGuest.exited,
    cancelGuest: async () => {
      deadlineCancelCalled = true;
      await deadlineGuest.cancel();
    },
    infer: async (_req, sig) => new Promise((_res, rej) => {
      sig.addEventListener('abort', () => {
        deadlineInferAborted = true;
        rej(new Error('deadline aborted'));
      }, { once: true });
    }),
  });
  assert.equal(deadlineRes.status, 'completed');
  assert.equal(deadlineRes.reason, 'time_limit');
  assert.equal(deadlineRes.score, 100);
  assert.equal(deadlineCancelCalled, true);
  assert.equal(deadlineInferAborted, true);

  // --- P1 #3a: Concurrent pipelined judge.submit requests with same idempotency_key (same payload & mismatched payload) ---
  const remoteContestPath = join(out, 'remote-concurrent-contest.json');
  await writeFile(remoteContestPath, JSON.stringify({
    schema_version: 2,
    contest_id: 'cf-concurrent-broker',
    data_version: 1,
    title: 'CF Concurrent Broker',
    source: { name: 'Fixture' },
    materials: { entrypoint: { kind: 'pdf', path: join(process.cwd(), 'examples/demo/problems.pdf') } },
    problems: [{ id: 'A', max_points: 100 }],
    judge: { kind: 'codeforces', contest_id: 2, handle: 'tester', languages: { cpp20: '54' } },
    rules: { time_limit_ms: 60_000, max_submissions: 10 },
  }));
  const remoteInputs = await loadInputs(remoteContestPath, 'examples/demo/agent.json');

  let concurrentSubmitCalls = 0;
  const delayedRemoteJudge = {
    kind: 'codeforces',
    settlementMs: 5_000,
    async submit() {
      concurrentSubmitCalls++;
      await new Promise(r => setTimeout(r, 60));
      return `rem-${concurrentSubmitCalls}`;
    },
    async verdicts(ids) {
      const m = new Map();
      for (const id of ids) {
        m.set(id, { remote_submission_id: id, verdict: 'accepted', raw_verdict: 'OK', score: 100, max_score: 100, final: true });
      }
      return m;
    },
  };
  const pipelinedGuest = spawnFd3Guest(`
${GUEST_FD3_HELPERS}
sendMsg({ v: 1, kind: 'req', req_id: 'init', seq: 1, op: 'session.init', params: { agent_name: 'pipe', agent_version: '1' } });
const init = recvMsg();
if (!init.ok) throw new Error('init failed');
// Send 3 pipelined judge.submit frames back-to-back BEFORE reading any response!
sendMsg({ v: 1, kind: 'req', req_id: 's1', seq: 2, op: 'judge.submit', params: { idempotency_key: 'same-key', problem_id: 'A', language: 'cpp20', source: 'int main(){return 0;}' } });
sendMsg({ v: 1, kind: 'req', req_id: 's2', seq: 3, op: 'judge.submit', params: { idempotency_key: 'same-key', problem_id: 'A', language: 'cpp20', source: 'int main(){return 0;}' } });
sendMsg({ v: 1, kind: 'req', req_id: 's3', seq: 4, op: 'judge.submit', params: { idempotency_key: 'same-key', problem_id: 'A', language: 'cpp20', source: 'int main(){return 1;}' } });
const replies = [recvMsg(), recvMsg(), recvMsg()];
const byId = Object.fromEntries(replies.map(r => [r.req_id, r]));
if (!byId.s1?.ok || byId.s1.result.deduplicated !== false) throw new Error('bad s1: ' + JSON.stringify(byId.s1));
if (!byId.s2?.ok || byId.s2.result.deduplicated !== true || byId.s2.result.submission_id !== byId.s1.result.submission_id) {
  throw new Error('bad s2: ' + JSON.stringify(byId.s2));
}
if (byId.s3?.ok !== false || byId.s3.error?.code !== 'idempotency_conflict') {
  throw new Error('bad s3: ' + JSON.stringify(byId.s3));
}
sendMsg({ v: 1, kind: 'req', req_id: 'fin', seq: 5, op: 'contest.finish', params: {} });
const fin = recvMsg();
if (!fin.ok) throw new Error('finish failed');
process.exit(0);
`);
  const pipeRes = await runBrokerFdSession({
    inputs: remoteInputs,
    out,
    image: IMAGE_SHA,
    programJudge: delayedRemoteJudge,
    signal: AbortSignal.timeout(10_000),
    transport: pipelinedGuest.transport,
    guestExited: pipelinedGuest.exited,
    cancelGuest: pipelinedGuest.cancel,
    infer: async () => assert.fail('must not infer'),
  });
  assert.equal(pipeRes.status, 'completed', JSON.stringify(pipelinedGuest.logs()));
  assert.equal(pipeRes.score, 100);
  assert.equal(concurrentSubmitCalls, 1, 'concurrent duplicate judge.submit must execute remote submit only once');

  // --- P1 #3b: Queued remote judge.submit when earlier upload faults must NOT deadlock broker.close() ---
  const faultStart = performance.now();
  let faultedCalls = 0;
  const faultFirstJudge = {
    kind: 'codeforces',
    settlementMs: 5_000,
    async submit() {
      faultedCalls++;
      await new Promise(r => setTimeout(r, 30));
      throw new JudgeInfrastructureError('submission_unconfirmed', 'First submit unconfirmed', { platform: 'codeforces' });
    },
    async verdicts() { return new Map(); },
  };
  const queuedFaultGuest = spawnFd3Guest(`
${GUEST_FD3_HELPERS}
sendMsg({ v: 1, kind: 'req', req_id: 'init', seq: 1, op: 'session.init', params: { agent_name: 'qf', agent_version: '1' } });
recvMsg();
// Pipeline 2 distinct remote submissions; first faults and match.ts skips second!
sendMsg({ v: 1, kind: 'req', req_id: 'q1', seq: 2, op: 'judge.submit', params: { idempotency_key: 'k1', problem_id: 'A', language: 'cpp20', source: 'int main(){return 1;}' } });
sendMsg({ v: 1, kind: 'req', req_id: 'q2', seq: 3, op: 'judge.submit', params: { idempotency_key: 'k2', problem_id: 'A', language: 'cpp20', source: 'int main(){return 2;}' } });
const r1 = recvMsg();
const r2 = recvMsg();
if (r1.ok !== false || r2.ok !== false) throw new Error('Expected both queued submits to fail cleanly');
process.exit(0);
`);
  const queuedFaultRes = await runBrokerFdSession({
    inputs: remoteInputs,
    out,
    image: IMAGE_SHA,
    programJudge: faultFirstJudge,
    signal: AbortSignal.timeout(10_000),
    transport: queuedFaultGuest.transport,
    guestExited: queuedFaultGuest.exited,
    cancelGuest: queuedFaultGuest.cancel,
    infer: async () => assert.fail('must not infer'),
  });
  assert.equal(queuedFaultRes.status, 'void');
  assert.equal(queuedFaultRes.reason, 'judge_error');
  assert.equal(faultedCalls, 1);
  assert.ok(performance.now() - faultStart < 2_500, 'broker.close() must settle cleanly without deadlocking on pendingDeliveries');

  // --- P1 #5a: Oversized model.infer response (> 512 KiB) fails closed with zero unhandled rejections ---
  const unhandled = [];
  const onUnhandled = err => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    const oversizedReplyGuest = spawnFd3Guest(`
${GUEST_FD3_HELPERS}
sendMsg({ v: 1, kind: 'req', req_id: 'r1', seq: 1, op: 'session.init', params: { agent_name: 'big', agent_version: '1' } });
recvMsg();
sendMsg({ v: 1, kind: 'req', req_id: 'r2', seq: 2, op: 'model.infer', params: { messages: [{ role: 'user', content: 'huge' }] } });
setTimeout(() => process.exit(0), 5000);
`);
    const bigRes = await runBrokerFdSession({
      inputs: baseInputs,
      out,
      image: IMAGE_SHA,
      signal: AbortSignal.timeout(10_000),
      transport: oversizedReplyGuest.transport,
      guestExited: oversizedReplyGuest.exited,
      cancelGuest: oversizedReplyGuest.cancel,
      infer: async () => ({
        model: baseInputs.profile.model,
        text: 'A'.repeat(BROKER_FD_MAX_PAYLOAD_BYTES + 1024),
        finish_reason: 'stop',
      }),
    });
    assert.equal(bigRes.status, 'void');
    assert.equal(bigRes.reason, 'sandbox_protocol_error');
    assert.equal(unhandled.length, 0, 'oversized outbound broker frame must never cause unhandledRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  // --- P1 #5b: Split-stream writable 'error' event fails closed cleanly without crashing Node ---
  const splitRead = new PassThrough();
  const splitWrite = new PassThrough();
  const splitBroker = attachHostBroker(
    { readable: splitRead, writable: splitWrite },
    {
      inputs: baseInputs,
      runId: 'split-run-1',
      event: () => {},
      infer: async () => ({ model: baseInputs.profile.model, text: 'ok', finish_reason: 'stop' }),
      signal: new AbortController().signal,
    },
  );
  splitWrite.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
  const splitOutcome = await splitBroker.terminal;
  assert.deepEqual(splitOutcome, { status: 'void', reason: 'sandbox_exited' });
  await splitBroker.close();

  // --- P1 #6: Race between guestExited(0) and truncated trailing bytes -> MUST be void (sandbox_protocol_error) ---
  const raceGuest = spawnFd3Guest(`
${GUEST_FD3_HELPERS}
sendMsg({ v: 1, kind: 'req', req_id: 'r1', seq: 1, op: 'session.init', params: { agent_name: 'racer', agent_version: '1' } });
recvMsg();
// Write a truncated frame header + partial body and immediately exit 0!
const corrupt = Buffer.from([0x20, 0x00, 0x00, 0x00, 0x7b, 0x22]);
writeAll(corrupt);
process.exit(0);
`);
  const raceRes = await runBrokerFdSession({
    inputs: baseInputs,
    out,
    image: IMAGE_SHA,
    signal: AbortSignal.timeout(10_000),
    transport: raceGuest.transport,
    guestExited: raceGuest.exited,
    cancelGuest: raceGuest.cancel,
    infer: async () => assert.fail('must not infer'),
  });
  assert.equal(raceRes.status, 'void');
  assert.equal(raceRes.reason, 'sandbox_protocol_error');
  assert.equal(raceRes.score, null);

  // --- Round-2 P1a: Guest solves problem, writes partial frame on FD 3, stalls until time_limit_ms kills it mid-write -> MUST remain completed (time_limit) with score preserved ---
  const shortLocalInputs = {
    ...baseInputs,
    contest: {
      ...baseInputs.contest,
      rules: { ...baseInputs.contest.rules, time_limit_ms: 250 },
    },
  };
  let midWriteCancelCalled = false;
  const midWriteDeadlineGuest = spawnFd3Guest(`
${GUEST_FD3_HELPERS}
sendMsg({ v: 1, kind: 'req', req_id: 'r1', seq: 1, op: 'session.init', params: { agent_name: 'midwrite', agent_version: '1' } });
recvMsg();
sendMsg({ v: 1, kind: 'req', req_id: 'r2', seq: 2, op: 'judge.submit', params: { idempotency_key: 'mw-ac', problem_id: '1', answer: '3' } });
const sub = recvMsg();
if (!sub.ok || sub.result.verdict !== 'accepted') throw new Error('expected accepted');
// Write an incomplete/partial frame header + body on FD 3 and stall until host time_limit kills us mid-write
writeAll(Buffer.from([0x40, 0x00, 0x00, 0x00, 0x7b, 0x22]));
setTimeout(() => process.exit(0), 5000);
`);
  const midWriteDeadlineRes = await runBrokerFdSession({
    inputs: shortLocalInputs,
    out,
    image: IMAGE_SHA,
    signal: AbortSignal.timeout(10_000),
    transport: midWriteDeadlineGuest.transport,
    guestExited: midWriteDeadlineGuest.exited,
    cancelGuest: async () => {
      midWriteCancelCalled = true;
      await midWriteDeadlineGuest.cancel();
    },
    infer: async () => assert.fail('must not infer'),
  });
  assert.equal(midWriteCancelCalled, true);
  assert.equal(midWriteDeadlineRes.status, 'completed');
  assert.equal(midWriteDeadlineRes.reason, 'time_limit');
  assert.equal(midWriteDeadlineRes.score, 3);

  // --- Round-2 P1b: External cancel (interrupted) mid-write -> MUST stay void (interrupted), NOT sandbox_protocol_error ---
  const extAbort = new AbortController();
  const midWriteAbortGuest = spawnFd3Guest(`
${GUEST_FD3_HELPERS}
sendMsg({ v: 1, kind: 'req', req_id: 'r1', seq: 1, op: 'session.init', params: { agent_name: 'midwrite-abort', agent_version: '1' } });
recvMsg();
writeAll(Buffer.from([0x40, 0x00, 0x00, 0x00, 0x7b, 0x22]));
setTimeout(() => process.exit(0), 5000);
`);
  const abortTimer = setTimeout(() => extAbort.abort(), 120);
  t.after(() => clearTimeout(abortTimer));
  const midWriteAbortRes = await runBrokerFdSession({
    inputs: baseInputs,
    out,
    image: IMAGE_SHA,
    signal: extAbort.signal,
    transport: midWriteAbortGuest.transport,
    guestExited: midWriteAbortGuest.exited,
    cancelGuest: midWriteAbortGuest.cancel,
    infer: async () => assert.fail('must not infer'),
  });
  assert.equal(midWriteAbortRes.status, 'void');
  assert.equal(midWriteAbortRes.reason, 'interrupted');
  assert.equal(midWriteAbortRes.score, null);

  // --- Hardening #10: createBrokerRelayInfer forwards locked_service_tier ---
  let capturedBody;
  let capturedAuth;
  const relayInfer = createBrokerRelayInfer({
    baseUrl: 'http://127.0.0.1:9999/v1',
    apiKey: 'secret-relay-token',
    model: 'gpt-5.3-codex',
    fetchImpl: async (_url, init) => {
      capturedAuth = init.headers.authorization;
      capturedBody = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          id: 'resp-1',
          model: 'gpt-5.3-codex',
          choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });
  const relayOut = await relayInfer(
    {
      turn: 1,
      model: 'gpt-5.3-codex',
      messages: [{ role: 'user', content: 'hi' }],
      locked_max_output_tokens: 1024,
      locked_reasoning_effort: 'high',
      locked_service_tier: 'priority',
    },
    new AbortController().signal,
  );
  assert.equal(relayOut.text, 'done');
  assert.equal(capturedAuth, 'Bearer secret-relay-token');
  assert.equal(capturedBody.service_tier, 'priority');
  assert.equal(capturedBody.reasoning_effort, 'high');
});
