import { createHash } from 'node:crypto';
import { existsSync, statSync, statfsSync, createReadStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir, homedir } from 'node:os';
import { basename } from 'node:path';
const exec = promisify(execFile);
export interface VexelDoctorOptions { stagingDir?: string; socketPath?: string; isoPath?: string; rootfsPath?: string; share?: boolean; }
export interface VexelDoctorCheck { name: string; ok: boolean; value?: unknown; detail: string; remedy?: string; }
export interface VexelDoctorReport { ok: boolean; checks: VexelDoctorCheck[]; }
function redact(value: string, share: boolean) { return share ? value.replaceAll(homedir(), '<home>').replaceAll(/\/home\/[^/]+/g, '<home>') : value; }
async function command(name: string) { try { const { stdout } = await exec(name, ['--version']); return stdout.trim().split('\n')[0]; } catch { return undefined; } }
async function fileCheck(name: string, path: string | undefined, share: boolean): Promise<VexelDoctorCheck | undefined> {
  if (!path) return undefined; if (!existsSync(path)) return { name, ok: false, detail: redact(path, share) + ' does not exist', remedy: 'Provide a readable ISO/rootfs path.' };
  const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { name, ok: true, value: { path: redact(path, share), sha256: hash.digest('hex'), bytes: statSync(path).size }, detail: basename(path) + ' exists and was hashed' };
}
export async function vexelDoctor(options: VexelDoctorOptions = {}): Promise<VexelDoctorReport> {
  const stagingDir = options.stagingDir ?? process.env.CR_VEXELOS_STAGING_DIR ?? tmpdir(); const socketPath = options.socketPath ?? tmpdir() + '/cr-vexel.sock'; const checks: VexelDoctorCheck[] = [];
  let kvm = false; try { kvm = !!(statSync('/dev/kvm').mode & 0o004); } catch {}
  checks.push({ name: 'kvm', ok: kvm, detail: kvm ? '/dev/kvm is accessible' : '/dev/kvm is missing or inaccessible', remedy: 'Enable KVM and add the runner user to the kvm group.' });
  for (const tool of ['qemu-system-x86_64', 'docker']) { const version = await command(tool); checks.push({ name: tool, ok: !!version, value: version, detail: version ?? tool + ' is not available', remedy: 'Install ' + tool + ' or add it to PATH.' }); }
  for (const [name, path] of [['tmp', tmpdir()] as const, ['staging', stagingDir] as const]) { try { const s = statfsSync(path); checks.push({ name: name + '_space', ok: true, value: { available_bytes: s.bavail * s.bsize, total_bytes: s.blocks * s.bsize }, detail: redact(path, !!options.share) + ' has filesystem space' }); } catch { checks.push({ name: name + '_space', ok: false, detail: redact(path, !!options.share) + ' is unavailable', remedy: 'Create the directory and ensure it is writable.' }); } }
  checks.push({ name: 'uds_path', ok: Buffer.byteLength(socketPath) <= 107, value: { bytes: Buffer.byteLength(socketPath), path: redact(socketPath, !!options.share) }, detail: Buffer.byteLength(socketPath) <= 107 ? 'UDS path fits Linux limit' : 'UDS path exceeds Linux sun_path limit', remedy: 'Use a shorter tmp directory.' });
  for (const result of [await fileCheck('iso', options.isoPath, !!options.share), await fileCheck('rootfs', options.rootfsPath, !!options.share)]) if (result) checks.push(result);
  return { ok: checks.every(check => check.ok), checks };
}
