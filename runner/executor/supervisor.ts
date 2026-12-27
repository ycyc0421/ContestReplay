import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { commitLease, storedRun } from '../queue-state.js';
import { z } from 'zod';
import { agentRevision, sha256 } from '../config.js';
import { canonical } from '../serialization.js';
import { DockerExecutor } from './docker-executor.js';
import { VexelVmPool } from './vexelos-vm-pool.js';
import { VexelOsExecutor } from './vexelos-executor.js';
import {
  executionHandleSchema, lifecycleStates, SandboxCleanupError,
  type ExecutionHandle, type ExecutorV1, type LifecycleState,
} from './types.js';

import { executionSpecSchema, type ExecutionSpec } from './execution-spec.js';
export { executionSpecSchema, type ExecutionSpec };

export function executionRevision(input: Parameters<typeof agentRevision>[0], image: string, execution?: ExecutionSpec) {
  const revision = agentRevision(input, image);
  return execution?.backend === 'vexelos-vm' ? sha256(canonical({ revision, execution })) : revision;
}

export function matchesExecution(spec: ExecutionSpec | undefined, executor: ExecutorV1) {
  if (spec?.backend === 'vexelos-vm') {
    return (executor instanceof VexelOsExecutor || executor instanceof VexelVmPool) && canonical(executor.config) === canonical(spec);
  }
  return !(executor instanceof VexelOsExecutor || executor instanceof VexelVmPool);
}

export function selectExecutor(spec?: ExecutionSpec, injected?: ExecutorV1): ExecutorV1 {
  if (spec && injected && !matchesExecution(spec, injected)) {
    throw new Error(spec.backend === 'docker' ? 'Executor backend mismatch' :
      'Executor does not match locked VexelOS configuration');
  }
  if (injected) return injected;
  if (spec?.backend !== 'vexelos-vm') return new DockerExecutor();
  return 'managed' in spec ? VexelVmPool.forConfig(spec) : VexelOsExecutor.forConfig(spec);
}

const leaseSchema = z.strictObject({
  schema_version: z.literal(1), run_id: z.string().min(1), state: z.enum(lifecycleStates),
  execution: executionSpecSchema, handle: executionHandleSchema.optional(),
  updated_at: z.iso.datetime(),
});
export type Lease = z.infer<typeof leaseSchema>;

