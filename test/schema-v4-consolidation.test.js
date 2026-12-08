import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  agentRevision,
  loadAgent,
  loadContest,
  normalizeRemoteJudgeAuth,
  resolveEffectivePointsKnown,
  resolveEffectiveProblemMap,
  resolveOjAccountPolicy,
} from '../dist/config.js';
import { Connections } from '../dist/connections.js';
import { harnessCapabilities, resolveCodexServiceTier } from '../dist/harnesses.js';
import { createCodeforcesJudge, createQojJudge, OjAccounts } from '../dist/judges/index.js';
import { synthesizeTextContestPdf } from '../dist/pdf-synth.js';
import { makePlan, verifyJob } from '../dist/plan.js';
import { protocolDigestForPreset } from '../dist/protocol.js';
import { readRunProgress, summarizeCompletedRun } from '../dist/progress.js';
import { exportRun, scoreResult } from '../dist/results.js';
import { WorkspaceIndex } from '../dist/sqlite-index.js';
import { startStudio } from '../dist/studio.js';
import {
  batchesResponseSchema,
  catalogAgentSchema,
  contestItemResponseSchema,
  coverageResponseSchema,
  planResponseSchema,
  providerResponseSchema,
  rankedResultsResponseSchema,
} from '../dist/studio-contract.js';

const fakeImage = 'sha256:' + 'b'.repeat(64);
const getImage = async () => fakeImage;

