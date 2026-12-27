import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { z } from 'zod';
import { executionSpecSchema } from '../dist/executor/supervisor.js';
import { computeEnvironmentFingerprint, environmentFingerprintV1Schema } from '../dist/executor/types.js';
import { telemetryProjectionV1Schema } from '../dist/executor/telemetry.js';
import { makePlan } from '../dist/plan.js';
import { dispatch, enqueue } from '../dist/queue.js';
import { resultsSchema } from '../dist/results.js';
import { startStudio } from '../dist/studio.js';
import { batchesResponseSchema, planResponseSchema, runReplaySchema } from '../dist/studio-contract.js';

const digest = 'b'.repeat(64);
const execution = {
  backend: 'vexelos-vm', backend_version: '1', harness_version: '1', socket_path: '/fixture.sock',
  kernel_sha: `sha256:${digest}`, rootfs_sha: `sha256:${digest}`, bin_path: '/bin/fixture',
  connect_timeout_ms: 123, rpc_timeout_ms: 456, ack_timeout_ms: 789, workspace_exec: true,
};

function cli(...args) {
  return spawnSync(process.execPath, ['dist/cli.js', ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
}

test('schema export contains the runtime execution and v4 results contracts', () => {
  const result = cli('schema', 'export', '--json');
  assert.equal(result.status, 0, result.stderr);
  const { schemas } = JSON.parse(result.stdout);
  for (const [key, schema] of Object.entries({ execution: executionSpecSchema, results: resultsSchema,
    environment_fingerprint: environmentFingerprintV1Schema, telemetry_projection: telemetryProjectionV1Schema })) {
    assert.deepEqual(schemas[key], z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }));
  }
  assert.ok(schemas.results.oneOf.some(branch => branch.properties.schema_version.const === 4));
});

test('invalid execution locks exit 3 even in plain text, before planning', async context => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-lock-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const spec = join(dir, 'spec.json');
  await writeFile(spec, JSON.stringify({ execution: { ...execution, ack_timeout_ms: 0 } }));
  const rejected = cli('batch', 'plan', spec, '--execution', JSON.stringify(execution));
  assert.equal(rejected.status, 3, rejected.stderr);
  assert.match(rejected.stderr, /Invalid locked batch execution/);
  const mismatch = cli('bench', 'run', 'missing', '--agent', 'missing', '--execution', JSON.stringify(execution), '--executor', 'docker', '--json');
  assert.equal(mismatch.status, 3);
  assert.equal(JSON.parse(mismatch.stdout).code, 'validation_error');
  assert.match(mismatch.stdout, /disagree/);
});

test('Studio plan preview locks the selected backend and image for sparse cells', async context => {
  const root = await mkdtemp(join(tmpdir(), 'cr-studio-preview-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const image = 'sha256:' + 'c'.repeat(64);
  let inspections = 0;
  const studio = await startStudio(root, 0, {
    base: resolve('examples/demo'),
    getImage: async () => {
      inspections++;
      return image;
    },
  });
  context.after(() => studio.close());
  for (const config of [{ backend: 'docker' }, execution, { ...execution, topology: 'shared_vm_multi_domain' }]) {
    const response = await fetch(studio.url + '/api/plan', {
      method: 'POST',
      headers: { origin: new URL(studio.url).origin, 'x-cr-studio': '1', 'content-type': 'application/json' },
      body: JSON.stringify({
        schema_version: 2, cells: [{ agent: 'agent.json', contest: 'contest.json' }], execution: config,
      }),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    const { jobs: [job] } = planResponseSchema.parse(body);
    assert.deepEqual(job.execution, executionSpecSchema.parse(config));
    assert.equal(job.image, config.rootfs_sha ?? image);
    assert.match(job.protocol_sha256, /^[a-f0-9]{64}$/);
  }
  assert.equal(inspections, 1);
});

test('Studio GET batches and replay preserve VexelOS timeouts and fingerprint', async context => {
  const root = await mkdtemp(join(tmpdir(), 'cr-studio-vm-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const base = resolve('examples/demo');
  const plan = await makePlan({ schema_version: 1, agents: ['agent.json'], contests: ['contest.json'], execution }, base);
  const batch = await enqueue(root, plan);
  const fingerprint = computeEnvironmentFingerprint({
    backend: execution.backend, backend_version: '1', abi_profile: 'vx', topology: 'vm_1to1', workspace_exec: true,
    kernel_sha: execution.kernel_sha, image_or_rootfs_sha: execution.rootfs_sha, harness_version: '1', toolchain_version: null,
    protocol_fingerprint: digest, resource_limits: { memory: '128m', cpus: '1', pids: 16, workspace: '32m' },
  });
  const completed = await dispatch(root, batch.id, new AbortController().signal, {
    preflight: async () => {},
    execute: async (_plan, job, { runId, out }) => {
      const directory = join(out, runId);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'run.json'), JSON.stringify({
        schema_version: 1, run_id: runId, created_at: new Date().toISOString(), environment_fingerprint: fingerprint,
        contest_id: job.contest_id, contest_revision: job.contest_revision, data_version: job.data_version,
        agent_id: job.agent_id, agent_revision: job.agent_revision, rules: { time_limit_ms: 1000, max_submissions: 1 },
        protocol_id: 'fixture', protocol_version: 1, protocol_sha256: digest, problems: [{ id: 'A', max_points: 1 }],
      }));
      await writeFile(join(directory, 'events.jsonl'), '{"schema_version":1,"seq":1,"type":"run_started","elapsed_ms":0}\n');
      return { directory, runId, status: 'completed', reason: 'finish' };
    },
  });
  const studio = await startStudio(root, 0, { base });
  context.after(() => studio.close());
  async function get(path, schema) {
    const response = await fetch(studio.url + path);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return schema.parse(body);
  }
  const { batches } = await get('/api/batches', batchesResponseSchema);
  assert.deepEqual(batches[0].jobs[0].execution, executionSpecSchema.parse(execution));
  assert.deepEqual(batches[0].execution, batches[0].jobs[0].execution);
  const replay = await get(`/api/runs/${completed.jobs[0].run_id}/replay`, runReplaySchema);
  assert.deepEqual(replay.environment_fingerprint, fingerprint);
});
