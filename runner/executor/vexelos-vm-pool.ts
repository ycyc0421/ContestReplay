import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createReadStream, createWriteStream, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { z } from 'zod';
import { canonical } from '../serialization.js';
import {
  SandboxCleanupError, type ExecutionHandle, type ExecutorDescription, type ExecutorEventsOptions,
  type ExecutorPrepareSpec, type ExecutorStartSpec, type ExecutorV1, type ReconcileSpec,
} from './types.js';
import { VexelOsExecutor, vexelConfigSchema, type ManagedVexelConfig } from './vexelos-executor.js';

export interface VexelBootDriver {
  (boot: { args: string[]; directory: string; socketPath: string; signal: AbortSignal }): ChildProcess;
}

// Arm the Linux parent-death signal before exec. Check PPID after arming to
// cover the race where the runner died between fork and prctl.
const bootQemu: VexelBootDriver = ({ args, directory }) => spawn('setpriv', [
  '--pdeathsig', 'KILL', 'sh', '-c', '[ "$PPID" = "$1" ] || exit 1; shift; exec "$@"',
  'cr-qemu', String(process.pid), 'qemu-system-x86_64', ...args,
], { cwd: directory, stdio: 'ignore', env: { PATH: '/usr/bin:/bin' } });

async function stage(source: string, destination: string, expected: string, signal: AbortSignal) {
  // Hash the bytes actually staged in our private directory, never reopen the source for boot.
  const digest = createHash('sha256');
  const input = createReadStream(source);
  input.on('data', chunk => digest.update(chunk));
  await pipeline(input, createWriteStream(destination, { flags: 'wx', mode: 0o600 }), { signal });
  if ('sha256:' + digest.digest('hex') !== expected) throw new Error('VexelOS SHA-256 mismatch');
}

async function launch(config: ManagedVexelConfig, driver: VexelBootDriver, signal: AbortSignal,
                      onFailure: () => void) {
  const { managed } = config;
  const directory = await mkdtemp('/tmp/cr-vm-');
  const socketPath = join(directory, 'com2.sock');
  try {
    const args = ['-machine', 'q35,accel=' + managed.accel, '-m', '512M', '-smp', '4',
      '-display', 'none', '-monitor', 'none', '-no-reboot', '-nic', 'none',
      '-serial', 'null', '-chardev', 'socket,id=mux,path=' + socketPath + ',server=on,wait=off',
      '-device', 'isa-serial,chardev=mux,iobase=0x2f8,irq=3',
      '-drive', 'id=root,file=root.img,format=raw,if=none', '-device', 'ide-hd,drive=root,bus=ide.0'];
    if ('iso_path' in managed) {
      await stage(managed.iso_path, join(directory, 'boot.iso'), config.kernel_sha, signal);
      args.push('-drive', 'if=pflash,unit=0,format=raw,file=/usr/share/OVMF/OVMF_CODE_4M.fd,readonly=on',
        '-cdrom', 'boot.iso');
    } else {
      await stage(managed.kernel_path, join(directory, 'kernel'), config.kernel_sha, signal);
      args.push('-kernel', 'kernel');
      const cmdline = [managed.kernel_cmdline, managed.direct_boot_broker && 'init=/bin/vexel_brokerd.elf'].filter(Boolean);
      if (cmdline.length) args.push('-append', cmdline.join(' '));
    }
    await stage(managed.rootfs_path, join(directory, 'root.img'), config.rootfs_sha, signal);
    signal.throwIfAborted();
    const child = driver({ args, directory, socketPath, signal });
    const emergency = () => {
      child.kill('SIGKILL');
      rmSync(directory, { recursive: true, force: true });
    };
    process.once('exit', emergency);
    process.once('beforeExit', onFailure);
    const exited = new Promise<void>(resolve => {
      child.once('close', () => {
        resolve();
        onFailure();
      });
    });
    child.once('error', onFailure);
    return {
      socketPath, child,
      async stop() {
        child.ref();
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), managed.shutdown_grace_ms ?? 2000);
        try {
          await exited;
          await rm(directory, { recursive: true, force: true });
        } finally {
          clearTimeout(timer);
          process.off('exit', emergency);
          process.off('beforeExit', onFailure);
        }
      },
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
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

  constructor(config: ManagedVexelConfig, driver: VexelBootDriver, retire: (vm: Vm) => void) {
    const { managed, ...external } = config;
    const failed = () => {
      if (this.stopping) return;
      this.executor?.backendExited();
      retire(this);
    };
    this.processReady = launch(config, driver, this.shutdown.signal, failed);
    this.ready = this.processReady.then(async ({ socketPath, child }) => {
      this.child = child;
      this.shutdown.signal.throwIfAborted();
      this.executor = new VexelOsExecutor({ ...external, socket_path: socketPath }, {
        teardownVm: () => this.stop(),
        onFatal: () => retire(this),
      });
      const description = await this.executor.describe(this.shutdown.signal);
      this.capacity = description.capabilities.max_concurrent_sessions;
      return description;
    });
  }

  stop() {
    return this.stopping ??= Promise.resolve().then(async () => {
      clearTimeout(this.idle);
      this.shutdown.abort();
      this.executor?.backendExited();
      this.executor?.close();
      const vm = await this.processReady.catch(() => undefined);
      await vm?.stop();
    }).catch(cause => {
      throw new SandboxCleanupError(cause);
    });
  }
}

