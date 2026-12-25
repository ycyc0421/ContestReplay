import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  batchApplyAgents,
  batchImportContests,
  exportSchemas,
} from '../dist/automation.js';
import { loadContest, sha256 } from '../dist/config.js';
import { Connections } from '../dist/connections.js';
import { saveAgentManifest, saveContest } from '../dist/author.js';
import { synthesizeTextContestPdf } from '../dist/pdf-synth.js';
import { chunkMatrixCells, makeChunkedPlans, MAX_CHUNKED_CELLS, planSchema } from '../dist/plan.js';
import { startStudio } from '../dist/studio.js';

const execFileAsync = promisify(execFile);
const CLI = resolve('dist/cli.js');
const FAKE_IMAGE = `sha256:${'a'.repeat(64)}`;

async function makeTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function seedLocalContest(base, id, opts = {}) {
  const dir = join(base, 'contests', id);
  await mkdir(dir, { recursive: true });
  const pdfPath = join(dir, 'problems.pdf');
  const answersPath = join(dir, 'judge.json');
  const contestPath = join(dir, 'contest.json');
  const pdfBytes = opts.pdfBytes ?? (await synthesizeTextContestPdf(
    [{ id: 'A', title: `Problem A (${id})`, body: 'Output 42.' }],
    pdfPath,
    { title: opts.title ?? `Contest ${id}`, overwrite: true, allowAsciiFallback: true },
  ), await readFile(pdfPath));
  if (opts.pdfBytes) await writeFile(pdfPath, pdfBytes, { mode: 0o600 });
  const answer = opts.answer ?? '42';
  await writeFile(
    answersPath,
    JSON.stringify({ schema_version: 1, problems: [{ id: 'A', max_points: 100, accepted_answers: [answer] }] }, null, 2) + '\n',
    { mode: 0o600 },
  );
  await saveContest(contestPath, {
    schema_version: 2,
    contest_id: id,
    data_version: opts.dataVersion ?? 1,
    title: opts.title ?? `Contest ${id}`,
    source: { name: 'Wave6 Test' },
    materials: { entrypoint: { kind: 'pdf', path: 'problems.pdf' } },
    judge: { kind: 'local', answers: { path: 'judge.json' } },
  });
  return `contests/${id}/contest.json`;
}

async function seedAgent(base, store, id, model = 'gpt-5.3-codex') {
  const target = join(base, 'agents', `${id}.toml`);
  await mkdir(join(base, 'agents'), { recursive: true });
  await saveAgentManifest(target, {
    kind: 'contestreplay.dev/agent',
    schema_version: 1,
    id,
    name: `Agent ${id}`,
    vendor: 'openai',
    model,
    provider: 'demo-provider',
    harness: { kind: 'codex', version: '0.170.0', options: { reasoning_effort: 'high' } },
  }, store);
  return `agents/${id}.toml`;
}

