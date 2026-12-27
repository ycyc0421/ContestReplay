import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once, on } from 'node:events';
import { createReadStream, createWriteStream, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { z } from 'zod';
import { canonical } from '../serialization.js';
import {
  SandboxCleanupError, type ExecutionHandle, type ExecutorDescription, type ExecutorDestroyResult, type ExecutorEventsOptions,
  type ExecutorPrepareSpec, type ExecutorStartSpec, type ExecutorV1, type ReconcileSpec,
} from './types.js';
import { VexelOsExecutor, vexelConfigSchema, type ManagedVexelConfig } from './vexelos-executor.js';
import { resolveStagingRoot, resolveUdsTempRoot } from '../vexel-doctor.js';

export interface VexelBootDriver {
  (boot: { args: string[]; directory: string; socketPath: string; signal: AbortSignal }): ChildProcess | Promise<ChildProcess>;
}
export interface VexelVmPoolOptions { waitForBroker?: boolean; }

const activeVms = new Set<{ emergency: () => void; onFailure: () => void }>();

function stopActiveVms() {
  for (const vm of activeVms) vm.onFailure();
}

function killActiveVms() {
  for (const vm of activeVms) {
    try { vm.emergency(); }
    catch { /* A failed synchronous cleanup must not strand the other VMs. */ }
  }
}

// Arm the Linux parent-death signal before exec. Check PPID after arming to
// cover the race where the runner died between fork and prctl.
const bootQemu: VexelBootDriver = ({ args, directory }) => spawn('setpriv', [
  '--pdeathsig', 'KILL', 'sh', '-c', '[ "$PPID" = "$1" ] || exit 1; shift; exec "$@"',
  'cr-qemu', String(process.pid), 'qemu-system-x86_64', ...args,
], { cwd: directory, stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin' } });

// OVMF also writes terminal sequences to COM2. Do not open the VXCR stream
// until the broker owns the UART. Only legacy ISO boots need shell input.
export async function waitForBroker(child: ChildProcess, config: ManagedVexelConfig, shutdown: AbortSignal) {
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(config.connect_timeout_ms ?? 15000)]);
  const output = child.stdout;
  if (!output) throw new Error('QEMU driver did not provide stdout for broker readiness');
  let prompt = 'iso_path' in config.managed && config.managed.com1_start_broker;
  const input = child.stdin ?? undefined;
  if (prompt && !input) throw new Error('QEMU driver did not provide stdin for legacy broker prompt');
  input?.on('error', () => input.destroy());
  let tail = '';
  for await (const [bytes] of on(output, 'data', { signal, close: ['end', 'close'] })) {
    tail += bytes.toString('latin1');
    if (tail.includes('[vexel_brokerd] READY')) {
      output.resume();
      if (output instanceof Socket) output.unref();
      if (input instanceof Socket) input.unref();
      return;
    }
    if (prompt && tail.includes('vexel> ')) {
      prompt = false;
      // Stay below the legacy COM1 UART FIFO size even under TCG.
      for (const chunk of 'exec /bin/vexel_brokerd.elf\n'.match(/.{1,8}/gs)!) {
        if (input?.destroyed) break;
        input!.write(chunk);
        await delay(15, undefined, { signal });
      }
    }
    tail = tail.slice(-32);
  }
  throw new Error('QEMU exited before broker startup');
}

async function stage(source: string, destination: string, expected: string, signal: AbortSignal) {
  // Hash the bytes actually staged in our private directory, never reopen the source for boot.
  const digest = createHash('sha256');
  const input = createReadStream(source);
  input.on('data', chunk => digest.update(chunk));
  await pipeline(input, createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
  if ('sha256:' + digest.digest('hex') !== expected) throw new Error('VexelOS SHA-256 mismatch');
}

async function launch(config: ManagedVexelConfig, driver: VexelBootDriver, signal: AbortSignal,
                      onFailure: () => void, stagingRoot: string) {
  const { managed } = config;
  const directory = await mkdtemp(join(stagingRoot, 'cr-vm-'));
  let socketDirectory: string | undefined;
  try {
    socketDirectory = await mkdtemp(join(resolveUdsTempRoot(), 'cr-vs-'));
    const socketPath = join(socketDirectory, 'com2.sock');
    if (Buffer.byteLength(socketPath) > 107) throw new Error('VexelOS UDS path exceeds Linux sun_path limit');
    const args = ['-machine', 'q35,accel=' + managed.accel, '-m', '512M', '-smp', '4',
      '-display', 'none', '-monitor', 'none', '-no-reboot', '-nic', 'none',
      '-serial', 'stdio', '-chardev', 'socket,id=mux,path=' + socketPath.replaceAll(',', ',,') + ',server=on,wait=off',
      '-device', 'isa-serial,chardev=mux,iobase=0x2f8,irq=3',
      '-drive', 'id=root,file=root.img,format=raw,if=none', '-device', 'ide-hd,drive=root,bus=ide.0'];
    if ('iso_path' in managed) {
      await stage(managed.iso_path, join(directory, 'boot.iso'), config.kernel_sha, signal);
      const firmware = managed.ovmf_code_path ?? '/usr/share/OVMF/OVMF_CODE_4M.fd';
      // QEMU escapes literal commas in -drive values by doubling them.
      args.push('-drive', 'if=pflash,unit=0,format=raw,file=' + firmware.replaceAll(',', ',,') + ',readonly=on',
        '-cdrom', 'boot.iso');
    } else {
      await stage(managed.kernel_path, join(directory, 'kernel'), config.kernel_sha, signal);
      args.push('-kernel', 'kernel');
      const cmdline = [managed.kernel_cmdline, managed.direct_boot_broker && 'init=/bin/vexel_brokerd.elf'].filter(Boolean);
      if (cmdline.length) args.push('-append', cmdline.join(' '));
    }
    await stage(managed.rootfs_path, join(directory, 'root.img'), config.rootfs_sha, signal);
    signal.throwIfAborted();
    const boot = driver({ args, directory, socketPath, signal });
    const child = 'then' in boot ? await boot : boot;
    if (child.pid === undefined) {
      // A synchronous spawn failure can still emit its error on the next tick.
      child.once('error', () => {});
      throw new Error('VM driver failed to spawn');
    }
    // An asynchronous driver may hand back a child after its close event.
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error('VM exited before driver returned');
    }
    const emergency = () => {
      try { child.kill('SIGKILL'); } catch {}
      try { rmSync(directory, { recursive: true, force: true }); } catch {}
      try { rmSync(socketDirectory!, { recursive: true, force: true }); } catch {}
    };
    const hooks = { emergency, onFailure };
    activeVms.add(hooks);
    if (activeVms.size === 1) {
      process.on('exit', killActiveVms);
      process.on('beforeExit', stopActiveVms);
    }
    const exited = new Promise<void>(resolve => {
      child.once('close', () => {
        resolve();
        onFailure();
      });
      // Kill errors do not confirm exit. Only close releases the staging files.
      child.on('error', onFailure);
    });
    return {
      socketPath, child,
      async stop() {
        child.ref();
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), managed.shutdown_grace_ms ?? 2000);
        try {
          await exited;
          const cleaned = await Promise.allSettled([rm(directory, { recursive: true, force: true }), rm(socketDirectory!, { recursive: true, force: true })]);
          const failure = cleaned.find(item => item.status === 'rejected'); if (failure?.status === 'rejected') throw failure.reason;
        } finally {
          clearTimeout(timer);
          activeVms.delete(hooks);
          if (!activeVms.size) {
            process.off('exit', killActiveVms);
            process.off('beforeExit', stopActiveVms);
          }
        }
      },
    };
  } catch (error) {
    const cleaned = await Promise.allSettled([rm(directory, { recursive: true, force: true }), socketDirectory ? rm(socketDirectory, { recursive: true, force: true }) : Promise.resolve()]);
    const failure = cleaned.find(item => item.status === 'rejected'); if (failure?.status === 'rejected') throw new AggregateError([error, failure.reason], 'VexelOS launch failed and cleanup failed');
    throw error;
  }
}