type PoolInput = Extract<z.input<typeof vexelConfigSchema>, { managed: unknown }>;

/** One shared boot per locked configuration, or one independent boot per dedicated run. */
export class VexelVmPool implements ExecutorV1 {
  private static readonly pools = new Map<string, VexelVmPool>();
  static forConfig(config: ManagedVexelConfig) {
    const key = canonical(config);
    const pool = this.pools.get(key) ?? new VexelVmPool(config);
    this.pools.set(key, pool);
    return pool;
  }

  readonly config: ManagedVexelConfig;
  private readonly machines = new Set<Vm>();
  private readonly runs = new Map<string, Vm>();
  private readonly pending = new Set<string>();
  private readonly destroyed = new Map<string, string>();
  private readonly changes = new EventEmitter().setMaxListeners(0);
  private shared?: Vm;
  private closed = false;
  private cleanupFailure?: SandboxCleanupError;

  constructor(input: PoolInput, private readonly driver: VexelBootDriver = bootQemu) {
    const config = vexelConfigSchema.parse(input);
    if (!('managed' in config)) throw new Error('Managed boot required');
    this.config = config;
  }

  private retire = (vm: Vm) => {
    if (vm.stopping) return;
    void vm.stop().then(() => {
      this.machines.delete(vm);
      if (this.shared === vm) this.shared = undefined;
    }, cause => {
      this.cleanupFailure = new SandboxCleanupError(cause);
    }).finally(() => this.changes.emit('change'));
  };

  private async acquire(signal: AbortSignal) {
    while (true) {
      signal.throwIfAborted();
      if (this.closed) throw new Error('VM pool closed');
      if (this.cleanupFailure) throw this.cleanupFailure;
      let vm = this.shared;
      if (!vm) {
        vm = new Vm(this.config, this.driver, this.retire);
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
        vm.child.ref();
        signal.throwIfAborted();
        if (vm.stopping) throw new Error('VM exited');
        this.changes.emit('change');
        return vm;
      } catch (error) {
        this.retire(vm);
        await vm.stop();
        signal.throwIfAborted();
        throw error;
      } finally {
        signal.removeEventListener('abort', aborted);
      }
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
      try {
        const prepared = await vm.executor.prepare(spec, signal);
        this.runs.set(spec.run_id, vm);
        return prepared;
      } catch (error) {
        if (error instanceof SandboxCleanupError) this.retire(vm);
        await this.release(vm);
        if (error instanceof SandboxCleanupError) throw error.cause;
        throw error;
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

  async destroy(handle: ExecutionHandle) {
    const key = canonical(handle);
    const previous = this.destroyed.get(key);
    if (previous) return { handle, confirmed: true, destroyed_at: previous };
    const vm = this.owner(handle);
    try {
      await vm.executor.destroy(handle);
    } catch (error) {
      if (!(error instanceof SandboxCleanupError)) throw error;
      this.retire(vm);
    }
    if (this.runs.get(handle.run_id) === vm) {
      this.runs.delete(handle.run_id);
      await this.release(vm);
    }
    await vm.stopping;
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
    await Promise.all([...this.machines].map(vm => {
      this.retire(vm);
      return vm.stop();
    }));
  }
}