test('chunkMatrixCells & makeChunkedPlans partition >1,000 cells deterministically, keep repeat groups intact, and reject duplicates', async t => {
  // 1. Direct chunkMatrixCells tests
  const cells1250 = [];
  for (let a = 0; a < 5; a++) {
    for (let c = 0; c < 250; c++) {
      cells1250.push({ agent: `agents/a-${a}.toml`, contest: `contests/c-${c}/contest.json` });
    }
  }
  const chunks = chunkMatrixCells(cells1250);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].chunk_index, 1);
  assert.equal(chunks[0].chunk_total, 2);
  assert.equal(chunks[0].cell_count, 1000);
  assert.equal(chunks[0].job_count, 1000);
  assert.equal(chunks[1].chunk_index, 2);
  assert.equal(chunks[1].chunk_total, 2);
  assert.equal(chunks[1].cell_count, 250);
  assert.equal(chunks[1].job_count, 250);

  // Repeat groups must stay strictly inside one chunk
  const repeatedCells = [
    { agent: 'agents/a.toml', contest: 'contests/c1.json', repeats: 4 },
    { agent: 'agents/a.toml', contest: 'contests/c2.json', repeats: 4 },
    { agent: 'agents/a.toml', contest: 'contests/c3.json', repeats: 4 },
  ];
  const repChunks = chunkMatrixCells(repeatedCells, { maxCellsPerChunk: 100, maxJobsPerChunk: 10 });
  assert.equal(repChunks.length, 2);
  assert.equal(repChunks[0].cell_count, 2);
  assert.equal(repChunks[0].job_count, 8);
  assert.equal(repChunks[1].cell_count, 1);
  assert.equal(repChunks[1].job_count, 4);

  // Duplicate (agent, contest) pairs must be rejected
  assert.throws(
    () => chunkMatrixCells([
      { agent: 'agents/a.toml', contest: 'contests/c1.json' },
      { agent: 'agents/a.toml', contest: 'contests/c1.json' },
    ]),
    /Duplicate matrix cell/,
  );

  // Oversized (> MAX_CHUNKED_CELLS) cell schedules must be rejected cleanly
  assert.equal(MAX_CHUNKED_CELLS, 50_000);
  const overCapCells = Array.from({ length: MAX_CHUNKED_CELLS + 1 }, (_, i) => ({
    agent: `agents/a-${i % 200}.toml`,
    contest: `contests/c-${Math.floor(i / 200)}/contest.json`,
  }));
  assert.throws(
    () => chunkMatrixCells(overCapCells),
    /Maximum 50000 matrix cells supported per chunked schedule/,
  );

  // 2. makeChunkedPlans with 1,250 cells via in-memory loaders (fast, deterministic)
  const base = await makeTempDir(t, 'cr-w6-plan-');
  const fakeAgent = (file) => {
    const id = file.split('/').pop().replace('.toml', '');
    const d = sha256(id);
    return {
      agent: { agent_id: id, harness: { kind: 'codex', version: '0.170.0' } },
      agentName: `Agent ${id}`,
      speedTier: 'standard',
      connection: 'demo',
      profile: { id, harness: 'codex', model: 'gpt-5.3-codex', api: 'responses', base_url: 'https://api.openai.com/v1', api_key_env: 'OPENAI_API_KEY' },
      agentDigest: d,
      profileDigest: d,
      effectiveDigest: d,
      nativeDigest: undefined,
    };
  };
  const fakeContest = (file) => {
    const id = file.split('/').at(-2);
    const d = sha256(id);
    return {
      contest: {
        schema_version: 2,
        contest_id: id,
        data_version: 1,
        title: `Title ${id}`,
        source: { name: 'Synthetic' },
        materials: { entrypoint: { kind: 'pdf', path: 'p.pdf' }, attachments: [] },
        problems: [{ id: 'A', max_points: 100 }],
        rules: { time_limit_ms: 900_000, max_submissions: 10 },
        judge: { kind: 'local', answers: { path: 'judge.json' } },
      },
      contestRevision: d,
      contestDigest: d,
    };
  };

  const first = await makeChunkedPlans(
    { schema_version: 2, cells: cells1250 },
    base,
    {
      getImage: async () => FAKE_IMAGE,
      loaders: {
        loadAgent: async file => fakeAgent(file),
        loadContest: async file => fakeContest(file),
      },
    },
  );
  const second = await makeChunkedPlans(
    { schema_version: 2, cells: cells1250 },
    base,
    {
      getImage: async () => FAKE_IMAGE,
      loaders: {
        loadAgent: async file => fakeAgent(file),
        loadContest: async file => fakeContest(file),
      },
    },
  );

  assert.equal(first.chunked, true);
  assert.equal(first.total_cells, 1250);
  assert.equal(first.total_jobs, 1250);
  assert.equal(first.chunk_count, 2);
  assert.ok(first.chunk_group_id?.startsWith('chk_'));
  assert.equal(first.chunk_group_id, second.chunk_group_id, 'chunk_group_id must be deterministic');
  for (const chunk of first.chunks) {
    assert.doesNotThrow(() => planSchema.parse(chunk.plan));
  }
  assert.equal(first.chunks[0].plan.jobs.length, 1000);
  assert.equal(first.chunks[1].plan.jobs.length, 250);
});

