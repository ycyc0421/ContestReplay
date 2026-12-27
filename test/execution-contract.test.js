import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { exportSchemas } from '../dist/automation.js';
import { executionSpecSchema } from '../dist/executor/supervisor.js';
import { executionConfigSchema, planJobSummarySchema } from '../dist/studio-contract.js';

const digest = 'a'.repeat(64);
const vm = {
  backend: 'vexelos-vm', kernel_sha: 'sha256:' + digest, rootfs_sha: 'sha256:' + digest,
  backend_version: '1', harness_version: '1', bin_path: '/bin/agent',
  connect_timeout_ms: 1, rpc_timeout_ms: 300000, ack_timeout_ms: 200,
};
const managed = { rootfs_path: '/rootfs', kernel_path: '/kernel', staging_dir: '/stage' };

test('Studio plan and automation use the executor input contract for socket and managed VMs', () => {
  const { schemas } = exportSchemas('batch');
  assert.deepEqual(schemas.execution, z.toJSONSchema(executionSpecSchema, { io: 'input' }));
  for (const mode of [{ socket_path: '/vm.sock' }, { managed }, { managed: { rootfs_path: '/r', iso_path: '/i', staging_dir: '/iso-stage' } }]) {
    const execution = { ...vm, ...mode };
    const job = planJobSummarySchema.parse({
      agent_id: 'a', agent_revision: digest, contest_id: 'c', data_version: 1, execution,
    });
    assert.deepEqual(job.execution, executionSpecSchema.parse(execution));
  }
  for (const invalid of [{}, { managed, socket_path: '/s' }, { managed: {} },
    { managed: { ...managed, staging_dir: 'relative' } }, { managed, ack_timeout_ms: 0 },
    { managed, rpc_timeout_ms: 300001 }, { managed, connect_timeout_ms: -1 }, { socket_path: '/' + '测'.repeat(36) }]) {
    assert.equal(executionConfigSchema.safeParse({ ...vm, ...invalid }).success, false);
  }
});

function cli(...args) {
  return spawnSync(process.execPath, ['dist/cli.js', ...args, '--json'], { encoding: 'utf8' });
}

test('CLI validates before agent lookup and compares normalized locked execution settings', async t => {
  const invalid = cli('bench', 'run', 'missing', '--agent', 'missing', '--executor', 'bad');
  assert.equal(invalid.status, 3);
  assert.match(invalid.stdout + invalid.stderr, /--executor must be/);
  const dir = await mkdtemp(join(tmpdir(), 'cr-execution-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const spec = join(dir, 'batch.json');
  const plan = join(dir, 'plan.json');
  await writeFile(spec, JSON.stringify({
    schema_version: 1, execution: { managed, ...vm },
    agents: [resolve('examples/demo/agent.json')], contests: [resolve('examples/demo/contest.json')],
  }));
  const equivalent = { ...vm, topology: 'vm_1to1', session_memory: '128m', managed: { accel: 'kvm', ...managed } };
  const result = cli('batch', 'plan', spec, '--execution', JSON.stringify(equivalent), '--out', plan);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).jobs[0].execution, equivalent);
  const conflict = JSON.stringify({ ...equivalent, workspace_exec: true });
  for (const [command, path] of [['plan', spec], ['run', plan]]) {
    const workspace = command === 'run' ? ['--workspace', spec] : [];
    const rejected = cli('batch', command, path, '--execution', conflict, ...workspace);
    assert.equal(rejected.status, 3);
    assert.match(rejected.stdout + rejected.stderr, /locked/);
  }
});
