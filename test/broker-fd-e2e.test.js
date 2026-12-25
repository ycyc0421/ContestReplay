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
  encodeBrokerFrame,
  runBrokerFdSession,
} from '../dist/executor/index.js';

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
  const dupReqGuest = spawnFd3Guest(`
${GUEST_FD3_HELPERS}
sendMsg({ v: 1, kind: 'req', req_id: 'r1', seq: 1, op: 'session.init', params: { agent_name: 'a', agent_version: '1' } });
recvMsg();
sendMsg({ v: 1, kind: 'req', req_id: 'dup', seq: 2, op: 'model.infer', params: { messages: [{ role: 'user', content: 'slow' }] } });
sendMsg({ v: 1, kind: 'req', req_id: 'dup', seq: 3, op: 'judge.status', params: {} });
setTimeout(() => process.exit(0), 5000);
`);
  const dupReqRes = await runBrokerFdSession({
    inputs,
    out,
    image: IMAGE_SHA,
    signal: AbortSignal.timeout(10_000),
    transport: dupReqGuest.transport,
    guestExited: dupReqGuest.exited,
    cancelGuest: dupReqGuest.cancel,
    infer: async (_req, sig) => new Promise((_res, rej) => {
      sig.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
    }),
  });
  assert.equal(dupReqRes.status, 'void');
  assert.equal(dupReqRes.reason, 'sandbox_protocol_error');
  assert.equal(dupReqRes.score, null);
});