test('cr coverage --emit-spec --chunk-size emits deterministic multi-chunk batch specs from SQLite gaps', async t => {
  const base = await makeTempDir(t, 'cr-w6-cov-base-');
  const root = await makeTempDir(t, 'cr-w6-cov-root-');
  const outDir = await makeTempDir(t, 'cr-w6-cov-out-');
  const connDir = await makeTempDir(t, 'cr-w6-cov-conn-');
  await chmod(connDir, 0o700);
  const store = new Connections(connDir);
  await store.create({
    id: 'demo-provider',
    label: 'Demo',
    protocol: 'responses',
    base_url: 'https://api.openai.com/v1',
    secret: 'sk-w6-test-secret-1234',
  });

  await seedAgent(base, store, 'alpha');
  await seedAgent(base, store, 'beta');
  await seedLocalContest(base, 'c-01');
  await seedLocalContest(base, 'c-02');
  await seedLocalContest(base, 'c-03');

  // 2 agents x 3 contests = 6 uncovered cells -> chunk-size 2 -> 3 deterministic specs
  const { stdout } = await execFileAsync(process.execPath, [
    CLI,
    'coverage',
    '--workspace', root,
    '--base', base,
    '--missing-only',
    '--emit-spec',
    '--chunk-size', '2',
    '--out', outDir,
    '--json',
  ], { env: { ...process.env, CR_CONNECTIONS_DIR: connDir } });

  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.total_cells, 6);
  assert.equal(parsed.chunk_count, 3);
  assert.equal(parsed.chunks.length, 3);
  assert.equal(parsed.files.length, 3);
  assert.ok(parsed.batch_spec && parsed.batch_spec.cells.length === 2);

  const filesOnDisk = (await readdir(outDir)).sort();
  assert.deepEqual(filesOnDisk, [
    'chunk-001-of-003.json',
    'chunk-002-of-003.json',
    'chunk-003-of-003.json',
  ]);

  const allEmittedCells = [];
  for (const name of filesOnDisk) {
    const spec = JSON.parse(await readFile(join(outDir, name), 'utf8'));
    assert.equal(spec.schema_version, 2);
    assert.equal(spec.cells.length, 2);
    allEmittedCells.push(...spec.cells);
  }
  assert.equal(allEmittedCells.length, 6);
  assert.equal(new Set(allEmittedCells.map(c => JSON.stringify([c.agent, c.contest]))).size, 6);
});

test('batchImportContests & CLI --if-exists bump-version is idempotent when unchanged, previews under dry-run, and atomically bumps data_version when changed', async t => {
  const base = await makeTempDir(t, 'cr-w6-bump-base-');
  const root = await makeTempDir(t, 'cr-w6-bump-root-');

  const makeItem = (title, answer) => ({
    document: {
      schema_version: 2,
      contest_id: 'w6-bump-contest',
      data_version: 1,
      title,
      source: { name: 'Wave6' },
      judge: {
        kind: 'local',
        problems: [{ id: 'A', max_points: 100, accepted_answers: [answer] }],
      },
    },
    synth_problems: [{ id: 'A', title: 'Sum', body: `Answer is ${answer}.` }],
    allow_ascii_fallback: true,
  });

  // 1. Initial import creates v1
  const initial = await batchImportContests([makeItem('Round 1', '42')], {
    base,
    root,
    dryRun: false,
    ifExists: 'bump-version',
  });
  assert.equal(initial.ok, true);
  assert.equal(initial.created, 1);
  assert.equal(initial.bumped, 0);
  assert.equal(initial.items[0].action, 'create');
  assert.equal(initial.items[0].data_version, 1);

  // 2. Identical re-import skips (true idempotency, zero churn!)
  const identical = await batchImportContests([makeItem('Round 1', '42')], {
    base,
    root,
    dryRun: false,
    ifExists: 'bump-version',
  });
  assert.equal(identical.ok, true);
  assert.equal(identical.created, 0);
  assert.equal(identical.skipped, 1);
  assert.equal(identical.bumped, 0);
  assert.equal(identical.items[0].action, 'skip');
  assert.equal(identical.items[0].data_version, 1);

  // 3. Dry-run with changed content previews data_version: 2 WITHOUT modifying disk
  const dryBump = await batchImportContests([makeItem('Round 1 Updated', '99')], {
    base,
    root,
    dryRun: true,
    ifExists: 'bump-version',
  });
  assert.equal(dryBump.ok, true);
  assert.equal(dryBump.dry_run, true);
  assert.equal(dryBump.bumped, 1);
  assert.equal(dryBump.items[0].action, 'bump-version');
  assert.equal(dryBump.items[0].previous_data_version, 1);
  assert.equal(dryBump.items[0].data_version, 2);

  const onDiskBefore = await loadContest(join(base, 'contests/w6-bump-contest.json'));
  assert.equal(onDiskBefore.contest.data_version, 1);
  assert.equal(onDiskBefore.contest.title, 'Round 1');

  // 4. Real run via CLI with --if-exists bump-version atomically bumps to v2
  const importFile = join(base, 'import-v2.json');
  await writeFile(importFile, JSON.stringify([makeItem('Round 1 Updated', '99')], null, 2) + '\n', { mode: 0o600 });
  const { stdout } = await execFileAsync(process.execPath, [
    CLI,
    'contest',
    'batch-import',
    importFile,
    '--workspace', root,
    '--base', base,
    '--if-exists', 'bump-version',
    '--json',
  ]);
  const cliBump = JSON.parse(stdout);
  assert.equal(cliBump.ok, true);
  assert.equal(cliBump.bumped, 1);
  assert.equal(cliBump.items[0].action, 'bump-version');
  assert.equal(cliBump.items[0].previous_data_version, 1);
  assert.equal(cliBump.items[0].data_version, 2);

  const onDiskAfter = await loadContest(join(base, 'contests/w6-bump-contest.json'));
  assert.equal(onDiskAfter.contest.data_version, 2);
  assert.equal(onDiskAfter.contest.title, 'Round 1 Updated');

  // 5. Re-running exact same input (still carrying data_version: 1) skips idempotently at v2!
  const postBumpIdempotent = await batchImportContests([makeItem('Round 1 Updated', '99')], {
    base,
    root,
    dryRun: false,
    ifExists: 'bump-version',
  });
  assert.equal(postBumpIdempotent.ok, true);
  assert.equal(postBumpIdempotent.skipped, 1);
  assert.equal(postBumpIdempotent.bumped, 0);
  assert.equal(postBumpIdempotent.items[0].action, 'skip');
  assert.equal(postBumpIdempotent.items[0].data_version, 2);

  // 6. Verify agent batch-apply dry-run & secret rejection remain strict
  const connDir = await makeTempDir(t, 'cr-w6-ag-conn-');
  await chmod(connDir, 0o700);
  const store = new Connections(connDir);
  await store.create({
    id: 'demo-provider',
    label: 'Demo',
    protocol: 'responses',
    base_url: 'https://api.openai.com/v1',
    secret: 'sk-w6-secret-999',
  });
  const secretReject = await batchApplyAgents(
    [{
      document: {
        kind: 'contestreplay.dev/agent',
        schema_version: 1,
        id: 'bad-agent',
        model: 'gpt-5.3-codex',
        provider: 'demo-provider',
        api_key: 'sk-leaked',
        harness: { kind: 'codex', version: '0.170.0', options: {} },
      },
    }],
    { base, store, dryRun: true, ifExists: 'skip' },
  );
  assert.equal(secretReject.ok, false);
  assert.equal(secretReject.errors[0].code, 'secret_rejected');
});

