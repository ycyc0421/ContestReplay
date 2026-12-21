import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { makePlan } from '../dist/plan.js';
import { PushTargets } from '../dist/push.js';
import { enqueue } from '../dist/queue.js';

const execFileAsync = promisify(execFile);

const cli = (...args) => {
  const env = { ...process.env };
  delete env.OPENAI_API_KEY;
  return spawnSync(process.execPath, ['dist/cli.js', ...args], { encoding: 'utf8', env });
};

test('cr help prints the usable command', () => {
  const result = cli('bench', 'run', '--help');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /cr bench run/);
});

test('a missing credential fails preflight without starting a run', () => {
  const result = cli('bench', 'run', 'examples/demo/contest.json', '--agent', 'examples/demo/agent.json');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /OPENAI_API_KEY/);
  assert.equal(result.stdout, '');
});

test('CLI cr bench run, cr batch run, and cr batch resume wire PushDispatcher and deliver webhooks (F-13)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-cli-push-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binDir = join(dir, 'bin');
  const pushDir = join(dir, 'push-targets');
  await mkdir(binDir, { recursive: true });

  // Fake docker: passes image inspect, fails create cleanly so job finishes as void (sandbox_start_failed)
  const fakeImage = `sha256:${'b'.repeat(64)}`;
  const fakeDocker = join(binDir, 'docker');
  await writeFile(
    fakeDocker,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'image' && args[1] === 'inspect') {
  process.stdout.write(${JSON.stringify(fakeImage)} + '\\n');
  process.exit(0);
}
if (args[0] === 'rm') {
  process.exit(0);
}
process.stderr.write('simulated docker start error\\n');
process.exit(1);
`,
    { mode: 0o755 },
  );
  await chmod(fakeDocker, 0o755);

  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      received.push({
        event: req.headers['x-cr-event'],
        json: body ? JSON.parse(body) : undefined,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));

  const port = server.address().port;
  const targets = new PushTargets(pushDir);
  await targets.create({
    id: 'cli-hook',
    label: 'CLI Hook',
    url: `http://127.0.0.1:${port}/webhook`,
    events: ['run.completed', 'batch.completed'],
    auth_mode: 'none',
    timeout_ms: 2000,
    max_retries: 0,
  });

  const env = {
    ...process.env,
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    OPENAI_API_KEY: 'sk-test-cli-push-dummy',
    CR_PUSH_TARGETS_DIR: pushDir,
    CR_CREDENTIAL_STORAGE: 'file',
  };

  const runCliAsync = async (...args) => {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, ['dist/cli.js', ...args], { env, timeout: 15_000 });
      return { code: 0, stdout, stderr };
    } catch (err) {
      return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
    }
  };

  // 1. cr bench run
  const benchOut = join(dir, 'runs-bench');
  const benchRes = await runCliAsync('bench', 'run', 'examples/demo/contest.json', '--agent', 'examples/demo/agent.json', '--out', benchOut, '--json');
  assert.equal(benchRes.code, 2);
  assert.deepEqual(
    received.map(r => r.event).sort(),
    ['batch.completed', 'run.completed'],
    'cr bench run must deliver run.completed and batch.completed',
  );
  received.length = 0;

  // 2. cr batch run
  const plan = await makePlan(
    { schema_version: 1, agents: ['examples/demo/agent.json'], contests: ['examples/demo/contest.json'] },
    process.cwd(),
    async () => fakeImage,
  );
  const planPath = join(dir, 'plan.json');
  await writeFile(planPath, JSON.stringify(plan, null, 2));
  const batchRunOut = join(dir, 'runs-batch-run');
  const batchRunRes = await runCliAsync('batch', 'run', planPath, '--workspace', batchRunOut, '--json');
  assert.equal(batchRunRes.code, 2);
  assert.deepEqual(
    received.map(r => r.event).sort(),
    ['batch.completed', 'run.completed'],
    'cr batch run must deliver run.completed and batch.completed',
  );
  received.length = 0;

  // 3. cr batch resume
  const resumeOut = join(dir, 'runs-batch-resume');
  const queuedBatch = await enqueue(resumeOut, plan);
  const resumeRes = await runCliAsync('batch', 'resume', queuedBatch.id, '--workspace', resumeOut, '--json');
  assert.equal(resumeRes.code, 2);
  assert.deepEqual(
    received.map(r => r.event).sort(),
    ['batch.completed', 'run.completed'],
    'cr batch resume must deliver run.completed and batch.completed',
  );
});
