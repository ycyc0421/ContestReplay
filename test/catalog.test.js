import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startStudio } from '../dist/studio.js';
import { Connections } from '../dist/connections.js';
import { loadAgent, loadContest } from '../dist/config.js';
import { loadStudioContest } from '../dist/contest-author.js';
import { makePlan } from '../dist/plan.js';
import { catalogAgentSchema, catalogContestSchema } from '../dist/studio-contract.js';

test('Provider-owned Agents appear in catalog and sparse cells produce only selected jobs', async t => {
  const base = await mkdtemp(join(tmpdir(), 'cr-catalog-'));
  await mkdir(join(base, 'demo'), { recursive: true });
  for (const file of ['contest.json', 'problems.pdf', 'judge.json']) await cp(resolve('examples/demo', file), join(base, 'demo', file));
  const store = new Connections(join(base, '.connections'));
  const previous = process.env.CR_CREDENTIAL_STORAGE;
  process.env.CR_CREDENTIAL_STORAGE = 'file';
  const image = async () => 'sha256:' + 'a'.repeat(64);
  const app = await startStudio(join(base, 'runs'), 0, { base, store, getImage: image });
  t.after(async () => {
    if (previous === undefined) delete process.env.CR_CREDENTIAL_STORAGE; else process.env.CR_CREDENTIAL_STORAGE = previous;
    await app.close(); await rm(base, { recursive: true, force: true });
  });
  await store.create({ id: 'demo', label: 'Demo', protocol: 'responses', base_url: 'https://api.openai.com/v1', secret: 'fixture-only' });
  const post = async (path, payload) => {
    const response = await fetch(app.url + path, { method: 'POST', headers: { Origin: app.url, 'X-CR-Studio': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    return { status: response.status, value: await response.json() };
  };
  const document = (id, model) => ({ kind: 'contestreplay.dev/agent', schema_version: 1, id, vendor: 'openai', model, provider: 'demo',
    harness: { kind: 'codex', version: '0.170.0', options: {} } });
  const first = await post('/api/agents', { document: document('managed-agent', 'gpt-5.3-codex') });
  assert.equal(first.status, 201, JSON.stringify(first.value));
  assert.match(first.value.path, /agents\/managed-agent\.toml$/);
  assert.equal((await loadAgent(first.value.path, store)).connection, 'demo');
  const second = await post('/api/agents', { document: document('second-agent', 'gpt-5.3-codex-mini') });
  assert.equal(second.status, 201, JSON.stringify(second.value));
  const catalog = await (await fetch(app.url + '/api/catalog/agents')).json();
  assert.deepEqual(catalog.agents.map(item => item.id).sort(), ['managed-agent', 'second-agent']);
  assert.ok(catalog.agents.every(item => item.valid && item.provider_available && item.provider === 'demo'));
  const contests = await (await fetch(app.url + '/api/catalog/contests')).json();
  const contest = contests.contests.find(item => item.id === 'cr-demo-final');
  assert.ok(contest?.valid);
  const matrix = await post('/api/matrix', { agents: [first.value.path, second.value.path], contests: [contest.path] });
  assert.equal(matrix.status, 200, JSON.stringify(matrix.value));
  assert.equal(matrix.value.cells.length, 2);
  const plan = await makePlan({ schema_version: 2, cells: [{ agent: second.value.path, contest: contest.path }] }, base, image, store);
  assert.equal(plan.jobs.length, 1);
  assert.equal(plan.jobs[0].agent_id, 'second-agent');
  assert.equal(plan.jobs[0].contest_path, resolve(base, contest.path));
});

test('Legacy POST /api/config/{agent,contest,codeforces} enforces workspace confinement, extension/attachment guards, and path redaction (F-01)', async t => {
  const outer = await mkdtemp(join(tmpdir(), 'cr-f01-outer-'));
  const base = join(outer, 'workspace');
  const outsideDir = join(outer, 'outside');
  const customRoot = join(base, 'my-runs');
  await mkdir(join(base, 'agents'), { recursive: true });
  await mkdir(join(base, 'contests'), { recursive: true });
  await mkdir(join(base, 'demo'), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await mkdir(customRoot, { recursive: true });
  for (const file of ['contest.json', 'problems.pdf', 'judge.json']) {
    await cp(resolve('examples/demo', file), join(base, 'demo', file));
  }
  const secretFile = join(outsideDir, 'secret-cred.txt');
  await writeFile(secretFile, 'SUPER_SECRET_CREDENTIAL_VALUE\n');
  await symlink(outsideDir, join(base, 'sym-parent'));
  // Renamed answer file inside workspace to verify content-based answer guard
  await cp(join(base, 'demo', 'judge.json'), join(base, 'demo', 'answers-disguised.txt'));

  const store = new Connections(join(outer, '.connections'));
  const previous = process.env.CR_CREDENTIAL_STORAGE;
  process.env.CR_CREDENTIAL_STORAGE = 'file';
  const app = await startStudio(customRoot, 0, { base, store, getImage: async () => 'sha256:' + 'a'.repeat(64) });
  t.after(async () => {
    if (previous === undefined) delete process.env.CR_CREDENTIAL_STORAGE;
    else process.env.CR_CREDENTIAL_STORAGE = previous;
    await app.close();
    await rm(outer, { recursive: true, force: true });
  });

  const post = async (path, payload) => {
    const response = await fetch(app.url + path, {
      method: 'POST',
      headers: { Origin: app.url, 'X-CR-Studio': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const text = await response.text();
    return { status: response.status, text, value: JSON.parse(text) };
  };

  const validLegacyAgent = {
    id: 'legacy-ok',
    harness: 'builtin-responses',
    model: 'gpt-4.1-2025-04-14',
    api: 'responses',
    base_url: 'https://api.openai.com/v1',
    api_key_env: 'OPENAI_API_KEY',
  };

  const validLegacyContest = (overrides = {}) => ({
    schema_version: 2,
    contest_id: 'legacy-contest-ok',
    data_version: 1,
    title: 'Legacy Contest OK',
    source: { name: 'Fixture' },
    materials: {
      entrypoint: { kind: 'pdf', path: '../demo/problems.pdf' },
      attachments: [],
    },
    judge: { kind: 'local', answers: { path: '../demo/judge.json' } },
    ...overrides,
  });

  const cfConfig = {
    contest: 1900,
    id: 'cf-blocked',
    pdf: '../demo/problems.pdf',
    handle: 'bot',
    languages: { cpp20: 89 },
  };

  // 1. Traversal, outside absolute paths, symlink parent, inside custom root, wrong extensions, reserved names
  const blockedTargets = [
    ['/api/config/agent', '../outside/pwn.toml', validLegacyAgent],
    ['/api/config/agent', join(outsideDir, 'abs.toml'), validLegacyAgent],
    ['/api/config/agent', 'sym-parent/sym.toml', validLegacyAgent],
    ['/api/config/agent', 'my-runs/in-root.toml', validLegacyAgent],
    ['/api/config/agent', 'agents/wrong-ext.json', validLegacyAgent],
    ['/api/config/contest', '../outside/pwn.json', validLegacyContest()],
    ['/api/config/contest', join(outsideDir, 'abs.json'), validLegacyContest()],
    ['/api/config/contest', 'sym-parent/sym.json', validLegacyContest()],
    ['/api/config/contest', 'my-runs/in-root.json', validLegacyContest()],
    ['/api/config/contest', 'contests/wrong-ext.toml', validLegacyContest()],
    ['/api/config/contest', 'contests/judge.json', validLegacyContest()],
    ['/api/config/codeforces', '../outside/cf.json', cfConfig],
    ['/api/config/codeforces', join(outsideDir, 'cf-abs.json'), cfConfig],
    ['/api/config/codeforces', 'sym-parent/cf-sym.json', cfConfig],
    ['/api/config/codeforces', 'my-runs/cf-root.json', cfConfig],
    ['/api/config/codeforces', 'contests/cf-bad.txt', cfConfig],
  ];

  for (const [endpoint, file, config] of blockedTargets) {
    const res = await post(endpoint, { file, config });
    assert.ok(res.status >= 400 && res.status < 500, `expected 4xx for ${endpoint} ${file}, got ${res.status}: ${res.text}`);
    assert.ok(!res.text.includes(outer), `error response leaked host path for ${endpoint} ${file}: ${res.text}`);
  }

  for (const neverCreated of [
    join(outsideDir, 'pwn.toml'),
    join(outsideDir, 'abs.toml'),
    join(outsideDir, 'sym.toml'),
    join(outsideDir, 'pwn.json'),
    join(outsideDir, 'abs.json'),
    join(outsideDir, 'sym.json'),
    join(customRoot, 'in-root.toml'),
    join(customRoot, 'in-root.json'),
  ]) {
    await assert.rejects(access(neverCreated), { code: 'ENOENT' });
  }

  // 2. Outside-workspace attachment & judge.json attachment blocked (both filename and disguised content)
  const outsideAtt = await post('/api/config/contest', {
    file: 'contests/leak-att.json',
    config: validLegacyContest({
      materials: {
        entrypoint: { kind: 'pdf', path: '../demo/problems.pdf' },
        attachments: [{ name: 'secret.txt', path: secretFile }],
      },
    }),
  });
  assert.equal(outsideAtt.status, 400, outsideAtt.text);
  assert.ok(!outsideAtt.text.includes(outer), `attachment error leaked host path: ${outsideAtt.text}`);

  const judgeAttByName = await post('/api/config/contest', {
    file: 'contests/judge-att-name.json',
    config: validLegacyContest({
      materials: {
        entrypoint: { kind: 'pdf', path: '../demo/problems.pdf' },
        attachments: [{ name: 'answers.json', path: '../demo/judge.json' }],
      },
    }),
  });
  assert.equal(judgeAttByName.status, 400, judgeAttByName.text);

  const judgeAttByContent = await post('/api/config/contest', {
    file: 'contests/judge-att-content.json',
    config: validLegacyContest({
      materials: {
        entrypoint: { kind: 'pdf', path: '../demo/problems.pdf' },
        attachments: [{ name: 'notes.txt', path: '../demo/answers-disguised.txt' }],
      },
    }),
  });
  assert.equal(judgeAttByContent.status, 400, judgeAttByContent.text);

  // 3. Valid in-workspace agent & contest succeed with 201 and return safe workspace-relative paths
  const okAgent = await post('/api/config/agent', {
    file: 'agents/legacy-ok.toml',
    config: validLegacyAgent,
  });
  assert.equal(okAgent.status, 201, okAgent.text);
  assert.equal(okAgent.value.path, 'agents/legacy-ok.toml');

  const okContest = await post('/api/config/contest', {
    file: 'contests/legacy-ok.json',
    config: validLegacyContest(),
  });
  assert.equal(okContest.status, 201, okContest.text);
  assert.equal(okContest.value.path, 'contests/legacy-ok.json');
  const savedManifest = JSON.parse(await readFile(join(base, 'contests/legacy-ok.json'), 'utf8'));
  assert.equal(savedManifest.contest_id, 'legacy-contest-ok');
});

test('Catalog excludes custom workspace root and non-manifests, confines /api/matrix, caches/invalidates by stat, and exposes revision/attachment metadata (F-02)', async t => {
  const outer = await mkdtemp(join(tmpdir(), 'cr-f02-outer-'));
  const base = join(outer, 'workspace');
  const outsideDir = join(outer, 'outside');
  const customRoot = join(base, 'my-runs');
  await mkdir(join(base, 'demo'), { recursive: true });
  await mkdir(join(base, 'notes'), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await mkdir(join(customRoot, randomUUID()), { recursive: true });

  for (const file of ['problems.pdf', 'judge.json']) {
    await cp(resolve('examples/demo', file), join(base, 'demo', file));
  }
  await writeFile(join(base, 'demo', 'helper.txt'), 'initial-attachment-v1\n');
  const demoContestPath = join(base, 'demo', 'contest.json');
  const demoDoc = {
    schema_version: 2,
    contest_id: 'cr-demo-final',
    data_version: 1,
    title: 'Demo Final',
    source: { name: 'Fixture' },
    materials: {
      entrypoint: { kind: 'pdf', path: 'problems.pdf' },
      attachments: [{ name: 'helper.txt', path: 'helper.txt' }],
    },
    judge: { kind: 'local', answers: { path: 'judge.json' } },
  };
  await writeFile(demoContestPath, JSON.stringify(demoDoc, null, 2));

  // Populate custom --workspace root with run.json & judge.json that must NEVER appear in catalog
  const runDir = join(customRoot, randomUUID());
  await mkdir(runDir, { recursive: true });
  await writeFile(
    join(runDir, 'run.json'),
    JSON.stringify({
      schema_version: 1,
      run_id: randomUUID(),
      contest_id: 'run-should-not-appear',
      agent_id: 'agent-should-not-appear',
      harness: 'codex',
      model: 'gpt-5.3-codex',
    }),
  );
  // Also place a stray run-shaped file & answer-shaped file directly under workspace
  await writeFile(
    join(base, 'notes', 'stray-run.json'),
    JSON.stringify({ run_id: randomUUID(), contest_id: 'stray-run', agent_id: 'stray-agent' }),
  );
  await writeFile(
    join(base, 'notes', 'stray-answers.json'),
    JSON.stringify({ schema_version: 1, contest_id: 'stray-ans', problems: [{ id: '1', max_points: 10, accepted_answers: ['42'] }] }),
  );

  // Outside files & symlink inside workspace for /api/matrix confinement checks
  const outsideContestPath = join(outsideDir, 'outside-contest.json');
  await writeFile(outsideContestPath, JSON.stringify(demoDoc));
  await symlink(outsideContestPath, join(base, 'demo', 'link-contest.json'));

  const store = new Connections(join(outer, '.connections'));
  const previous = process.env.CR_CREDENTIAL_STORAGE;
  process.env.CR_CREDENTIAL_STORAGE = 'file';
  const app = await startStudio(customRoot, 0, { base, store, getImage: async () => 'sha256:' + 'a'.repeat(64) });
  t.after(async () => {
    if (previous === undefined) delete process.env.CR_CREDENTIAL_STORAGE;
    else process.env.CR_CREDENTIAL_STORAGE = previous;
    await app.close();
    await rm(outer, { recursive: true, force: true });
  });

  await store.create({ id: 'p1', label: 'P1', protocol: 'responses', base_url: 'https://api.openai.com/v1', secret: 'fixture-secret' });
  const post = async (path, payload) => {
    const response = await fetch(app.url + path, {
      method: 'POST',
      headers: { Origin: app.url, 'X-CR-Studio': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const text = await response.text();
    return { status: response.status, text, value: JSON.parse(text) };
  };

  const agentRes = await post('/api/agents', {
    document: {
      kind: 'contestreplay.dev/agent',
      schema_version: 1,
      id: 'f02-agent',
      vendor: 'openai',
      model: 'gpt-5.3-codex',
      provider: 'p1',
      harness: { kind: 'codex', version: '0.170.0', options: { reasoning_effort: 'medium' } },
    },
  });
  assert.equal(agentRes.status, 201, agentRes.text);

  // 1. Catalog excludes custom root run.json and stray non-manifests, and populates new metadata fields
  const agentsRes = await (await fetch(app.url + '/api/catalog/agents')).json();
  assert.equal(agentsRes.agents.length, 1);
  const catAgent = catalogAgentSchema.parse(agentsRes.agents[0]);
  assert.equal(catAgent.id, 'f02-agent');
  assert.match(catAgent.profile_sha256 ?? '', /^[a-f0-9]{64}$/);
  assert.match(catAgent.effective_sha256 ?? '', /^[a-f0-9]{64}$/);

  const contestsRes1 = await (await fetch(app.url + '/api/catalog/contests')).json();
  assert.equal(contestsRes1.contests.length, 1, `unexpected contests: ${JSON.stringify(contestsRes1.contests)}`);
  const catContest1 = catalogContestSchema.parse(contestsRes1.contests[0]);
  assert.equal(catContest1.id, 'cr-demo-final');
  assert.equal(catContest1.attachment_count, 1);
  assert.match(catContest1.contest_revision ?? '', /^[a-f0-9]{64}$/);

  // 2. Repeated fetch reuses cache and returns identical metadata
  const contestsRes2 = await (await fetch(app.url + '/api/catalog/contests')).json();
  assert.deepEqual(contestsRes2.contests[0], catContest1);

  // 3. Modifying referenced attachment immediately invalidates contest cache and updates contest_revision
  await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
  await writeFile(join(base, 'demo', 'helper.txt'), 'updated-attachment-v2-different-content\n');
  const contestsRes3 = await (await fetch(app.url + '/api/catalog/contests')).json();
  const catContest3 = catalogContestSchema.parse(contestsRes3.contests[0]);
  assert.notEqual(catContest3.contest_revision, catContest1.contest_revision);
  assert.equal(catContest3.attachment_count, 1);

  // 4. Modifying agent manifest immediately invalidates agent cache and updates effective_sha256
  await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
  const agentFilePath = join(base, 'agents', 'f02-agent.toml');
  const agentTomlText = await readFile(agentFilePath, 'utf8');
  await writeFile(agentFilePath, agentTomlText.replace('medium', 'high'));
  const agentsRes2 = await (await fetch(app.url + '/api/catalog/agents')).json();
  const catAgent2 = catalogAgentSchema.parse(agentsRes2.agents[0]);
  assert.notEqual(catAgent2.effective_sha256, catAgent.effective_sha256);

  // 5. POST /api/matrix blocks traversal, outside paths, symlinks, and custom root without leaking host paths
  for (const payload of [
    { agents: ['../outside/a.toml'], contests: ['demo/contest.json'] },
    { agents: [agentRes.value.path], contests: ['../outside/outside-contest.json'] },
    { agents: [agentRes.value.path], contests: [outsideContestPath] },
    { agents: [agentRes.value.path], contests: ['demo/link-contest.json'] },
    { agents: [agentRes.value.path], contests: [`my-runs/${runDir.split('/').at(-1)}/run.json`] },
  ]) {
    const res = await post('/api/matrix', payload);
    assert.ok(res.status >= 400 && res.status < 500, `expected 4xx for matrix ${JSON.stringify(payload)}, got ${res.status}: ${res.text}`);
    assert.ok(!res.text.includes(outer), `matrix error leaked host path: ${res.text}`);
  }

  // Valid matrix still succeeds
  const validMatrix = await post('/api/matrix', {
    agents: ['agents/f02-agent.toml'],
    contests: ['demo/contest.json'],
  });
  assert.equal(validMatrix.status, 200, validMatrix.text);
  assert.deepEqual(validMatrix.value.cells, [
    { agent: 'agents/f02-agent.toml', contest: 'demo/contest.json', compatible: true },
  ]);
});

test('R2-03: loadStudioContest rejects missing subdir artifacts without root fallback and POST /api/config/{contest,codeforces} writes portable relative paths', async t => {
  const outer = await mkdtemp(join(tmpdir(), 'cr-r203-'));
  const base = join(outer, 'workspace');
  const root = join(base, 'runs');
  await mkdir(join(base, 'contests', 'sub'), { recursive: true });
  await mkdir(join(base, 'contests', 'sub-local'), { recursive: true });
  await mkdir(join(base, 'contests', 'sub-abs'), { recursive: true });
  await mkdir(join(base, 'contests', 'cf-managed'), { recursive: true });
  await mkdir(join(base, 'contests', 'cf-root'), { recursive: true });
  await mkdir(join(base, 'shared'), { recursive: true });

  const pdfBytes = await readFile(resolve('examples/demo/problems.pdf'));
  const judgeBytes = await readFile(resolve('examples/demo/judge.json'));
  const judgeProblems = JSON.parse(judgeBytes.toString('utf8')).problems.map(({ id, max_points }) => ({ id, max_points }));

  // Place root-level problems.pdf & judge.json that must NOT be silently matched by contests/sub/contest.json
  await writeFile(join(base, 'problems.pdf'), pdfBytes);
  await writeFile(join(base, 'judge.json'), judgeBytes);
  await writeFile(join(base, 'shared', 'problems.pdf'), pdfBytes);
  await writeFile(join(base, 'shared', 'judge.json'), judgeBytes);
  await writeFile(join(base, 'shared', 'notes.txt'), 'attachment-body\n');

  // Saved manifest in contests/sub/ references "problems.pdf" and "judge.json" which do NOT exist in contests/sub/
  const brokenSubManifest = {
    schema_version: 2,
    contest_id: 'broken-sub-contest',
    data_version: 1,
    title: 'Broken Sub Contest',
    source: { name: 'Synthetic' },
    materials: { entrypoint: { kind: 'pdf', path: 'problems.pdf' }, attachments: [] },
    problems: judgeProblems,
    judge: { kind: 'local', answers: { path: 'judge.json' } },
  };
  await writeFile(join(base, 'contests', 'sub', 'contest.json'), JSON.stringify(brokenSubManifest, null, 2));

  // 1a. Missing entrypoint in contests/sub/ must fail with 404 even though <base>/problems.pdf exists
  await assert.rejects(
    loadStudioContest(root, base, 'contests/sub/contest.json'),
    err => err && err.status === 404,
  );
  await assert.rejects(loadContest(join(base, 'contests', 'sub', 'contest.json')), /ENOENT/);

  // 1b. Entrypoint present in contests/sub/, but judge.json still missing in contests/sub/ -> must still fail with 404
  await writeFile(join(base, 'contests', 'sub', 'problems.pdf'), pdfBytes);
  await assert.rejects(
    loadStudioContest(root, base, 'contests/sub/contest.json'),
    err => err && err.status === 404,
  );

  // Start Studio and verify catalog marks contests/sub/contest.json invalid (consistent with CLI loadContest)
  const store = new Connections(join(outer, '.connections'));
  const app = await startStudio(root, 0, { base, store, getImage: async () => 'sha256:' + 'a'.repeat(64) });
  const originalFetch = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = originalFetch;
    await app.close();
    await rm(outer, { recursive: true, force: true });
  });

  const catBefore = await (await originalFetch(app.url + '/api/catalog/contests')).json();
  const brokenEntry = catBefore.contests.find(c => c.path === 'contests/sub/contest.json');
  assert.ok(brokenEntry, 'broken subdir contest should appear in catalog');
  assert.equal(brokenEntry.valid, false, 'broken subdir contest must not silently bind workspace-root judge.json');

  const post = async (path, payload) => {
    const response = await originalFetch(app.url + path, {
      method: 'POST',
      headers: { Origin: app.url, 'X-CR-Studio': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const text = await response.text();
    return { status: response.status, text, value: JSON.parse(text) };
  };

  // 2. POST /api/config/contest with workspace-root-relative paths & attachments writes dirname(target)-relative paths
  const localSave = await post('/api/config/contest', {
    file: 'contests/sub-local/contest.json',
    config: {
      schema_version: 2,
      contest_id: 'sub-local-rel',
      data_version: 1,
      title: 'Sub Local Relativized',
      source: { name: 'Synthetic' },
      materials: {
        entrypoint: { kind: 'pdf', path: 'shared/problems.pdf' },
        attachments: [{ path: 'shared/notes.txt', name: 'notes.txt' }],
      },
      problems: judgeProblems,
      judge: { kind: 'local', answers: { path: 'shared/judge.json' } },
    },
  });
  assert.equal(localSave.status, 201, localSave.text);
  const localOnDisk = JSON.parse(await readFile(join(base, 'contests', 'sub-local', 'contest.json'), 'utf8'));
  assert.equal(localOnDisk.materials.entrypoint.path, '../../shared/problems.pdf');
  assert.equal(localOnDisk.materials.attachments[0].path, '../../shared/notes.txt');
  assert.equal(localOnDisk.judge.answers.path, '../../shared/judge.json');
  assert.ok(!JSON.stringify(localOnDisk).includes(base), 'saved manifest must not persist host absolute paths');
  const cliLoadedLocal = await loadContest(join(base, 'contests', 'sub-local', 'contest.json'));
  assert.equal(cliLoadedLocal.contest.contest_id, 'sub-local-rel');
  const studioLoadedLocal = await loadStudioContest(root, base, 'contests/sub-local/contest.json');
  assert.equal(studioLoadedLocal.contest.contest_id, 'sub-local-rel');

  // 2b. POST /api/config/contest with an in-workspace absolute path also relativizes cleanly
  const absSave = await post('/api/config/contest', {
    file: 'contests/sub-abs/contest.json',
    config: {
      schema_version: 2,
      contest_id: 'sub-abs-rel',
      data_version: 1,
      title: 'Sub Abs Relativized',
      source: { name: 'Synthetic' },
      materials: {
        entrypoint: { kind: 'pdf', path: join(base, 'shared', 'problems.pdf') },
        attachments: [],
      },
      problems: judgeProblems,
      judge: { kind: 'local', answers: { path: join(base, 'shared', 'judge.json') } },
    },
  });
  assert.equal(absSave.status, 201, absSave.text);
  const absOnDisk = JSON.parse(await readFile(join(base, 'contests', 'sub-abs', 'contest.json'), 'utf8'));
  assert.equal(absOnDisk.materials.entrypoint.path, '../../shared/problems.pdf');
  assert.equal(absOnDisk.judge.answers.path, '../../shared/judge.json');
  assert.ok(!JSON.stringify(absOnDisk).includes(base), 'absolute in-workspace path must be relativized');
  assert.equal((await loadContest(join(base, 'contests', 'sub-abs', 'contest.json'))).contest.contest_id, 'sub-abs-rel');

  // 3. POST /api/config/codeforces with managed/... and workspace-root-relative paths writes portable relative paths
  const uploadForm = new FormData();
  uploadForm.append('file', new Blob([pdfBytes]), 'cf.pdf');
  uploadForm.append('contest_id', 'cf-managed-rel');
  uploadForm.append('kind', 'entrypoint');
  const uploaded = await originalFetch(app.url + '/api/contests/materials', {
    method: 'POST',
    headers: { Origin: app.url, 'X-CR-Studio': '1' },
    body: uploadForm,
  });
  assert.equal(uploaded.status, 201);
  const uploadedPayload = await uploaded.json();
  assert.match(uploadedPayload.path, /^managed\/cf-managed-rel\/entrypoint\//);

  // Mock Codeforces contest.standings API deterministically
  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (urlStr.startsWith('https://codeforces.com/api/contest.standings')) {
      return new Response(
        JSON.stringify({
          status: 'OK',
          result: {
            contest: { name: 'Codeforces Round 999', phase: 'FINISHED' },
            problems: [{ index: 'A', points: 500 }, { index: 'B', points: 1000 }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return originalFetch(input, init);
  };

  const cfManagedSave = await post('/api/config/codeforces', {
    file: 'contests/cf-managed/contest.json',
    config: {
      contest: 999,
      id: 'cf-managed-rel',
      pdf: uploadedPayload.path,
      handle: 'tourist',
      languages: { cpp17: 54 },
    },
  });
  assert.equal(cfManagedSave.status, 201, cfManagedSave.text);
  const cfManagedDisk = JSON.parse(await readFile(join(base, 'contests', 'cf-managed', 'contest.json'), 'utf8'));
  assert.ok(!cfManagedDisk.materials.entrypoint.path.startsWith('managed/'), 'managed/ path must be rewritten relative to manifest dir');
  assert.match(cfManagedDisk.materials.entrypoint.path, /^\.\.\/\.\.\/runs\/\.materials\/cf-managed-rel\/entrypoint\//);
  assert.equal((await loadContest(join(base, 'contests', 'cf-managed', 'contest.json'))).contest.contest_id, 'cf-managed-rel');
  assert.equal((await loadStudioContest(root, base, 'contests/cf-managed/contest.json')).contest.contest_id, 'cf-managed-rel');

  const cfRootSave = await post('/api/config/codeforces', {
    file: 'contests/cf-root/contest.json',
    config: {
      contest: 999,
      id: 'cf-root-rel',
      pdf: 'shared/problems.pdf',
      handle: 'tourist',
      languages: { cpp17: 54 },
    },
  });
  assert.equal(cfRootSave.status, 201, cfRootSave.text);
  const cfRootDisk = JSON.parse(await readFile(join(base, 'contests', 'cf-root', 'contest.json'), 'utf8'));
  assert.equal(cfRootDisk.materials.entrypoint.path, '../../shared/problems.pdf');
  assert.equal((await loadContest(join(base, 'contests', 'cf-root', 'contest.json'))).contest.contest_id, 'cf-root-rel');
  assert.equal((await loadStudioContest(root, base, 'contests/cf-root/contest.json')).contest.contest_id, 'cf-root-rel');
});