test('Studio GET /api/schema, GET /api/capabilities, chunked POST /api/plan + POST /api/batches/chunked, and POST /api/coverage/rerun-plan', async t => {
  const base = await makeTempDir(t, 'cr-w6-studio-base-');
  const root = await makeTempDir(t, 'cr-w6-studio-root-');
  const connDir = await makeTempDir(t, 'cr-w6-studio-conn-');
  await chmod(connDir, 0o700);
  const store = new Connections(connDir);
  await store.create({
    id: 'demo-provider',
    label: 'Demo Provider',
    protocol: 'responses',
    base_url: 'https://api.openai.com/v1',
    secret: 'sk-w6-studio-secret-should-never-appear',
  });

  const agent1 = await seedAgent(base, store, 'alpha');
  const c1 = await seedLocalContest(base, 'c1');
  const c2 = await seedLocalContest(base, 'c2');
  const c3 = await seedLocalContest(base, 'c3');
  const c4 = await seedLocalContest(base, 'c4');
  const c5 = await seedLocalContest(base, 'c5');

  const executedJobs = [];
  const studio = await startStudio(root, 0, {
    base,
    store,
    getImage: async () => FAKE_IMAGE,
    queue: {
      preflight: async () => {},
      execute: async (_plan, job) => {
        executedJobs.push(`${job.agent_id}:${job.contest_id}`);
        return { status: 'completed', reason: 'finished' };
      },
    },
  });
  t.after(() => studio.close());

  const headers = {
    'Content-Type': 'application/json',
    'Origin': studio.url,
    'X-CR-Studio': '1',
  };

  // 1. Capabilities discovery
  const capRes = await fetch(`${studio.url}/api/capabilities`);
  assert.equal(capRes.status, 200);
  const caps = await capRes.json();
  assert.equal(caps.schema_endpoint, '/api/schema');
  assert.equal(caps.features.batch_chunks, true);
  assert.equal(caps.features.schema_export, true);
  assert.equal(caps.features.contest_bump_version, true);

  // 2. Machine-readable schema export (zero secrets)
  const schemaAllRes = await fetch(`${studio.url}/api/schema`);
  assert.equal(schemaAllRes.status, 200);
  const schemaText = await schemaAllRes.text();
  assert.ok(!schemaText.includes('sk-w6-studio-secret'));
  const schemaAll = JSON.parse(schemaText);
  assert.deepEqual(schemaAll, exportSchemas('all'));
  for (const key of ['agent', 'contest', 'batch', 'plan', 'results', 'agent_batch_apply', 'contest_batch_import', 'chunked_plan', 'coverage_rerun']) {
    assert.ok(schemaAll.schemas[key], `missing /api/schema key: ${key}`);
  }

  const schemaAutoRes = await fetch(`${studio.url}/api/schema?target=automation`);
  assert.equal(schemaAutoRes.status, 200);
  const schemaAuto = await schemaAutoRes.json();
  assert.deepEqual(Object.keys(schemaAuto.schemas).sort(), [
    'agent_batch_apply',
    'chunked_plan',
    'contest_batch_import',
    'coverage_rerun',
  ]);

  const schemaBadRes = await fetch(`${studio.url}/api/schema?target=nonexistent`);
  assert.equal(schemaBadRes.status, 400);

  // 3. Backward-compatible single plan response (no chunk_size, <= 1000 cells)
  const singlePlanRes = await fetch(`${studio.url}/api/plan`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ schema_version: 2, cells: [{ agent: agent1, contest: c1 }] }),
  });
  assert.equal(singlePlanRes.status, 200);
  const singlePlan = await singlePlanRes.json();
  assert.deepEqual(Object.keys(singlePlan).sort(), ['jobs', 'token']);
  assert.equal(singlePlan.jobs.length, 1);

  // 4. Chunked plan response (5 cells, chunk_size: 2 -> 3 chunks)
  const chunkedPlanRes = await fetch(`${studio.url}/api/plan`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      schema_version: 2,
      chunk_size: 2,
      cells: [c1, c2, c3, c4, c5].map(contest => ({ agent: agent1, contest })),
    }),
  });
  assert.equal(chunkedPlanRes.status, 200);
  const chunkedPlan = await chunkedPlanRes.json();
  assert.equal(chunkedPlan.chunked, true);
  assert.equal(chunkedPlan.chunk_count, 3);
  assert.equal(chunkedPlan.total_cells, 5);
  assert.equal(chunkedPlan.total_jobs, 5);
  assert.ok(chunkedPlan.chunk_group_id.startsWith('chk_'));
  assert.equal(chunkedPlan.plans.length, 3);
  assert.equal(chunkedPlan.chunks.length, 3);
  assert.deepEqual(chunkedPlan.chunks.map(c => c.job_count), [2, 2, 1]);

  // 5. Launch chunked batches sequentially via POST /api/batches/chunked
  const launchRes = await fetch(`${studio.url}/api/batches/chunked`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ token: chunkedPlan.token, concurrency: 1 }),
  });
  assert.equal(launchRes.status, 202);
  const launched = await launchRes.json();
  assert.equal(launched.chunk_count, 3);
  assert.equal(launched.batch_ids.length, 3);
  assert.equal(launched.chunk_group_id, chunkedPlan.chunk_group_id);

  // Wait for all 3 linked chunks to finish sequentially
  const deadline = Date.now() + 10_000;
  let batchesPayload;
  while (Date.now() < deadline) {
    const res = await fetch(`${studio.url}/api/batches`);
    batchesPayload = await res.json();
    if (!batchesPayload.busy && batchesPayload.batches.length === 3 &&
        batchesPayload.batches.every(b => b.jobs.every(j => j.status === 'completed'))) {
      break;
    }
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(batchesPayload.busy, false);
  assert.equal(batchesPayload.batches.length, 3);
  assert.deepEqual(
    batchesPayload.batches.map(b => [b.chunk_group_id, b.chunk_index, b.chunk_total, b.jobs.length]),
    [
      [chunkedPlan.chunk_group_id, 1, 3, 2],
      [chunkedPlan.chunk_group_id, 2, 3, 2],
      [chunkedPlan.chunk_group_id, 3, 3, 1],
    ],
  );
  assert.deepEqual(executedJobs, ['alpha:c1', 'alpha:c2', 'alpha:c3', 'alpha:c4', 'alpha:c5']);

  // 6. POST /api/coverage/rerun-plan with explicit chunk_size on a newly added 2nd agent
  await seedAgent(base, store, 'beta');
  const rerunPlanRes = await fetch(`${studio.url}/api/coverage/rerun-plan`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ agent_ids: ['beta'], chunk_size: 2 }),
  });
  assert.equal(rerunPlanRes.status, 200);
  const rerunPlan = await rerunPlanRes.json();
  assert.equal(rerunPlan.empty, false);
  assert.equal(rerunPlan.chunked, true);
  assert.equal(rerunPlan.chunk_count, 3);
  assert.equal(rerunPlan.total_cells, 5);
  assert.ok(rerunPlan.token);
});