class Vm {
  readonly shutdown = new AbortController();
  readonly ready: Promise<ExecutorDescription>;
  private readonly processReady: ReturnType<typeof launch>;
  executor!: VexelOsExecutor;
  child!: ChildProcess;
  stopping?: Promise<void>;
  idle?: NodeJS.Timeout;
  users = 0;
  capacity = 1;

  constructor(config: ManagedVexelConfig, driver: VexelBootDriver, retire: (vm: Vm) => Promise<void>, stagingRoot: string, private readonly options: VexelVmPoolOptions = {}) {
    const { managed, ...external } = config;
    const failed = () => {
      if (this.stopping) return;
      this.executor?.backendExited();
      retire(this);
    };
    this.processReady = launch(config, driver, this.shutdown.signal, failed, stagingRoot);
    this.ready = this.processReady.then(async ({ socketPath, child }) => {
      this.child = child;
      this.shutdown.signal.throwIfAborted();
      if (this.options.waitForBroker ?? driver === bootQemu) await waitForBroker(child, config, this.shutdown.signal);
      this.executor = new VexelOsExecutor({ ...external, socket_path: socketPath }, {
        teardownVm: () => retire(this),
        onFatal: () => retire(this),
      });
      const description = await this.executor.describe(this.shutdown.signal);
      this.capacity = description.capabilities.max_concurrent_sessions;
      return description;
    });
  }

