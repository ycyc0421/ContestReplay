import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { dispatch, enqueue, getBatch, requestBatchStop } from '../dist/queue.js';
import { insertBatches, storedBatch, storedLease, updateBatch } from '../dist/queue-state.js';
import { Supervisor } from '../dist/executor/supervisor.js';
import { WorkspaceIndex } from '../dist/sqlite-index.js';

const digest = 'a'.repeat(64);
const plan = { schema_version: 2, protocol_sha256: digest, jobs: [{
  image: `sha256:${digest}`, harness: 'builtin-responses', agent_path: '/agent', agent_id: 'agent',
  agent_revision: digest, agent_sha256: digest, profile_sha256: digest, contest_path: '/contest',
  contest_id: 'contest', data_version: 1, contest_sha256: digest,
}] };

async function workspace(context) {
  const root = await mkdtemp(join(tmpdir(), 'cr-state-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('WAL commits the group atomically and rejects stale admission', async context => {
  const root = await workspace(context);
  const batch = await enqueue(root, plan);
  const database = new DatabaseSync(join(root, '.batches', 'state.sqlite'));
  assert.equal(database.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  database.close();
  const other = { ...batch, id: randomUUID() };
  assert.throws(() => insertBatches(root, [other, batch]), /UNIQUE/);
  assert.equal(storedBatch(root, other.id), undefined);
  batch.jobs[0] = { status: 'running', run_id: randomUUID() };
  updateBatch(root, batch, 1);
  assert.throws(() => updateBatch(root, batch, 1), /Stale/);
  assert.deepEqual((await getBatch(root, batch.id)).jobs, batch.jobs);
});

test('cleanup blocks settlement; recovery ignores stale mirror and fences the old owner', async context => {
  const root = await workspace(context);
  const batch = await enqueue(root, plan);
  const runId = randomUUID();
  batch.jobs[0] = { status: 'running', run_id: runId };
  updateBatch(root, batch, 1);
  const directory = join(root, runId);
  await mkdir(directory);
  const owner = new Supervisor(directory, runId);
  owner.transition('preparing');
  owner.transition('running');
  owner.transition('cleanup_pending');
  batch.jobs[0].status = 'completed';
  assert.throws(() => updateBatch(root, batch, 2), /cleanup/);
  assert.equal(storedBatch(root, batch.id).revision, 2);
  await writeFile(join(directory, 'execution-lease.json'), 'invalid');
  let cleaned = false;
  const executor = { reconcile: async () => ({ results: [{ run_id: runId, status: 'alive', cleaned }] }) };
  await assert.rejects(dispatch(root, batch.id, context.signal, { executor }));
  assert.equal(storedLease(root, runId).state, 'cleanup_pending');
  cleaned = true;
  const recovered = await dispatch(root, batch.id, context.signal, { executor });
  assert.equal(recovered.jobs[0].status, 'interrupted');
  assert.equal(storedLease(root, runId).state, 'terminal');
  assert.throws(() => owner.transition('terminal'), /Stale/);
});

test('dispatch migrates legacy batch and lease once, without replaying guest work', async context => {
  const root = await workspace(context);
  const runId = randomUUID();
  const id = randomUUID();
  const created = new Date().toISOString();
  await mkdir(join(root, '.batches'));
  await mkdir(join(root, runId));
  const path = join(root, '.batches', `${id}.json`);
  await writeFile(path, JSON.stringify({ schema_version: 1, id, created_at: created, plan,
    jobs: [{ status: 'running', run_id: runId }] }));
  await writeFile(join(root, runId, 'execution-lease.json'), JSON.stringify({ schema_version: 1,
    run_id: runId, updated_at: created, state: 'terminal', execution: { backend: 'docker' } }));
  await dispatch(root, id, context.signal, { preflight: assert.fail });
  await writeFile(path, 'invalid');
  assert.equal((await dispatch(root, id, context.signal)).jobs[0].reason, 'executor_lost');
  assert.equal(storedLease(root, runId).state, 'terminal');
  const index = new WorkspaceIndex(root);
  context.after(() => index.close());
  assert.equal((await index.sync({ base: root })).batches_indexed, 1);
  assert.equal((await index.sync({ base: root })).batches_reused, 1);
});

test('SIGKILL before commit leaves neither a run nor a revision change', async context => {
  const root = await workspace(context);
  const batch = await enqueue(root, plan);
  const path = join(root, '.batches', 'state.sqlite');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const database = new DatabaseSync(process.argv[1]);
    database.exec("BEGIN IMMEDIATE; UPDATE batches SET revision=2; INSERT INTO runs VALUES('uncommitted','queued',NULL)");
    process.kill(process.pid, 'SIGKILL');
  `, path]);
  assert.equal(child.signal, 'SIGKILL');
  assert.equal(storedBatch(root, batch.id).revision, 1);
  const database = new DatabaseSync(path);
  assert.equal(database.prepare('SELECT count(*) AS count FROM runs').get().count, 0);
  database.close();
});

test('dispatch persists supervised completion and cancellation before admission', async context => {
  const root = await workspace(context);
  const batch = await enqueue(root, plan);
  await dispatch(root, batch.id, context.signal, {
    preflight: async () => {},
    execute: async (_plan, _job, options) => {
      const directory = join(root, options.runId);
      await mkdir(directory);
      const owner = new Supervisor(directory, options.runId);
      for (const phase of ['preparing', 'running', 'settling', 'terminal']) owner.transition(phase);
      return { status: 'completed', reason: 'finish' };
    },
  });
  const job = (await getBatch(root, batch.id)).jobs[0];
  assert.equal(job.status, 'completed');
  assert.equal(storedLease(root, job.run_id).state, 'terminal');
  const stopped = await enqueue(root, plan);
  await requestBatchStop(root, stopped.id);
  await dispatch(root, stopped.id, context.signal, { preflight: assert.fail });
  assert.equal(storedBatch(root, stopped.id).batch.jobs[0].status, 'cancelled');
});

test('unknown state versions refuse reads and dispatch without overwriting data', async context => {
  const root = await workspace(context);
  const batch = await enqueue(root, plan);
  const path = join(root, '.batches', 'state.sqlite');
  const database = new DatabaseSync(path);
  database.exec('PRAGMA user_version=99');
  database.close();
  await assert.rejects(getBatch(root, batch.id), /Unsupported queue state version/);
  await assert.rejects(dispatch(root, batch.id, context.signal), /Unsupported queue state version/);
  await assert.rejects(enqueue(root, plan), /Unsupported queue state version/);
  const check = new DatabaseSync(path);
  assert.equal(check.prepare('SELECT count(*) AS count FROM batches').get().count, 1);
  check.close();
});
