import assert from 'node:assert/strict';
import test from 'node:test';
import fs, { mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { constants } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { DockerExecutor } from '../dist/executor/docker-executor.js';
import { readWorkspaceFileNoFollow } from '../dist/contest-author.js';
import { FieldError } from '../dist/agent-manifest.js';
import { runGate } from '../benchmarks/chaos/gate.js';
import { BrokerFrameDecoder } from '../dist/executor/broker-fd.js';

function cliReport(nodeArgs, expectedExit, temp) {
  const result = spawnSync(process.execPath, [...nodeArgs, 'benchmarks/chaos/gate.js'], {
    encoding: 'utf8', env: { ...process.env, TMPDIR: temp },
  });
  assert.ifError(result.error);
  assert.equal(result.status, expectedExit, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /private-environment-fixture/);
  assert.equal(result.stdout.trim().split('\n').length, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.passed, expectedExit === 0);
  assert.equal(report.failed, report.cases.filter(entry => entry.status === 'fail').length);
  return report;
}

test('CLI returns one complete JSON report and exits zero on success', async context => {
  const workspace = await mkdtemp(join(await realpath(tmpdir()), 'cr-cli-'));
  context.after(() => rm(workspace, { recursive: true, force: true }));
  const report = cliReport([], 0, workspace);
  assert.deepEqual(await readdir(workspace), []);
  assert.equal(report.failed, 0);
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

test('CLI classifies workspace setup failures as infrastructure and exits one', () => {
  const report = cliReport(['--import', './test/chaos-gate-mock.js'], 1, tmpdir());
  assert.ok(report.failed > 0);
  assert.deepEqual(report.cases.find(entry => entry.id === 'session_paths'),
    { id: 'session_paths', status: 'fail', category: 'infrastructure' });
  assert.ok(report.cases.filter(entry => entry.status === 'fail').every(entry => entry.category === 'infrastructure'));
  assert.equal(report.cases.find(entry => entry.id === 'judge_failure').status, 'pass');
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
  assert.equal(dirname(workspace), await realpath(tmpdir()));
  await assert.rejects(stat(workspace), { code: 'ENOENT' });
  assert.deepEqual(report.cases.find(c => c.id === 'restart_before_allocation'),
    { id: 'restart_before_allocation', status: 'fail', category: 'invariant' });
  assert.deepEqual(report.cases[0], { id: 'malformed_frames', status: 'fail', category: 'invariant' });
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