  async stop() {
    clearTimeout(this.idle);
    this.shutdown.abort();
    this.executor?.backendExited();
    this.executor?.close();
    const vm = await this.processReady.catch(() => undefined);
    await vm?.stop();
  }
}

type PoolInput = Extract<z.input<typeof vexelConfigSchema>, { managed: unknown }>;

function parseManagedConfig(input: PoolInput) {
  const config = vexelConfigSchema.parse(input);
  if (!('managed' in config)) throw new Error('Managed boot required');
  return config;
}

/** One shared boot per locked configuration, or one independent boot per dedicated run. */
export class VexelVmPool implements ExecutorV1 {
  private static readonly pools = new Map<string, VexelVmPool>();
  static forConfig(config: PoolInput) {
    const parsed = parseManagedConfig(config);
    const key = canonical(parsed);
    const pool = this.pools.get(key) ?? new VexelVmPool(parsed);
    this.pools.set(key, pool);
    return pool;
  }

  readonly config: ManagedVexelConfig;
  private readonly stagingRoot: string;
  private readonly machines = new Set<Vm>();
  private readonly runs = new Map<string, Vm>();
  private readonly pending = new Set<string>();
  private readonly destroying = new Map<string, Promise<ExecutorDestroyResult>>();
  private readonly destroyed = new Map<string, string>();
  private readonly changes = new EventEmitter().setMaxListeners(0);
  private shared?: Vm;
  private closed = false;
  private cleanupFailure?: SandboxCleanupError;

  constructor(input: PoolInput, private readonly driver: VexelBootDriver = bootQemu, private readonly options: VexelVmPoolOptions = {}) {
    this.config = parseManagedConfig(input);
    this.stagingRoot = resolveStagingRoot(this.config.managed.staging_dir);
  }

  private retire = (vm: Vm) => {
    if (vm.stopping) return vm.stopping;
    // Publish a single confirmation before closing the transport: the
    // blast-radius coordinator may request teardown again during stop().
    vm.stopping = Promise.resolve().then(() => vm.stop()).catch(cause => {
      this.cleanupFailure = cause instanceof SandboxCleanupError ? cause : new SandboxCleanupError(cause);
      throw this.cleanupFailure;
    });
    void vm.stopping.then(() => {
      this.machines.delete(vm);
      if (this.shared === vm) this.shared = undefined;
      this.changes.emit('change');
    }, () => this.changes.emit('change'));
    return vm.stopping;
  };

  private async acquire(signal: AbortSignal) {
    while (true) {
      signal.throwIfAborted();
      if (this.closed) throw new Error('VM pool closed');
      if (this.cleanupFailure) throw this.cleanupFailure;
      let vm = this.shared;
      if (!vm) {
        vm = new Vm(this.config, this.driver, this.retire, this.stagingRoot, this.options);
        this.machines.add(vm);
        if (this.config.topology === 'shared_vm_multi_domain') this.shared = vm;
      }
      if (vm.stopping || vm.users >= vm.capacity) {
        await once(this.changes, 'change', { signal });
        continue;
      }
      clearTimeout(vm.idle);
      vm.users++;
      const aborted = () => {
        if (vm.users === 1) this.retire(vm);
      };
      signal.addEventListener('abort', aborted, { once: true });
      try {
        await vm.ready;
      } catch (error) {
        this.retire(vm);
        await this.release(vm);
        signal.throwIfAborted();
        throw error;
      } finally {
        signal.removeEventListener('abort', aborted);
      }
      if (signal.aborted || vm.stopping) {
        await this.release(vm);
        signal.throwIfAborted();
        throw new Error('VM exited');
      }
      vm.child.ref();
      this.changes.emit('change');
      return vm;
    }
  }

  private async release(vm: Vm) {
    vm.users--;
    if (!vm.users && !vm.stopping) {
      if (this.shared === vm) {
        vm.child.unref();
        vm.idle = setTimeout(() => this.retire(vm), this.config.managed.idle_timeout_ms ?? 30000);
        vm.idle.unref();
      } else this.retire(vm);
    }
    this.changes.emit('change');
    await vm.stopping;
  }

  async describe(signal = new AbortController().signal) {
    const vm = await this.acquire(signal);
    await this.release(vm);
    return vm.ready;
  }