function persistMirror(directory: string, lease: Lease) {
  const tmp = join(directory, randomUUID() + '.tmp');
  try {
    writeFileSync(tmp, JSON.stringify(lease) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    renameSync(tmp, join(directory, 'execution-lease.json'));
  } catch {
    // SQLite already owns the transition, even if the run directory disappeared.
    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
  }
}

const transitions: Record<LifecycleState, LifecycleState[]> = {
  queued: ['preparing', 'terminal', 'cleanup_pending'],
  preparing: ['running', 'terminal', 'cleanup_pending'],
  running: ['settling', 'terminal', 'cleanup_pending'],
  settling: ['terminal', 'cleanup_pending'],
  cleanup_pending: ['terminal'],
  terminal: [],
};

/** One writer per run under the workspace dispatch lock. Batch state owns admission. */
export class Supervisor {
  readonly now = () => performance.now();
  readonly deadline = new AbortController();
  private timer?: NodeJS.Timeout;
  readonly executor: ExecutorV1;
  readonly execution: ExecutionSpec;
  private state: LifecycleState = 'queued';
  private lease?: Lease;
  private handle?: ExecutionHandle;
  private cancellation?: Promise<void>;

  constructor(private readonly directory: string, private readonly runId: string,
              execution?: ExecutionSpec, injected?: ExecutorV1,
              private readonly notify?: (state: LifecycleState, handle?: ExecutionHandle) => void) {
    this.execution = executionSpecSchema.parse(execution ??
      (injected instanceof VexelOsExecutor || injected instanceof VexelVmPool ? injected.config : { backend: 'docker' }));
    this.executor = selectExecutor(this.execution, injected);
  }

  transition = (state: LifecycleState, handle?: ExecutionHandle) => {
    if (handle && (handle.run_id !== this.runId || (this.handle && canonical(this.handle) !== canonical(handle)))) {
      throw new Error('Lease identity mismatch');
    }
    if (state === this.state && (!handle || this.handle === handle)) return;
    if (state !== this.state && !transitions[this.state].includes(state)) throw new Error('Invalid execution transition');
    const lease = leaseSchema.parse({
      schema_version: 1, run_id: this.runId, state, execution: this.execution,
      handle: handle ?? this.handle, updated_at: new Date().toISOString(),
    });
    try {
      commitLease(dirname(this.directory), this.lease, lease);
    } catch (error) {
      if (state === 'cleanup_pending') throw new SandboxCleanupError(error);
      throw error;
    }
    const changed = this.state !== state;
    this.lease = lease;
    this.handle = handle ?? this.handle;
    this.state = state;
    persistMirror(this.directory, lease);
    if (changed) this.notify?.(state, this.handle);
  };

  startBudget(limitMs: number, elapsed: () => number) {
    if (this.state !== 'running' || this.timer) throw new Error('Contest clock already started or outside running state');
    this.timer = setTimeout(() => this.deadline.abort(), Math.max(0, limitMs - elapsed())).unref();
  }

  stopBudget() {
    clearTimeout(this.timer);
  }

  cancel(handle: ExecutionHandle, reason: string) {
    if (handle.run_id !== this.runId || (this.handle && canonical(this.handle) !== canonical(handle))) {
      throw new Error('Cancellation identity mismatch');
    }
    return this.cancellation ??= this.executor.cancel(handle, reason, 2000);
  }
}

function commitRecovery(root: string, previous: Lease | undefined, next: Lease) {
  try {
    commitLease(root, previous, next);
  } catch (error) {
    throw new SandboxCleanupError(error);
  }
}

// Called only after acquiring the workspace lock. Never re-submit or resume guest work.
export async function recoverExecution(root: string, runId: string, execution: ExecutionSpec | undefined,
                                       signal: AbortSignal, injected?: ExecutorV1,
                                       recover?: (id: string) => Promise<void>) {
  const directory = join(root, runId);
  let lease: Lease | undefined;
  const run = storedRun(root, runId);
  const stored = run?.lease;
  try {
    lease = leaseSchema.parse(stored ?? JSON.parse(await readFile(join(directory, 'execution-lease.json'), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new SandboxCleanupError(error);
  }
  const expected = executionSpecSchema.parse(execution ?? { backend: 'docker' });
  if (lease && (lease.run_id !== runId || canonical(lease.execution) !== canonical(expected) ||
      (lease.handle && lease.handle.run_id !== runId))) {
    throw new SandboxCleanupError(new Error('Lease identity mismatch'));
  }
  if (!stored && lease) {
    if (lease.state === 'terminal' && run?.phase === 'terminal') return;
    commitRecovery(root, undefined, lease);
  }
  if (lease?.state === 'terminal') return;
  if (recover) {
    await recover(runId);
  } else {
    if (expected.backend === 'vexelos-vm') {
      // No lease means the previous owner never entered Prepare.
      if (!lease) return;
      if (!lease.handle) throw new SandboxCleanupError(new Error('Unknown VexelOS allocation'));
    }
    const executor = selectExecutor(expected, injected);
    const result = await executor.reconcile({
      mode: 'workspace', workspace_root: root, run_ids: [runId],
      ...(lease?.handle ? { handles: [lease.handle] } : {}),
    }, signal);
    const record = result.results.find(r => r.run_id === runId);
    if (!record || record.status === 'uncertain' || record.cleaned === false ||
        (record.status === 'alive' && !record.cleaned)) {
      throw new SandboxCleanupError(new Error('Unconfirmed cleanup for ' + runId));
    }
  }
  if (lease) {
    const terminal: Lease = { ...lease, state: 'terminal', updated_at: new Date().toISOString() };
    commitRecovery(root, lease, terminal);
    persistMirror(directory, terminal);
  }
}
