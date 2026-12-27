import assert from 'node:assert/strict';
import test from 'node:test';
import fs, { stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { DockerExecutor } from '../dist/executor/docker-executor.js';
import { readWorkspaceFileNoFollow } from '../dist/contest-author.js';
import { FieldError } from '../dist/agent-manifest.js';
import { runGate } from '../benchmarks/chaos/gate.js';
import { BrokerFrameDecoder } from '../dist/executor/broker-fd.js';

test('simulated chaos gate exercises all required runner checkpoints', async context => {
  const sweep = context.mock.method(DockerExecutor.prototype, 'reconcile');
  const report = await runGate();
  assert.equal(report.passed, true, JSON.stringify(report));
  assert.equal(report.failed, 0);
  assert.equal(sweep.mock.callCount(), 2);
  const workspace = sweep.mock.calls[0].arguments[0].workspace_root;
  await assert.rejects(stat(workspace), { code: 'ENOENT' });
  assert.equal(report.schema_version, 1);
  assert.equal(report.kind, 'chaos-regression');
  assert.equal(report.mode, 'simulated');
  assert.deepEqual(report.cases, [
    'malformed_frames', 'session_paths', 'pid_policy_and_oom_scope', 'submission_quota_and_deadline',
    'restart_before_allocation', 'restart_upload', 'restart_after_submission', 'restart_before_destroy',
    'restart_before_prepare', 'restart_unknown_allocation', 'restart_cleanup_pending',
    'legacy_lease', 'usage_dedup', 'judge_failure', 'tool_oom', 'session_oom',
    'permission_denied', 'receipt_domain_mismatch', 'shared_vm_crash', 'shared_vm_disconnect',
  ].map(id => ({ id, status: 'pass' })));
});

test('failed checks redact diagnostics, clean their workspace and allow later checks', async context => {
  let workspace;
  context.mock.method(DockerExecutor.prototype, 'reconcile', async spec => {
    workspace = spec.workspace_root;
    throw new Error('private-fixture');
  });
  context.mock.method(BrokerFrameDecoder.prototype, 'push', () => { throw new Error('private-fixture'); });
  const report = await runGate();
  assert.equal(report.passed, false);
  assert.equal(report.failed, 2);
  assert.ok(workspace);
  await assert.rejects(stat(workspace), { code: 'ENOENT' });
  assert.deepEqual(report.cases.find(c => c.id === 'restart_before_allocation'),
    { id: 'restart_before_allocation', status: 'fail', category: 'invariant' });
  assert.deepEqual(report.cases[0], { id: 'malformed_frames', status: 'fail', category: 'infrastructure' });
  assert.equal(report.cases.at(-1).status, 'pass');
  assert.doesNotMatch(JSON.stringify(report), /private-fixture/);
});

test('workspace reader handles simulated no-follow refusals and closes parent descriptors', async context => {
  const opened = [];
  const closed = [];
  const open = context.mock.method(fs, 'open', async (path, flags) => {
    opened.push({ path, flags });
    if (path.endsWith('/denied')) throw Object.assign(new Error('fixture'), { code: 'ELOOP' });
    return { fd: 10, close: async () => closed.push(path) };
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(readWorkspaceFileNoFollow('/denied/sample'), FieldError);
    await assert.rejects(readWorkspaceFileNoFollow('/denied'), { code: 'ELOOP' });
    assert.deepEqual(closed, ['/', '/']);
    const attempts = opened.filter(entry => entry.path.endsWith('/denied'));
    assert.equal(attempts.length, 2);
    for (const { flags } of attempts) assert.ok(flags & constants.O_NOFOLLOW);
    assert.ok(attempts[0].flags & constants.O_DIRECTORY);
  } finally {
    open.mock.restore();
    syncBuiltinESMExports();
  }
});