  async prepare(spec: ExecutorPrepareSpec, signal: AbortSignal) {
    if (spec.image_or_rootfs !== this.config.rootfs_sha) throw new Error('VexelOS image mismatch');
    if (this.pending.has(spec.run_id) || this.runs.has(spec.run_id)) throw new Error('Duplicate VM run');
    this.pending.add(spec.run_id);
    try {
      const vm = await this.acquire(signal);
      let allocated: ExecutionHandle | undefined;
      try {
        const prepared = await vm.executor.prepare({
          ...spec,
          on_allocated(handle) {
            allocated = handle;
            spec.on_allocated?.(handle);
          },
        }, signal);
        this.runs.set(spec.run_id, vm);
        return prepared;
      } catch (error) {
        const ambiguous = error instanceof SandboxCleanupError;
        if (ambiguous) this.retire(vm);
        // A failed stop must escape as SandboxCleanupError before the lease
        // can be confirmed or the original preparation error unwrapped.
        await this.release(vm);
        if (allocated) this.confirmDestroyed(allocated);
        throw ambiguous ? error.cause : error;
      }
    } finally {
      this.pending.delete(spec.run_id);
    }
  }

  private owner(handle: ExecutionHandle) {
    const vm = this.runs.get(handle.run_id);
    if (!vm) throw new Error('Unknown VM run');
    return vm;
  }

  start(handle: ExecutionHandle, spec: ExecutorStartSpec, signal: AbortSignal) {
    return this.owner(handle).executor.start(handle, spec, signal);
  }
  events(handle: ExecutionHandle, opts?: ExecutorEventsOptions) {
    return this.owner(handle).executor.events(handle, opts);
  }
  async cancel(handle: ExecutionHandle, reason: string, graceMs?: number) {
    if (!this.destroyed.has(canonical(handle))) await this.owner(handle).executor.cancel(handle, reason, graceMs);
  }
  collect(handle: ExecutionHandle, signal: AbortSignal) {
    return this.owner(handle).executor.collect(handle, signal);
  }

  destroy(handle: ExecutionHandle): Promise<ExecutorDestroyResult> {
    const key = canonical(handle);
    const pending = this.destroying.get(key);
    if (pending) return pending;
    const previous = this.destroyed.get(key);
    if (previous) return Promise.resolve({ handle, confirmed: true, destroyed_at: previous });
    const cleanup = this.destroyOnce(handle).finally(() => this.destroying.delete(key));
    this.destroying.set(key, cleanup);
    return cleanup;
  }

  private async destroyOnce(handle: ExecutionHandle) {
    const vm = this.owner(handle);
    // Retry a failed teardown without releasing the same slot twice.
    if (vm.stopping) await vm.stopping;
    try {
      await vm.executor.destroy(handle);
    } catch (error) {
      if (!(error instanceof SandboxCleanupError)) throw error;
      this.retire(vm);
    }
    await this.release(vm);
    this.runs.delete(handle.run_id);
    return this.confirmDestroyed(handle);
  }

  private confirmDestroyed(handle: ExecutionHandle) {
    const key = canonical(handle);
    const destroyed_at = new Date().toISOString();
    this.destroyed.set(key, destroyed_at);
    if (this.destroyed.size > 1024) this.destroyed.delete(this.destroyed.keys().next().value!);
    return { handle, confirmed: true, destroyed_at };
  }

  async reconcile(spec: ReconcileSpec, signal: AbortSignal) {
    const ids = spec.mode === 'handle' ? [spec.handle.run_id] : spec.run_ids;
    const results = [];
    for (const run_id of ids) {
      signal.throwIfAborted();
      const handle = spec.mode === 'handle' ? spec.handle : spec.handles?.find(h => h.run_id === run_id);
      if (handle && this.destroyed.has(canonical(handle))) {
        results.push({ run_id, handle, status: 'stopped' as const, cleaned: true });
      } else if (handle && this.runs.has(run_id)) {
        if (spec.mode === 'workspace') {
          await this.destroy(handle);
          results.push({ run_id, handle, status: 'stopped' as const, cleaned: true });
        } else {
          results.push(...(await this.owner(handle).executor.reconcile(spec, signal)).results);
        }
      } else results.push({ run_id, handle, status: 'uncertain' as const });
    }
    return { results };
  }

  async close() {
    this.closed = true;
    const key = canonical(this.config);
    if (VexelVmPool.pools.get(key) === this) VexelVmPool.pools.delete(key);
    this.changes.emit('change');
    await Promise.all([...this.machines].map(this.retire));
  }
}