async function makeTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function setupStudioFixture(t, prefix) {
  const dir = await makeTempDir(t, prefix);
  const base = join(dir, 'workspace');
  const root = join(dir, 'runs');
  await mkdir(base, { recursive: true });
  await mkdir(root, { recursive: true });
  const prevStorage = process.env.CR_CREDENTIAL_STORAGE;
  process.env.CR_CREDENTIAL_STORAGE = 'file';
  t.after(() => {
    if (prevStorage === undefined) delete process.env.CR_CREDENTIAL_STORAGE;
    else process.env.CR_CREDENTIAL_STORAGE = prevStorage;
  });
  const store = new Connections(join(dir, 'providers'));
  const ojAccounts = new OjAccounts(join(dir, 'oj-accounts'));
  const studio = await startStudio(root, 0, { base, store, ojAccounts, getImage });
  t.after(() => studio.close());

  const req = async (path, { method, body, headers } = {}) => {
    const httpMethod = method ?? (body !== undefined ? 'POST' : 'GET');
    const res = await fetch(`${studio.url}${path}`, {
      method: httpMethod,
      headers: {
        Origin: studio.url,
        ...(httpMethod !== 'GET' ? { 'X-CR-Studio': '1' } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let value;
    try { value = JSON.parse(text); } catch { value = text; }
    return { status: res.status, value, text };
  };

  return { dir, base, root, store, ojAccounts, studio, req };
}

test('Stage 1.1: Contest unified problems[].remote_id, points_verified, and tagged-union judge.auth', async t => {
  const dir = await makeTempDir(t, 'cr-stage1-contest-');
  const pdfPath = join(dir, 'problems.pdf');
  await synthesizeTextContestPdf([
    { id: '1', title: 'Alpha', body: 'Solve 1.' },
    { id: '2', title: 'Beta', body: 'Solve 2.' },
  ], pdfPath);

  // 1. Legacy judge.problem_map vs canonical problems[].remote_id yield identical contestRevision
  const legacyPath = join(dir, 'legacy.json');
  await writeFile(legacyPath, JSON.stringify({
    schema_version: 2,
    contest_id: 'cf-2050',
    data_version: 1,
    title: 'CF Round 2050',
    source: { name: 'Codeforces' },
    materials: { entrypoint: { kind: 'pdf', path: 'problems.pdf' } },
    problems: [
      { id: '1', max_points: 500 },
      { id: '2', max_points: 1000 },
    ],
    judge: {
      kind: 'codeforces',
      contest_id: 2050,
      account_id: 'cf-acc',
      languages: { cpp20: '89' },
      problem_map: { '1': 'A', '2': 'B' },
      points_known: true,
    },
  }));

  const canonicalPath = join(dir, 'canonical.json');
  await writeFile(canonicalPath, JSON.stringify({
    schema_version: 2,
    contest_id: 'cf-2050',
    data_version: 1,
    title: 'CF Round 2050',
    source: { name: 'Codeforces' },
    materials: { entrypoint: { kind: 'pdf', path: 'problems.pdf' } },
    problems: [
      { id: '1', max_points: 500, remote_id: 'A', points_verified: true },
      { id: '2', max_points: 1000, remote_id: 'B', points_verified: true },
    ],
    judge: {
      kind: 'codeforces',
      contest_id: 2050,
      auth: { mode: 'account', account_id: 'cf-acc' },
      languages: { cpp20: '89' },
    },
  }));

  const legacyLoaded = await loadContest(legacyPath);
  const canonicalLoaded = await loadContest(canonicalPath);
  assert.equal(canonicalLoaded.contestRevision, legacyLoaded.contestRevision);
  assert.deepEqual(canonicalLoaded.effectiveProblemMap, { '1': 'A', '2': 'B' });
  assert.equal(canonicalLoaded.pointsKnown, true);
  assert.deepEqual(canonicalLoaded.judgeAuth, { mode: 'account', account_id: 'cf-acc' });
  assert.deepEqual(legacyLoaded.judgeAuth, { mode: 'account', account_id: 'cf-acc' });

  // 2. Partial points_verified derives points_known = false
  assert.equal(
    resolveEffectivePointsKnown({ kind: 'codeforces' }, [{ points_verified: true }, { points_verified: false }]),
    false,
  );
  assert.throws(
    () => resolveEffectivePointsKnown({ kind: 'codeforces', points_known: true }, [{ points_verified: false }]),
    /Conflicting judge\.points_known/,
  );

  // 3. Conflicting remote_id vs judge.problem_map is rejected
  const conflictMapPath = join(dir, 'conflict-map.json');
  await writeFile(conflictMapPath, JSON.stringify({
    schema_version: 2,
    contest_id: 'cf-conflict',
    data_version: 1,
    title: 'Conflict',
    source: { name: 'CF' },
    materials: { entrypoint: { kind: 'pdf', path: 'problems.pdf' } },
    problems: [{ id: '1', max_points: 500, remote_id: 'A' }],
    judge: {
      kind: 'codeforces',
      contest_id: 2050,
      auth: { mode: 'pool', pool: 'cf-pool' },
      languages: { cpp20: '89' },
      problem_map: { '1': 'B' },
    },
  }));
  await assert.rejects(loadContest(conflictMapPath), /Conflicting remote_id and judge\.problem_map/);

  // 4. remote_id on local judge is rejected
  const judgeFile = join(dir, 'judge.json');
  await writeFile(judgeFile, JSON.stringify({
    schema_version: 1,
    problems: [{ id: '1', max_points: 100, accepted_answers: ['42'] }],
  }));
  const badLocalPath = join(dir, 'bad-local.json');
  await writeFile(badLocalPath, JSON.stringify({
    schema_version: 2,
    contest_id: 'bad-local',
    data_version: 1,
    title: 'Bad Local',
    source: { name: 'Local' },
    materials: { entrypoint: { kind: 'pdf', path: 'problems.pdf' } },
    problems: [{ id: '1', max_points: 100, remote_id: 'A' }],
    judge: { kind: 'local', answers: { path: 'judge.json' } },
  }));
  await assert.rejects(loadContest(badLocalPath), /Local judge problems cannot specify remote_id/);

  // 5. normalizeRemoteJudgeAuth handles all 3 modes & rejects contradictory mixes
  assert.deepEqual(
    normalizeRemoteJudgeAuth({ kind: 'qoj', auth: { mode: 'pool', pool: 'icpc' } }),
    { auth: { mode: 'pool', pool: 'icpc' }, pool: 'icpc', explicit_env: false },
  );
  assert.deepEqual(
    normalizeRemoteJudgeAuth({ kind: 'codeforces', auth: { mode: 'env', handle: 'tourist' } }),
    { auth: { mode: 'env', handle: 'tourist' }, handle: 'tourist', explicit_env: true },
  );
  assert.throws(
    () => normalizeRemoteJudgeAuth({ kind: 'codeforces', auth: { mode: 'env' } }),
    /requires handle/,
  );
  assert.throws(
    () => normalizeRemoteJudgeAuth({ kind: 'qoj', auth: { mode: 'account', account_id: 'a1' }, pool: 'p1' }),
    /Conflicting judge\.auth/,
  );
  assert.throws(
    () => normalizeRemoteJudgeAuth({ kind: 'qoj', auth: { mode: 'account', account_id: 'a1' }, account_id: 'a2' }),
    /Conflicting judge\.auth\.account_id/,
  );

  // 6. resolveOjAccountPolicy & judge adapters honor tagged-union auth & inline problems[].remote_id
  const ojStore = new OjAccounts(join(dir, 'oj'));
  const prevStorage = process.env.CR_CREDENTIAL_STORAGE;
  process.env.CR_CREDENTIAL_STORAGE = 'file';
  t.after(() => {
    if (prevStorage === undefined) delete process.env.CR_CREDENTIAL_STORAGE;
    else process.env.CR_CREDENTIAL_STORAGE = prevStorage;
  });
  await ojStore.create({
    id: 'qoj-acc-1',
    label: 'QOJ Acc',
    platform: 'qoj',
    handle: 'qoj_bot',
    pool: 'icpc-pool',
    transport: 'cookie',
    secret: 'UOJSESSID=abc123',
  });
  const policyAcc = await resolveOjAccountPolicy(
    { kind: 'qoj', auth: { mode: 'account', account_id: 'qoj-acc-1' }, languages: { cpp20: 'C++20' } },
    ojStore,
  );
  assert.equal(policyAcc.mode, 'account_pool');
  assert.equal(policyAcc.matchedAccounts[0].id, 'qoj-acc-1');

  const policyPool = await resolveOjAccountPolicy(
    { kind: 'qoj', auth: { mode: 'pool', pool: 'icpc-pool' }, languages: { cpp20: 'C++20' } },
    ojStore,
  );
  assert.equal(policyPool.mode, 'account_pool');
  assert.equal(policyPool.matchedAccounts[0].id, 'qoj-acc-1');

  // Direct judge construction with inline problems[].remote_id & auth succeeds without error
  const cfJudge = createCodeforcesJudge({
    contest_id: 2050,
    auth: { mode: 'env', handle: 'tester' },
    languages: { cpp20: '89' },
    problems: [{ id: '1', remote_id: 'A' }],
  });
  assert.equal(cfJudge.kind, 'codeforces');
  const qojJudge = createQojJudge({
    contest_id: 42,
    auth: { mode: 'account', account_id: 'qoj-acc-1' },
    languages: { cpp20: 'C++20' },
    problems: [{ id: '1', remote_id: 'qoj:1001' }],
  }, { accounts: ojStore });
  assert.equal(qojJudge.kind, 'qoj');
  assert.deepEqual(resolveEffectiveProblemMap('qoj', [{ id: '1', remote_id: 'qoj:1001' }]), { '1': '1001' });
});

test('Stage 1.2: Agent speed_tier -> Codex service_tier, Provider protocols/flags, catalog legacy_env, & Provider error copy', async t => {
  const { base, store, req } = await setupStudioFixture(t, 'cr-stage1-agent-');

  // 1. Codex capabilities no longer expose duplicate service_tier field
  const caps = (await req('/api/capabilities')).value;
  const codexCap = caps.harnesses.find(h => h.id === 'codex');
  assert.ok(codexCap);
  assert.deepEqual(codexCap.fields.map(f => f.id), ['reasoning_effort']);
  assert.deepEqual(harnessCapabilities().find(h => h.id === 'codex').fields.map(f => f.id), ['reasoning_effort']);

  // 2. resolveCodexServiceTier derivation & explicit override precedence
  assert.equal(resolveCodexServiceTier(undefined, undefined), undefined);
  assert.equal(resolveCodexServiceTier('standard', undefined), undefined);
  assert.equal(resolveCodexServiceTier('fast', undefined), 'fast');
  assert.equal(resolveCodexServiceTier('ultrafast', undefined), 'priority');
  assert.equal(resolveCodexServiceTier('fast', 'standard'), 'standard');
  assert.equal(resolveCodexServiceTier('standard', 'priority'), 'priority');
  assert.equal(resolveCodexServiceTier('ultrafast', 'default'), 'priority');

  // 3. Provider API accepts & exposes all 4 protocols + supports_fast/supports_ultrafast via POST/GET/PUT/PATCH
  const createdProvider = await req('/api/providers', {
    body: {
      id: 'relay-multi',
      label: 'Multi Relay',
      protocol: 'passthrough',
      base_url: 'https://api.openai.com/v1',
      secret: 'sk-test-secret-0001',
      supports_fast: true,
      supports_ultrafast: false,
    },
  });
  assert.equal(createdProvider.status, 201, createdProvider.text);
  providerResponseSchema.parse(createdProvider.value);
  assert.equal(createdProvider.value.protocol, 'passthrough');
  assert.equal(createdProvider.value.supports_fast, true);
  assert.equal(createdProvider.value.supports_ultrafast, false);

  const fetchedProvider = await req('/api/providers/relay-multi');
  assert.equal(fetchedProvider.status, 200, fetchedProvider.text);
  assert.equal(fetchedProvider.value.supports_ultrafast, false);

  const putProvider = await req('/api/providers/relay-multi', {
    method: 'PUT',
    body: { protocol: 'chat-completions', supports_ultrafast: true },
  });
  assert.equal(putProvider.status, 200, putProvider.text);
  assert.equal(putProvider.value.protocol, 'chat-completions');
  assert.equal(putProvider.value.supports_ultrafast, true);

  const patchBack = await req('/api/providers/relay-multi', {
    method: 'PATCH',
    body: { protocol: 'responses', supports_fast: true, supports_ultrafast: true },
  });
  assert.equal(patchBack.status, 200, patchBack.text);
  assert.equal(patchBack.value.protocol, 'responses');

  // 4. Saving Codex agent with speed_tier='fast' derives service_tier='fast' in effective config without duplicating into options
  const fastAgentRes = await req('/api/agents', {
    body: {
      document: {
        kind: 'contestreplay.dev/agent',
        schema_version: 1,
        id: 'codex-fast',
        name: 'Codex Fast',
        model: 'gpt-5.3-codex',
        speed_tier: 'fast',
        provider: 'relay-multi',
        harness: { kind: 'codex', version: '0.170.0', options: { reasoning_effort: 'high' } },
      },
    },
  });
  assert.equal(fastAgentRes.status, 201, fastAgentRes.text);
  assert.equal(fastAgentRes.value.manifest.harness.options.service_tier, undefined);
  const loadedFast = await loadAgent(fastAgentRes.value.path, store);
  assert.equal(loadedFast.profile.service_tier, 'fast');
  const previewFast = await req('/api/agents/preview', {
    body: { document: fastAgentRes.value.manifest },
  });
  assert.equal(previewFast.status, 200, previewFast.text);
  assert.match(previewFast.value.content, /service_tier = "fast"/);

  // 5. Missing Provider returns clear Provider terminology (never stale "Connection is unavailable")
  const missingProvRes = await req('/api/agents/validate', {
    body: {
      document: {
        kind: 'contestreplay.dev/agent',
        schema_version: 1,
        id: 'broken-agent',
        model: 'gpt-5.3-codex',
        provider: 'does-not-exist',
        harness: { kind: 'codex', version: '0.170.0', options: {} },
      },
    },
  });
  assert.equal(missingProvRes.status, 400);
  assert.match(missingProvRes.value.error, /Provider is unavailable/i);
  assert.ok(!/Connection is unavailable/i.test(missingProvRes.text));

  // 6. Legacy api_key_env agent in catalog reports provider_mode: 'legacy_env' and provider_available: false
  await mkdir(join(base, 'agents'), { recursive: true });
  await writeFile(join(base, 'agents', 'legacy-codex.toml'), [
    'id = "legacy-codex"',
    'harness = "codex"',
    'model = "gpt-5.3-codex"',
    'speed_tier = "fast"',
    'api_key_env = "OPENAI_API_KEY"',
  ].join('\n') + '\n');
  const legacyLoaded = await loadAgent(join(base, 'agents', 'legacy-codex.toml'), store);
  assert.equal(legacyLoaded.profile.service_tier, 'fast');

  const catalogRes = await req('/api/catalog/agents');
  assert.equal(catalogRes.status, 200, catalogRes.text);
  const providerEntry = catalogRes.value.agents.find(a => a.id === 'codex-fast');
  const legacyEntry = catalogRes.value.agents.find(a => a.id === 'legacy-codex');
  catalogAgentSchema.parse(providerEntry);
  catalogAgentSchema.parse(legacyEntry);
  assert.equal(providerEntry.provider_mode, 'provider');
  assert.equal(providerEntry.provider_available, true);
  assert.equal(legacyEntry.provider_mode, 'legacy_env');
  assert.equal(legacyEntry.provider_available, false);
  assert.equal(legacyEntry.valid, true);
});

test('Stage 1.3 & 1.4: Split agent_revision/protocol_sha256, display snapshots, final_summary, unified Standings/Coverage scores, managed paths, & logical id CRUD', async t => {
  const { base, root, store, ojAccounts, req } = await setupStudioFixture(t, 'cr-stage1-rev-');
  await store.create({
    id: 'openai-main',
    label: 'OpenAI Main',
    protocol: 'responses',
    base_url: 'https://api.openai.com/v1',
    secret: 'sk-stage1-test-key',
    supports_fast: true,
  });
  await ojAccounts.create({
    id: 'cf-bot',
    label: 'CF Bot',
    platform: 'codeforces',
    handle: 'cf_bot',
    pool: 'main',
    transport: 'cookie',
    secret: 'JSESSIONID=testcookie',
  });

  // Create one Agent via Studio
  const agentSave = await req('/api/agents', {
    body: {
      document: {
        kind: 'contestreplay.dev/agent',
        schema_version: 1,
        id: 'codex-steady',
        name: 'Codex Steady Runner',
        model: 'gpt-5.3-codex',
        provider: 'openai-main',
        harness: { kind: 'codex', version: '0.170.0', options: { reasoning_effort: 'high' } },
      },
    },
  });
  assert.equal(agentSave.status, 201, agentSave.text);

  // Create 2 contests with DIFFERENT protocol presets (short vs icpc-5h)
  const pdfPath = join(base, 'paper.pdf');
  await synthesizeTextContestPdf([
    { id: 'A', title: 'Alpha', body: 'Solve A.' },
    { id: 'B', title: 'Beta', body: 'Solve B.' },
    { id: 'C', title: 'Gamma', body: 'Solve C.' },
  ], pdfPath);

  const shortContestSave = await req('/api/contests', {
    body: {
      document: {
        schema_version: 2,
        contest_id: 'icpc-demo-short',
        data_version: 1,
        title: '2026 Spring Demo (Short)',
        source: { name: 'Internal' },
        materials: { entrypoint: { kind: 'pdf', path: pdfPath } },
        rules: { time_limit_ms: 900_000, max_submissions: 50, protocol_preset: 'short', scoring_mode: 'icpc' },
        judge: {
          kind: 'local',
          problems: [
            { id: 'A', max_points: 200, accepted_answers: ['1'] },
            { id: 'B', max_points: 200, accepted_answers: ['2'] },
            { id: 'C', max_points: 200, accepted_answers: ['3'] },
          ],
        },
      },
    },
  });
  assert.equal(shortContestSave.status, 201, shortContestSave.text);
  assert.ok(shortContestSave.value.path.endsWith('contests/icpc-demo-short/contest.json'));

  const longContestSave = await req('/api/contests', {
    body: {
      document: {
        schema_version: 2,
        contest_id: 'cf-demo-5h',
        data_version: 1,
        title: 'CF Marathon 5H',
        source: { name: 'Codeforces' },
        materials: { entrypoint: { kind: 'pdf', path: pdfPath } },
        rules: { time_limit_ms: 5 * 60 * 60_000, max_submissions: 100, protocol_preset: 'icpc-5h', scoring_mode: 'cf' },
        problems: [
          { id: 'A', max_points: 500, remote_id: 'A', points_verified: true },
          { id: 'B', max_points: 1000, remote_id: 'B', points_verified: true },
          { id: 'C', max_points: 1500, remote_id: 'C', points_verified: true },
        ],
        judge: {
          kind: 'codeforces',
          contest_id: 2050,
          auth: { mode: 'account', account_id: 'cf-bot' },
          languages: { cpp20: '89' },
        },
      },
    },
  });
  assert.equal(longContestSave.status, 201, longContestSave.text);
  assert.ok(longContestSave.value.path.endsWith('contests/cf-demo-5h/contest.json'));

  // Explicit file path is still honored when provided
  await mkdir(join(base, 'custom'), { recursive: true });
  const explicitSave = await req('/api/contests', {
    body: {
      file: 'custom/explicit-round.json',
      document: {
        schema_version: 2,
        contest_id: 'explicit-round',
        data_version: 1,
        title: 'Explicit Path Round',
        source: { name: 'Internal' },
        materials: { entrypoint: { kind: 'pdf', path: pdfPath } },
        judge: { kind: 'local', problems: [{ id: 'A', max_points: 100, accepted_answers: ['1'] }] },
      },
    },
  });
  assert.equal(explicitSave.status, 201, explicitSave.text);
  assert.ok(explicitSave.value.path.endsWith('custom/explicit-round.json'));

  // OJ account referenced via canonical judge.auth cannot be deleted
  assert.equal((await req('/api/oj-accounts/cf-bot', { method: 'DELETE' })).status, 409);

  // Logical id resolution on GET/PUT/DELETE for both Agents and Contests
  const agentById = await req('/api/agents/item?id=codex-steady');
  assert.equal(agentById.status, 200, agentById.text);
  assert.equal(agentById.value.path, 'agents/codex-steady.toml');
  assert.equal((await req('/api/agents/item?id=nonexistent-agent')).status, 404);

  const contestById = await req('/api/contests/item?id=cf-demo-5h');
  assert.equal(contestById.status, 200, contestById.text);
  contestItemResponseSchema.parse(contestById.value);
  assert.equal(contestById.value.path, 'contests/cf-demo-5h/contest.json');
  assert.deepEqual(contestById.value.auth, { mode: 'account', account_id: 'cf-bot' });
  assert.equal(contestById.value.points_known, true);

  // Ambiguous logical id returns 409
  await writeFile(join(base, 'agents', 'codex-steady-dup.toml'), await readFile(agentSave.value.path, 'utf8'));
  assert.equal((await req('/api/agents/item?id=codex-steady')).status, 409);
  await rm(join(base, 'agents', 'codex-steady-dup.toml'));

  // Plan same Agent against short + icpc-5h contests -> IDENTICAL agent_revision, DISTINCT protocol_sha256, & contest_title carried
  const plan = await makePlan({
    schema_version: 2,
    cells: [
      { agent: 'agents/codex-steady.toml', contest: 'contests/icpc-demo-short/contest.json' },
      { agent: 'agents/codex-steady.toml', contest: 'contests/cf-demo-5h/contest.json' },
    ],
  }, base, getImage, store);
  assert.equal(plan.jobs.length, 2);
  assert.equal(plan.jobs[0].agent_revision, plan.jobs[1].agent_revision, 'One Agent must have ONE stable agent_revision across contests');
  assert.equal(plan.jobs[0].agent_revision, agentSave.value.revision);
  assert.equal(plan.jobs[0].protocol_preset, 'short');
  assert.equal(plan.jobs[1].protocol_preset, 'icpc-5h');
  assert.equal(plan.jobs[0].protocol_sha256, protocolDigestForPreset('short'));
  assert.equal(plan.jobs[1].protocol_sha256, protocolDigestForPreset('icpc-5h'));
  assert.notEqual(plan.jobs[0].protocol_sha256, plan.jobs[1].protocol_sha256);
  assert.equal(plan.jobs[0].contest_title, '2026 Spring Demo (Short)');
  assert.equal(plan.jobs[1].contest_title, 'CF Marathon 5H');

  // verifyJob rejects tampered protocol_sha256 even when agent_revision is unchanged
  await assert.rejects(
    verifyJob(plan, { ...plan.jobs[0], protocol_sha256: protocolDigestForPreset('icpc-5h') }, store),
    /Plan protocol fingerprint changed/,
  );

  // Studio POST /api/plan exposes contest_title & protocol_sha256
  const planRes = await req('/api/plan', {
    body: {
      schema_version: 2,
      cells: [
        { agent: 'agents/codex-steady.toml', contest: 'contests/icpc-demo-short/contest.json' },
        { agent: 'agents/codex-steady.toml', contest: 'contests/cf-demo-5h/contest.json' },
      ],
    },
  });
  assert.equal(planRes.status, 200, planRes.text);
  planResponseSchema.parse(planRes.value);
  assert.equal(planRes.value.jobs[0].agent_revision, planRes.value.jobs[1].agent_revision);
  assert.equal(planRes.value.jobs[0].contest_title, '2026 Spring Demo (Short)');
  assert.equal(planRes.value.jobs[1].contest_title, 'CF Marathon 5H');
  assert.notEqual(planRes.value.jobs[0].protocol_sha256, planRes.value.jobs[1].protocol_sha256);

  // Seed a completed ICPC 3x200 (600 raw max) run and verify unified scores across Dashboard (final_summary),
  // Coverage (/api/coverage + WorkspaceIndex), and Standings (/api/results/ranked + scoreResult)
  const loadedShortContest = await loadContest(shortContestSave.value.path);
  const loadedAgent = await loadAgent(agentSave.value.path, store);
  const runId = randomUUID();
  const batchId = randomUUID();
  await mkdir(join(root, '.batches'), { recursive: true });
  await mkdir(join(root, runId), { recursive: true });
  const runMeta = {
    schema_version: 1,
    run_id: runId,
    created_at: '2026-06-01T10:00:00.000Z',
    contest_id: 'icpc-demo-short',
    contest_title: '2026 Spring Demo (Short)',
    data_version: 1,
    contest_revision: loadedShortContest.contestRevision,
    input_sha256: { contest: loadedShortContest.contestDigest },
    problems: [
      { id: 'A', max_points: 200 },
      { id: 'B', max_points: 200 },
      { id: 'C', max_points: 200 },
    ],
    protocol_id: 'codex-pdf-pages-mcp',
    protocol_version: 2,
    protocol_preset: 'short',
    protocol_sha256: protocolDigestForPreset('short'),
    scoring_mode: 'icpc',
    rules: { time_limit_ms: 900_000, max_submissions: 50, protocol_preset: 'short', scoring_mode: 'icpc' },
    agent_id: 'codex-steady',
    agent_name: 'Codex Steady Runner',
    agent_revision: agentRevision(loadedAgent, fakeImage),
    agent_digests: {
      source_sha256: loadedAgent.agentDigest,
      profile_sha256: loadedAgent.profileDigest,
      effective_sha256: loadedAgent.effectiveDigest,
    },
    harness: { kind: 'codex', version: '0.170.0' },
    model: { model: 'gpt-5.3-codex', speed_tier: 'standard', reasoning_effort: 'high' },
  };
  await writeFile(join(root, runId, 'run.json'), JSON.stringify(runMeta, null, 2));
  await writeFile(join(root, runId, 'events.jsonl'), [
    JSON.stringify({ schema_version: 1, seq: 1, elapsed_ms: 0, type: 'run_started', started_at: '2026-06-01T10:00:00.000Z' }),
    JSON.stringify({ schema_version: 1, seq: 2, elapsed_ms: 10_000, type: 'submission_received', submission_id: 's1', problem_id: 'A' }),
    JSON.stringify({ schema_version: 1, seq: 3, elapsed_ms: 11_000, type: 'submission_judged', submission_id: 's1', problem_id: 'A', verdict: 'accepted', points_awarded: 200, max_points: 200 }),
    JSON.stringify({ schema_version: 1, seq: 4, elapsed_ms: 20_000, type: 'submission_received', submission_id: 's2', problem_id: 'B' }),
    JSON.stringify({ schema_version: 1, seq: 5, elapsed_ms: 21_000, type: 'submission_judged', submission_id: 's2', problem_id: 'B', verdict: 'accepted', points_awarded: 200, max_points: 200 }),
    JSON.stringify({ schema_version: 1, seq: 6, elapsed_ms: 30_000, type: 'submission_received', submission_id: 's3', problem_id: 'C' }),
    JSON.stringify({ schema_version: 1, seq: 7, elapsed_ms: 31_000, type: 'submission_judged', submission_id: 's3', problem_id: 'C', verdict: 'accepted', points_awarded: 200, max_points: 200 }),
    JSON.stringify({ schema_version: 1, seq: 8, elapsed_ms: 35_000, type: 'run_ended', status: 'completed', reason: 'finish', score: 600, max_score: 600 }),
  ].join('\n') + '\n');

  await writeFile(join(root, '.batches', `${batchId}.json`), JSON.stringify({
    schema_version: 1,
    id: batchId,
    created_at: '2026-06-01T10:00:00.000Z',
    plan: {
      schema_version: 2,
      protocol_sha256: protocolDigestForPreset('short'),
      jobs: [plan.jobs[0]],
    },
    jobs: [{ status: 'completed', run_id: runId, reason: 'finish' }],
  }));

  // 1) Dashboard /api/batches carries contest_title, agent_name, protocol_sha256, and final_summary
  const batchesRes = await req('/api/batches');
  assert.equal(batchesRes.status, 200, batchesRes.text);
  batchesResponseSchema.parse(batchesRes.value);
  const completedJob = batchesRes.value.batches[0].jobs[0];
  assert.equal(completedJob.contest_title, '2026 Spring Demo (Short)');
  assert.equal(completedJob.agent_name, 'Codex Steady Runner');
  assert.equal(completedJob.protocol_sha256, protocolDigestForPreset('short'));
  assert.deepEqual(completedJob.final_summary, {
    solved_count: 3,
    total_problems: 3,
    raw_score: 600,
    raw_max_score: 600,
    scoring_mode: 'icpc',
    mode_primary: 3,
    elapsed_ms: 35_000,
    duration_ms: 35_000,
  });

  // Also verify readRunProgress & summarizeCompletedRun directly
  const progress = await readRunProgress(root, runId);
  assert.equal(progress.raw_score, 600);
  assert.equal(progress.raw_max_score, 600);
  assert.equal(progress.mode_primary, 3);
  assert.equal(progress.total_problems, 3);
  assert.deepEqual(summarizeCompletedRun(progress), completedJob.final_summary);

  // 2) Coverage /api/coverage aligns with Standings and carries agent_name, contest_title, protocol_sha256
  const covRes = await req('/api/coverage');
  assert.equal(covRes.status, 200, covRes.text);
  coverageResponseSchema.parse(covRes.value);
  const covCell = covRes.value.cells[0];
  assert.equal(covCell.agent_name, 'Codex Steady Runner');
  assert.equal(covCell.contest_title, '2026 Spring Demo (Short)');
  assert.equal(covCell.protocol_preset, 'short');
  assert.equal(covCell.protocol_sha256, protocolDigestForPreset('short'));
  assert.equal(covCell.solved_count, 3);
  assert.equal(covCell.total_problems, 3);
  assert.equal(covCell.raw_score, 600);
  assert.equal(covCell.raw_max_score, 600);
  assert.equal(covCell.scoring_mode, 'icpc');
  assert.equal(covCell.mode_primary, 3);

  // 3) Standings /api/results/ranked & scoreResult agree 100% with Coverage
  const rankedRes = await req('/api/results/ranked?scoring=icpc');
  assert.equal(rankedRes.status, 200, rankedRes.text);
  rankedResultsResponseSchema.parse(rankedRes.value);
  const standing = rankedRes.value.groups[0][0];
  assert.equal(standing.scoring.solved_count, 3);
  assert.equal(standing.scoring.total_problems, 3);
  assert.equal(standing.scoring.raw_score, 600);
  assert.equal(standing.scoring.raw_max_score, 600);
  assert.equal(standing.scoring.scoring_mode, 'icpc');
  assert.equal(standing.scoring.mode_primary, 3);
  const exported = await exportRun(root, runId);
  assert.equal(exported.total_problems, 3);
  assert.equal(scoreResult(exported, 'icpc').raw_score, 600);

  // 4) SQLite WorkspaceIndex coverage agrees with Studio /api/coverage & Standings
  const index = new WorkspaceIndex(root);
  t.after(() => index.close());
  await index.sync({ base, root, store });
  const sqlCell = index.queryCoverage({ agentIds: ['codex-steady'], contestIds: ['icpc-demo-short'] })[0];
  assert.ok(sqlCell);
  assert.equal(sqlCell.agent_name, 'Codex Steady Runner');
  assert.equal(sqlCell.contest_title, '2026 Spring Demo (Short)');
  assert.equal(sqlCell.protocol_preset, 'short');
  assert.equal(sqlCell.protocol_sha256, protocolDigestForPreset('short'));
  assert.equal(sqlCell.solved_count, 3);
  assert.equal(sqlCell.total_problems, 3);
  assert.equal(sqlCell.raw_score, 600);
  assert.equal(sqlCell.raw_max_score, 600);
  assert.equal(sqlCell.scoring_mode, 'icpc');
  assert.equal(sqlCell.mode_primary, 3);
});

test('Review regressions: P1-3 legacy flat handle auth, P1-4 >256KiB events & CF/IOI parity + pre-v4 SQLite upgrade, P2-2 non-CF env handle, P2-4 PUT path+id', async t => {
  const { base, root, store, ojAccounts, req } = await setupStudioFixture(t, 'cr-v4-regressions-');

  // --- P2-2: normalizeRemoteJudgeAuth rejects env mode without handle across ALL 4 remote platforms ---
  for (const kind of ['codeforces', 'qoj', 'vjudge', 'hydro']) {
    assert.throws(
      () => normalizeRemoteJudgeAuth({ kind, auth: { mode: 'env' } }),
      /with env auth requires handle/i,
      `${kind} env auth must require handle`,
    );
  }

  // --- P1-3 & P2-4: legacy flat handle round-trip preserves stored OJ pool lookup, and PUT accepts path + id ---
  await ojAccounts.create({
    id: 'cf-legacy-acc',
    label: 'CF Legacy Alice',
    platform: 'codeforces',
    handle: 'alice_cf',
    pool: 'main',
    transport: 'cookie',
    secret: 'JSESSIONID=alice123',
  });
  const pdfPath = join(base, 'paper.pdf');
  await synthesizeTextContestPdf([
    { id: 'A', title: 'Alpha', body: 'Solve A.' },
    { id: 'B', title: 'Beta', body: 'Solve B.' },
  ], pdfPath);
  await mkdir(join(base, 'contests'), { recursive: true });
  const legacyCfPath = join(base, 'contests', 'legacy-flat-cf.json');
  const legacyCfDoc = {
    schema_version: 2,
    contest_id: 'legacy-flat-cf',
    data_version: 1,
    title: 'Legacy Flat Handle CF',
    source: { name: 'Codeforces' },
    materials: { entrypoint: { kind: 'pdf', path: '../paper.pdf' } },
    problems: [{ id: 'A', max_points: 500 }, { id: 'B', max_points: 1000 }],
    judge: {
      kind: 'codeforces',
      contest_id: 2051,
      handle: 'alice_cf',
      languages: { cpp20: '89' },
      points_known: true,
    },
  };
  await writeFile(legacyCfPath, JSON.stringify(legacyCfDoc, null, 2));

  // GET /api/contests/item must NOT coerce legacy flat handle (explicit_env: false) into canonical auth: { mode: 'env' }
  const getLegacy = await req('/api/contests/item?path=contests/legacy-flat-cf.json');
  assert.equal(getLegacy.status, 200, getLegacy.text);
  assert.equal(getLegacy.value.auth, undefined);

  // P2-4: PUT /api/contests/item accepts combined { path, id, document } cleanly (matching /api/agents/item)
  const putCombined = await req('/api/contests/item', {
    method: 'PUT',
    body: {
      path: 'contests/legacy-flat-cf.json',
      id: 'legacy-flat-cf',
      document: {
        ...legacyCfDoc,
        title: 'Legacy Flat Handle CF (Edited)',
      },
    },
  });
  assert.equal(putCombined.status, 200, putCombined.text);
  const reloadedLegacy = await loadContest(legacyCfPath);
  assert.equal(reloadedLegacy.contest.title, 'Legacy Flat Handle CF (Edited)');
  assert.equal(reloadedLegacy.contest.judge.handle, 'alice_cf');
  assert.equal(reloadedLegacy.contest.judge.auth, undefined);
  // Stored OJ account for alice_cf MUST still match via resolveOjAccountPolicy!
  const policyAfterEdit = await resolveOjAccountPolicy(reloadedLegacy.contest.judge, ojAccounts);
  assert.equal(policyAfterEdit.mode, 'account_pool');
  assert.equal(policyAfterEdit.matchedAccounts[0].id, 'cf-legacy-acc');

  // --- P1-4 (a): WorkspaceIndex handles >256 KiB events.jsonl without truncating early ACs and aligns CF & IOI mode_primary ---
  await store.create({
    id: 'openai-p14',
    label: 'OpenAI P14',
    protocol: 'responses',
    base_url: 'https://api.openai.com/v1',
    secret: 'sk-p14-secret-key',
    supports_fast: true,
  });
  const agentRes = await req('/api/agents', {
    body: {
      document: {
        kind: 'contestreplay.dev/agent',
        schema_version: 1,
        id: 'codex-p14',
        name: 'Codex P14',
        model: 'gpt-5.3-codex',
        provider: 'openai-p14',
        harness: { kind: 'codex', version: '0.170.0', options: { reasoning_effort: 'high' } },
      },
    },
  });
  assert.equal(agentRes.status, 201, agentRes.text);
  const loadedAgent = await loadAgent(agentRes.value.path, store);

  // Create 3 contests: ICPC, CF, IOI
  const makeLocalContest = async (contestId, scoringMode, maxPoints) => {
    const res = await req('/api/contests', {
      body: {
        document: {
          schema_version: 2,
          contest_id: contestId,
          data_version: 1,
          title: `Contest ${contestId}`,
          source: { name: 'Local' },
          materials: { entrypoint: { kind: 'pdf', path: pdfPath } },
          rules: { time_limit_ms: 7_200_000, max_submissions: 100, protocol_preset: 'cf-2h', scoring_mode: scoringMode },
          judge: {
            kind: 'local',
            problems: [
              { id: 'A', max_points: maxPoints[0], accepted_answers: ['1'] },
              { id: 'B', max_points: maxPoints[1], accepted_answers: ['2'] },
            ],
          },
        },
      },
    });
    assert.equal(res.status, 201, res.text);
    return loadContest(res.value.path);
  };

  const icpcContest = await makeLocalContest('big-icpc', 'icpc', [200, 200]);
  const cfContest = await makeLocalContest('big-cf', 'cf', [500, 1000]);
  const ioiContest = await makeLocalContest('big-ioi', 'ioi', [100, 100]);

  const seedLargeRun = async (loadedContest, scoringMode, judgeEvents, terminalScore, terminalMax) => {
    const runId = randomUUID();
    const runDir = join(root, runId);
    await mkdir(runDir, { recursive: true });
    const protoSha = protocolDigestForPreset('cf-2h');
    await writeFile(join(runDir, 'run.json'), JSON.stringify({
      schema_version: 1,
      run_id: runId,
      created_at: '2026-06-02T10:00:00.000Z',
      contest_id: loadedContest.contest.contest_id,
      contest_title: loadedContest.contest.title,
      data_version: 1,
      contest_revision: loadedContest.contestRevision,
      input_sha256: { contest: loadedContest.contestDigest },
      problems: loadedContest.contest.problems.map(({ id, max_points }) => ({ id, max_points })),
      points_known: true,
      protocol_id: 'codex-pdf-pages-mcp',
      protocol_version: 2,
      protocol_preset: 'cf-2h',
      protocol_sha256: protoSha,
      scoring_mode: scoringMode,
      rules: loadedContest.contest.rules,
      agent_id: 'codex-p14',
      agent_name: 'Codex P14',
      agent_revision: agentRevision(loadedAgent, fakeImage),
      agent_digests: {
        source_sha256: loadedAgent.agentDigest,
        profile_sha256: loadedAgent.profileDigest,
        effective_sha256: loadedAgent.effectiveDigest,
      },
      harness: { kind: 'codex', version: '0.170.0' },
      model: { model: 'gpt-5.3-codex', speed_tier: 'standard', reasoning_effort: 'high' },
    }, null, 2));

    const events = [{ schema_version: 1, seq: 1, elapsed_ms: 0, type: 'run_started', started_at: '2026-06-02T10:00:00.000Z' }];
    for (const ev of judgeEvents) {
      events.push({ schema_version: 1, seq: events.length + 1, ...ev });
    }
    // Pad > 350 KiB AFTER the early submission events so a 256 KiB tail read would lose them!
    for (let i = 0; i < 1600; i++) {
      events.push({
        schema_version: 1,
        seq: events.length + 1,
        elapsed_ms: 2_000_000 + i,
        type: 'progress',
        detail: 'p'.repeat(220),
      });
    }
    events.push({
      schema_version: 1,
      seq: events.length + 1,
      elapsed_ms: 3_600_000,
      type: 'run_ended',
      status: 'completed',
      reason: 'finish',
      score: terminalScore,
      max_score: terminalMax,
    });
    await writeFile(join(runDir, 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
    const st = await stat(join(runDir, 'events.jsonl'));
    assert.ok(st.size > 300 * 1024, `expected >300KiB events.jsonl, got ${st.size}`);
    return runId;
  };

  // ICPC: early AC on A & B well before >350 KiB padding
  const icpcRunId = await seedLargeRun(icpcContest, 'icpc', [
    { elapsed_ms: 60_000, type: 'submission_received', submission_id: 's1', problem_id: 'A' },
    { elapsed_ms: 61_000, type: 'submission_judged', submission_id: 's1', problem_id: 'A', verdict: 'accepted', points_awarded: 200, max_points: 200 },
    { elapsed_ms: 120_000, type: 'submission_received', submission_id: 's2', problem_id: 'B' },
    { elapsed_ms: 121_000, type: 'submission_judged', submission_id: 's2', problem_id: 'B', verdict: 'accepted', points_awarded: 200, max_points: 200 },
  ], 400, 400);

  // CF: 1 WA + AC on A (500 pts) at 25 min -> 500 * (1 - 25/250) - 50 = 400 pts (NOT raw 500!)
  const cfRunId = await seedLargeRun(cfContest, 'cf', [
    { elapsed_ms: 600_000, type: 'submission_received', submission_id: 's1', problem_id: 'A' },
    { elapsed_ms: 601_000, type: 'submission_judged', submission_id: 's1', problem_id: 'A', verdict: 'wrong_answer', points_awarded: 0, max_points: 500 },
    { elapsed_ms: 1_500_000, type: 'submission_received', submission_id: 's2', problem_id: 'A' },
    { elapsed_ms: 1_501_000, type: 'submission_judged', submission_id: 's2', problem_id: 'A', verdict: 'accepted', points_awarded: 500, max_points: 500 },
  ], 500, 1500);

  // IOI: partial 60 on A, later regressed to 20 on A -> IOI best-subtask primary = 60 (NOT raw 20!)
  const ioiRunId = await seedLargeRun(ioiContest, 'ioi', [
    { elapsed_ms: 300_000, type: 'submission_received', submission_id: 's1', problem_id: 'A' },
    { elapsed_ms: 301_000, type: 'submission_judged', submission_id: 's1', problem_id: 'A', verdict: 'partial', score: 60, points_awarded: 60, max_points: 100 },
    { elapsed_ms: 600_000, type: 'submission_received', submission_id: 's2', problem_id: 'A' },
    { elapsed_ms: 601_000, type: 'submission_judged', submission_id: 's2', problem_id: 'A', verdict: 'partial', score: 20, points_awarded: 20, max_points: 100 },
  ], 20, 200);

  // --- P1-4 (b): Pre-v4 SQLite database (schema_version = 3 with legacy table definitions & rows) upgrades cleanly ---
  const dbPath = join(root, '.index.sqlite');
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('schema_version', '3');
    CREATE TABLE agents (path TEXT PRIMARY KEY, id TEXT NOT NULL, model TEXT NOT NULL, harness TEXT NOT NULL, valid INTEGER NOT NULL, issues_json TEXT NOT NULL, mtime_ms REAL NOT NULL, size INTEGER NOT NULL, indexed_at TEXT NOT NULL);
    CREATE TABLE contests (path TEXT PRIMARY KEY, id TEXT NOT NULL, title TEXT NOT NULL, data_version INTEGER NOT NULL, judge_kind TEXT NOT NULL, problem_count INTEGER NOT NULL, time_limit_ms INTEGER NOT NULL, valid INTEGER NOT NULL, issues_json TEXT NOT NULL, mtime_ms REAL NOT NULL, size INTEGER NOT NULL, indexed_at TEXT NOT NULL);
    CREATE TABLE runs (run_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, agent_revision TEXT NOT NULL, contest_id TEXT NOT NULL, data_version INTEGER NOT NULL, status TEXT NOT NULL, indexed_at TEXT NOT NULL);
    INSERT INTO runs (run_id, agent_id, agent_revision, contest_id, data_version, status, indexed_at) VALUES ('stale-v3-run', 'old-agent', 'rev', 'old-c', 1, 'completed', '2025-01-01T00:00:00.000Z');
  `);
  legacyDb.close();

  const upgradedIndex = new WorkspaceIndex(root);
  t.after(() => upgradedIndex.close());
  await upgradedIndex.sync({ base, root, store });

  const icpcCell = upgradedIndex.queryCoverage({ agentIds: ['codex-p14'], contestIds: ['big-icpc'] })[0];
  const cfCell = upgradedIndex.queryCoverage({ agentIds: ['codex-p14'], contestIds: ['big-cf'] })[0];
  const ioiCell = upgradedIndex.queryCoverage({ agentIds: ['codex-p14'], contestIds: ['big-ioi'] })[0];
  assert.ok(icpcCell && cfCell && ioiCell);

  // Verify 100% parity with readRunProgress and scoreResult
  const icpcProg = await readRunProgress(root, icpcRunId);
  assert.equal(icpcCell.solved_count, 2);
  assert.equal(icpcCell.mode_primary, icpcProg.mode_primary);
  assert.equal(icpcCell.best_score, 2);
  assert.equal(icpcCell.raw_score, 400);

  const cfProg = await readRunProgress(root, cfRunId);
  const cfScored = scoreResult(await exportRun(root, cfRunId), 'cf');
  assert.equal(cfCell.solved_count, 1);
  assert.equal(cfCell.mode_primary, cfProg.mode_primary);
  assert.ok(cfCell.mode_primary < cfCell.raw_score, 'CF mode_primary must reflect time-decay/WA deduction rather than raw score');
  assert.equal(cfCell.raw_score, 500);
  assert.equal(cfScored.raw_score, 500);

  const ioiProg = await readRunProgress(root, ioiRunId);
  const ioiScored = scoreResult(await exportRun(root, ioiRunId), 'ioi');
  assert.equal(ioiCell.mode_primary, ioiProg.mode_primary);
  assert.equal(ioiCell.mode_primary, ioiScored.mode_primary);
  assert.equal(ioiCell.mode_primary, 60);
  assert.equal(ioiCell.raw_score, 20);
});
