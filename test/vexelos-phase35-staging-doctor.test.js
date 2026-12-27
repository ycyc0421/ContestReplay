import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { vexelDoctor, resolveStagingRoot, resolveUdsTempRoot, redact } from '../dist/vexel-doctor.js';

test('resolveStagingRoot trims env/config and rejects unsafe paths', async () => {
  const previous = process.env.CR_VEXELOS_STAGING_DIR;
  process.env.CR_VEXELOS_STAGING_DIR = '   ';
  assert.equal(resolveStagingRoot(), tmpdir());
  assert.equal(resolveStagingRoot('  /tmp  '), '/tmp');
  assert.throws(() => resolveStagingRoot('relative'), /absolute/);
  assert.throws(() => resolveStagingRoot('/tmp/\0bad'), /NUL/);
  if (previous === undefined) delete process.env.CR_VEXELOS_STAGING_DIR;
  else process.env.CR_VEXELOS_STAGING_DIR = previous;
});

test('doctor validates UDS, regular files, hashes, and share redaction', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-phase35-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const image = join(dir, 'private-rootfs.img');
  await writeFile(image, 'phase35');
  const report = await vexelDoctor({
    stagingDir: dir,
    socketPath: join(dir, 'sock'),
    rootfsPath: image,
    share: true,
  });
  const file = report.checks.find((item) => item.name === 'rootfs');
  assert.equal(file?.ok, true);
  assert.equal(file?.value.sha256, createHash('sha256').update('phase35').digest('hex'));
  assert.ok(!JSON.stringify(report).includes('/home/' + process.env.USER));
  const long = await vexelDoctor({ stagingDir: dir, socketPath: '/' + 'x'.repeat(120) });
  assert.equal(long.checks.find((item) => item.name === 'uds_path')?.ok, false);
});

test('doctor returns structured failures for directories and FIFOs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cr-phase35-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const child = spawn('mkfifo', [join(dir, 'pipe')]);
  await new Promise((resolve) => child.once('close', resolve));
  const report = await vexelDoctor({ stagingDir: dir, isoPath: dir, rootfsPath: join(dir, 'pipe') });
  assert.equal(report.checks.find((item) => item.name === 'iso')?.ok, false);
  assert.equal(report.checks.find((item) => item.name === 'rootfs')?.ok, false);
});

test('doctor CLI supports json/share and exits nonzero on invalid UDS', async () => {
  const result = await new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['dist/cli.js', 'vexel', 'doctor', '--json', '--share', '--socket-path', '/' + 'x'.repeat(120)],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.once('close', (code) => resolve({ code, out }));
  });
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.out).ok, false);
});

test('share redaction respects path punctuation and rootfs boundaries', () => {
  const value = "/home/albert/work '/Users/albert/x' /rootfs/image /root/log /run/user/123/a albert token";
  const redacted = redact(value, true);
  assert.match(redacted, /\/rootfs\/image/);
  assert.match(redacted, /<private>\/log/);
});

test('UDS default root uses byte length and remains shared by doctor', async () => {
  const previous = process.env.TMPDIR;
  try {
    process.env.TMPDIR = '/' + '界'.repeat(30);
    assert.equal(resolveUdsTempRoot(), '/tmp');
    const report = await vexelDoctor({ stagingDir: '/tmp' });
    assert.equal(report.checks.find((item) => item.name === 'tmp_space').detail, '/tmp is writable');
    assert.equal(report.checks.find((item) => item.name === 'uds_path')?.value.path.startsWith('/tmp/'), true);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
});

test('UDS defaults reject relative and NUL temporary roots before joining paths', t => {
  const mock = t.mock.method(os, 'tmpdir', () => 'relative');
  try {
    syncBuiltinESMExports();
    assert.equal(resolveUdsTempRoot(), '/tmp');
    mock.mock.mockImplementation(() => '/tmp/a\0b');
    assert.equal(resolveUdsTempRoot(), '/tmp');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('share treats HOME literally and preserves quoted path separators', () => {
  const previous = process.env.HOME;
  try {
    process.env.HOME = '/custom/a+b.[x](';
    assert.equal(redact('/custom/a+b.[x](/log', true), '<private>/log');
    assert.equal(
      redact(`"/home/amy", '/Users/bob'; [/var/home/cam] /run/user/42.`, true),
      `"<private>", '<private>'; [<private>] <private>.`,
    );
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
});

function sharedDoctor(username, ...args) {
  const script = `
    import os from 'node:os';
    import fs from 'node:fs/promises';
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const username = process.argv[1];
    os.userInfo = () => ({ username });
    const stat = fs.stat;
    fs.stat = path => path === '/dev/kvm' ? { isCharacterDevice: () => false } : stat(path);
    cp.execFile = (name, args, options, callback) => callback(null, { stdout: username + ' version' });
    syncBuiltinESMExports();
    await import('./dist/cli.js');
  `;
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', script, username, 'vexel', 'doctor', '--json', '--share', ...args],
    { encoding: 'utf8' },
  );
  assert.ok(result.stdout, result.stderr);
  return { status: result.status, body: JSON.parse(result.stdout) };
}

test('shared doctor preserves keys and check names while masking version data', () => {
  for (const username of ['ok', 'false', 'docker', 'a+b[']) {
    const { body } = sharedDoctor(username, '--socket-path', '/home/amy');
    assert.equal(body.ok, false);
    const docker = body.checks.find((check) => check.name === 'docker');
    assert.equal(docker.value, '<private> version');
    assert.equal(docker.detail, docker.value);
    assert.equal(body.checks.find((check) => check.name === 'uds_path').value.path, '<private>');
  }
});

test('shared doctor masks remedy strings without changing nested keys or numeric values', () => {
  const { body } = sharedDoctor('shorter', '--socket-path', '/home/amy/' + 'x'.repeat(120));
  const uds = body.checks.find(check => check.name === 'uds_path');
  assert.equal(uds.ok, false);
  assert.equal(uds.remedy, 'Use a <private> absolute socket path.');
  assert.equal(uds.value.bytes, 130);
  assert.equal(uds.value.path, '<private>/' + 'x'.repeat(120));
});

test('shared JSON errors redact messages and classify relative paths', () => {
  for (const option of ['--staging-dir', '--socket-path', '--iso', '--rootfs']) {
    const { status, body } = sharedDoctor('absolute', option, 'relative');
    assert.equal(status, 3);
    assert.equal(body.code, 'validation_error');
    assert.match(body.error, /<private>/);
    assert.doesNotMatch(body.error, /absolute/);
  }
});
