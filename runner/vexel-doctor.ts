import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, open, stat, statfs, mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir, homedir, userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';

const exec = promisify(execFile);
const UDS_MAX = 107;

export interface VexelDoctorOptions {
  stagingDir?: string;
  socketPath?: string;
  isoPath?: string;
  rootfsPath?: string;
  share?: boolean;
}

export interface VexelDoctorCheck {
  name: string;
  ok: boolean;
  value?: unknown;
  detail: string;
  remedy?: string;
}

export interface VexelDoctorReport {
  ok: boolean;
  checks: VexelDoctorCheck[];
}

export class DoctorPathError extends Error {}


export function resolveStagingRoot(configured?: string): string {
  const raw = configured?.trim() || process.env.CR_VEXELOS_STAGING_DIR?.trim() || tmpdir();
  if (!isAbsolute(raw) || raw.includes('\0'))
    throw new DoctorPathError('VexelOS staging_dir must be an absolute path without NUL');
  return raw;
}

export function resolveUdsTempRoot(): string {
  const root = tmpdir();
  if (!isAbsolute(root) || root.includes('\0')) return '/tmp';
  const candidate = join(root, 'cr-vs-XXXXXX', 'com2.sock');
  return Buffer.byteLength(candidate) <= UDS_MAX ? root : '/tmp';
}

function validPath(path: string, label: string) {
  if (!path || !isAbsolute(path) || path.includes('\0'))
    throw new DoctorPathError(label + ' must be a non-empty absolute path without NUL');
}

function escapePattern(value: string) {
  return value.replace(/[.*+?^$}{()|[\]\\]/g, '\\$&');
}


export function redact(value: string, share: boolean) {
  if (!share) return value;
  let username = '';
  try {
    username = userInfo().username;
  } catch {
    /* Account lookup is optional. */
  }
  const home = homedir();
  let out = value;
  const boundary = /(?=\/|[\s'"\x60,;:!?)}\]，。；：！？“”‘’]|\.(?:\s|$)|$)/;
  if (home && home !== '/') {
    out = out.replace(new RegExp(escapePattern(home) + boundary.source, 'g'), '<private>');
  }
  const privateRoot =
    /\/(?:run\/user\/\d+|root|(?:var\/home|home|Users)\/[^/\s'"\x60,;:!?)}\]，。；：！？“”‘’]+?)/;
  out = out.replace(new RegExp(privateRoot.source + boundary.source, 'g'), '<private>');
  if (username) {
    const account = new RegExp('(?<![A-Za-z0-9_])' + escapePattern(username) + '(?![A-Za-z0-9_])', 'g');
    out = out.replace(account, '<private>');
  }
  return out;
}


function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redact(value, true);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValue(item)]));
  }
  return value;
}

function result(name: string, ok: boolean, detail: string, remedy?: string, value?: unknown): VexelDoctorCheck {
  const check: VexelDoctorCheck = { name, ok, detail };
  if (!ok && remedy) check.remedy = remedy;
  if (value !== undefined) check.value = value;
  return check;
}

async function command(name: string) {
  try {
    const { stdout } = await exec(name, ['--version'], { timeout: 5000, env: { PATH: '/usr/bin:/bin' } });
    return stdout.trim().split('\n')[0];
  } catch {
    return undefined;
  }
}

async function fileCheck(
  name: string,
  path: string | undefined,
): Promise<VexelDoctorCheck | undefined> {
  if (path === undefined) return undefined;
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile())
        return result(name, false, 'input is not a regular file', 'Provide a regular ISO/rootfs file.');
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path, { fd: handle.fd, autoClose: false })) hash.update(chunk);
      return result(name, true, 'input exists and was hashed', undefined, {
        path,
        sha256: hash.digest('hex'),
        bytes: info.size,
      });
    } finally {
      await handle.close();
    }
  } catch (error) {
    return result(
      name,
      false,
      error instanceof Error ? error.message : String(error),
      'Provide a readable regular ISO/rootfs file.',
    );
  }
}

async function writableSpace(
  name: string,
  path: string,
  required: number,
): Promise<VexelDoctorCheck> {
  let probe: string | undefined;
  try {
    const info = await stat(path);
    if (!info.isDirectory())
      return result(name, false, path + ' is not a directory', 'Use a writable directory.');
    await access(path, constants.W_OK | constants.X_OK);
    probe = await mkdtemp(join(path, '.cr-doctor-'));
    const fs = await statfs(path);
    const available = Number(fs.bavail) * Number(fs.bsize);
    return result(
      name,
      available > 0 && available >= required,
      path + ' is writable',
      'Free disk space or choose another directory.',
      { available_bytes: available, required_bytes: required },
    );
  } catch (error) {
    return result(
      name,
      false,
      path + ' is unavailable: ' + (error instanceof Error ? error.message : String(error)),
      'Create it and grant write/execute access.',
      { required_bytes: required },
    );
  } finally {
    if (probe) await rm(probe, { recursive: true, force: true }).catch(() => {});
  }
}

export async function vexelDoctor(options: VexelDoctorOptions = {}): Promise<VexelDoctorReport> {
  const share = !!options.share;
  const stagingDir = resolveStagingRoot(options.stagingDir);
  const socketRoot = resolveUdsTempRoot();
  if (options.isoPath !== undefined) validPath(options.isoPath, 'iso');
  if (options.rootfsPath !== undefined) validPath(options.rootfsPath, 'rootfs');
  const socketPath = options.socketPath ?? join(socketRoot, 'cr-vs-XXXXXX', 'com2.sock');
  validPath(socketPath, 'socket_path');
  const checks: VexelDoctorCheck[] = [];
  let kvm = false;
  try {
    const info = await stat('/dev/kvm');
    if (info.isCharacterDevice()) {
      const handle = await open('/dev/kvm', constants.O_RDWR | constants.O_NONBLOCK);
      try {
        kvm = (await handle.stat()).isCharacterDevice();
      } finally {
        await handle.close();
      }
    }
  } catch {}
  checks.push(
    result(
      'kvm',
      kvm,
      kvm
        ? '/dev/kvm is an accessible character device'
        : '/dev/kvm is missing, not a character device, or not writable',
      'Enable KVM and grant the runner read/write access (typically group kvm).',
    ),
  );
  for (const tool of ['qemu-system-x86_64', 'setpriv', 'docker']) {
    const version = await command(tool);
    checks.push(
      result(
        tool,
        !!version,
        version ?? tool + ' is not available',
        'Install ' + tool + ' or add it to PATH.',
        version,
      ),
    );
  }
  const files = await Promise.all([
    fileCheck('iso', options.isoPath),
    fileCheck('rootfs', options.rootfsPath),
  ]);
  const required = files.reduce(
    (sum, item) =>
      sum +
      (item && typeof item.value === 'object' && item.value && 'bytes' in item.value
        ? Number((item.value as { bytes: number }).bytes)
        : 0),
    0,
  );
  checks.push(await writableSpace('tmp_space', socketRoot, 0));
  checks.push(await writableSpace('staging_space', stagingDir, required));
  const bytes = Buffer.byteLength(socketPath);
  checks.push(
    result(
      'uds_path',
      bytes <= UDS_MAX,
      socketPath + ' is ' + bytes + ' bytes',
      'Use a shorter absolute socket path.',
      { bytes, path: socketPath },
    ),
  );
  checks.push(...files.filter((item): item is VexelDoctorCheck => !!item));
  if (share) {
    for (const check of checks) {
      check.detail = redact(check.detail, true);
      if (check.remedy) check.remedy = redact(check.remedy, true);
      if (check.value !== undefined) check.value = redactValue(check.value);
    }
  }
  return { ok: checks.every((item) => item.ok || item.name === 'docker'), checks };
}
