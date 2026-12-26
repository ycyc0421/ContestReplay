import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { Connections } from './connections.js';
import { SandboxCleanupError } from './docker.js';
import { matchesExecution, recoverExecution, selectExecutor } from './executor/supervisor.js';
import type { ExecutorV1 } from './executor/types.js';
import { OjAccountPool, OjAccounts } from './oj-accounts.js';
import { checkRuntime, chunkGroupIdSchema, executeJob, planSchema, readJson, verifyPlan, type Plan, type PlanInputLoaders, type PlanJob } from './plan.js';
import { readRunProgress } from './progress.js';
import { canonical } from './serialization.js';
import type { PushDispatcher } from './push.js';

function vmKey(spec: Extract<PlanJob['execution'], { backend: 'vexelos-vm' }>) {
  return 'socket_path' in spec ? spec.socket_path : canonical(spec);
}

const idSchema = z.uuid();
export const MAX_BATCH_BYTES = 64 * 1024 * 1024;
const PER_QUEUED_JOB_TERMINAL_HEADROOM = 256;
export const concurrencySchema = z.number().int().min(1).max(8);
const jobSchema = z.strictObject({
  status: z.enum(['queued', 'running', 'completed', 'void', 'cancelled', 'interrupted']),
  run_id: idSchema.optional(),
  reason: z.string().optional(),
  finished_at: z.string().optional(),
});
const batchSchema = z.strictObject({
  schema_version: z.literal(1),
  id: idSchema,
  created_at: z.iso.datetime(),
  concurrency: concurrencySchema.optional(),
  chunk_group_id: chunkGroupIdSchema.optional(),
  chunk_index: z.number().int().min(1).max(1000).optional(),
  chunk_total: z.number().int().min(1).max(1000).optional(),
  plan: planSchema,
  jobs: z.array(jobSchema),
}).refine(b => b.jobs.length === b.plan.jobs.length && b.jobs.every(j => j.status !== 'running' || j.run_id))
  .refine(b => {
    const hasGroup = b.chunk_group_id !== undefined;
    const hasIndex = b.chunk_index !== undefined;
    const hasTotal = b.chunk_total !== undefined;
    if (!hasGroup && !hasIndex && !hasTotal) return true;
    return hasGroup && hasIndex && hasTotal && b.chunk_index! <= b.chunk_total!;
  }, 'chunk_group_id, chunk_index, and chunk_total must be present together with chunk_index <= chunk_total');
export type Batch = z.infer<typeof batchSchema>;
export type Execute = typeof executeJob;
export type QueueOptions = {
  store?: Connections;
  concurrency?: number;
  executor?: ExecutorV1;
  ojAccounts?: OjAccounts;
  ojPool?: OjAccountPool;
  pushDispatcher?: PushDispatcher;
  pushDrainTimeoutMs?: number;
  pushProgressThrottleMs?: number;
  execute?: Execute;
  inputLoaders?: Partial<PlanInputLoaders>;
  preflight?: (plan: Plan) => Promise<unknown>;
  recover?: (id: string) => Promise<void>;
  onJobStart?: (id: string, directory: string) => void;
};
export function workdir(value = 'runs') { return resolve(value); }
function id(value: string) { return idSchema.parse(value); }
const batchesDir = (root: string) => join(root, '.batches');
const batchFile = (root: string, batchId: string) => join(batchesDir(root), `${id(batchId)}.json`);
const batchStop = (root: string, batchId: string) => join(batchesDir(root), `${id(batchId)}.stop`);
const runStop = (root: string, runId: string) => join(batchesDir(root), `${id(runId)}.cancel`);
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function exists(path: string) {
  try { await access(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
function serializeBatchChecked(batch: Batch): string {
  const payload = JSON.stringify(batch, null, 2) + '\n';
  const queuedJobs = batch.jobs.filter(j => j.status === 'queued').length;
  const worstCaseBytes = Buffer.byteLength(payload, 'utf8') + queuedJobs * PER_QUEUED_JOB_TERMINAL_HEADROOM;
  if (worstCaseBytes > MAX_BATCH_BYTES) {
    throw new Error(`Batch exceeds maximum persisted size (${MAX_BATCH_BYTES} bytes)`);
  }
  return payload;
}
const MAX_BATCH_CACHE_ENTRIES = 4_096;
const MAX_RUN_INDEX_ROOTS = 32;
const MAX_RUN_INDEX_ENTRIES_PER_ROOT = 50_000;

interface BatchCacheEntry {
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  batch: Batch;
}

const batchFileCache = new Map<string, BatchCacheEntry>();
const runIndexByRoot = new Map<string, Map<string, string>>();

function rememberBatchCache(filePath: string, entry: BatchCacheEntry) {
  batchFileCache.delete(filePath);
  batchFileCache.set(filePath, entry);
  while (batchFileCache.size > MAX_BATCH_CACHE_ENTRIES) {
    const oldest = batchFileCache.keys().next().value;
    if (oldest === undefined) break;
    batchFileCache.delete(oldest);
  }
}

function indexBatchRuns(root: string, batch: Batch) {
  const rootKey = resolve(root);
  let index = runIndexByRoot.get(rootKey);
  if (!index) {
    index = new Map<string, string>();
    runIndexByRoot.set(rootKey, index);
    while (runIndexByRoot.size > MAX_RUN_INDEX_ROOTS) {
      const oldestRoot = runIndexByRoot.keys().next().value;
      if (oldestRoot === undefined) break;
      runIndexByRoot.delete(oldestRoot);
    }
  }
  for (const job of batch.jobs) {
    if (!job.run_id) continue;
    index.delete(job.run_id);
    index.set(job.run_id, batch.id);
    while (index.size > MAX_RUN_INDEX_ENTRIES_PER_ROOT) {
      const oldestRun = index.keys().next().value;
      if (oldestRun === undefined) break;
      index.delete(oldestRun);
    }
  }
}

async function persist(root: string, batch: Batch) {
  const payload = serializeBatchChecked(batch);
  const target = batchFile(root, batch.id);
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, payload, { flag: 'wx', mode: 0o600 });
    await rename(tmp, target);
    batchFileCache.delete(resolve(target));
    indexBatchRuns(root, batch);
  } finally { await rm(tmp, { force: true }); }
}
export async function getBatch(root: string, batchId: string) {
  const target = batchFile(root, batchId);
  const cacheKey = resolve(target);
  let info;
  try {
    info = await stat(target);
  } catch (error) {
    batchFileCache.delete(cacheKey);
    throw error;
  }
  const cached = batchFileCache.get(cacheKey);
  let batch: Batch;
  if (
    cached &&
    cached.ino === info.ino &&
    cached.mtimeMs === info.mtimeMs &&
    cached.ctimeMs === info.ctimeMs &&
    cached.size === info.size
  ) {
    // Refresh LRU position and return an isolated clone so callers can never mutate cached data.
    batchFileCache.delete(cacheKey);
    batchFileCache.set(cacheKey, cached);
    batch = structuredClone(cached.batch);
  } else {
    const parsed = batchSchema.parse(await readJson(target, MAX_BATCH_BYTES));
    if (parsed.id !== batchId) throw new Error('Batch ID does not match its file');
    rememberBatchCache(cacheKey, {
      ino: info.ino,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      size: info.size,
      batch: parsed,
    });
    indexBatchRuns(root, parsed);
    batch = structuredClone(parsed);
  }
  if (await exists(batchStop(root, batchId))) {
    for (const job of batch.jobs) if (job.status === 'queued') {
      job.status = 'cancelled'; job.reason = 'batch_stopped';
    }
  }
  return batch;
}
export async function listBatches(root: string) {
  let entries: string[];
  try { entries = await readdir(batchesDir(root)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const batchIds = entries
    .filter(entry => entry.endsWith('.json') && idSchema.safeParse(entry.slice(0, -5)).success)
    .map(entry => entry.slice(0, -5));
  const batches: Batch[] = [];
  for (let i = 0; i < batchIds.length; i += 16) {
    const chunk = batchIds.slice(i, i + 16);
    const loaded = await Promise.all(chunk.map(batchId => getBatch(root, batchId)));
    batches.push(...loaded);
  }
  return batches.sort((a, b) => {
    if (a.chunk_group_id && a.chunk_group_id === b.chunk_group_id) {
      return (a.chunk_index ?? 0) - (b.chunk_index ?? 0);
    }
    return b.created_at.localeCompare(a.created_at);
  });
}
export function summarize(batch: Batch) {
  const jobs = batch.jobs.map((job, i) => {
    const input = batch.plan.jobs[i]!;
    return {
      ...job,
      agent_id: input.agent_id,
      ...(input.agent_name ? { agent_name: input.agent_name } : {}),
      agent_revision: input.agent_revision,
      contest_id: input.contest_id,
      contest_title: input.contest_title ?? input.contest_id,
      ...(input.contest_revision ? { contest_revision: input.contest_revision } : {}),
      data_version: input.data_version,
      ...(input.protocol_preset ? { protocol_preset: input.protocol_preset } : {}),
      protocol_sha256: input.protocol_sha256 ?? batch.plan.protocol_sha256,
      harness: input.harness,
      ...(input.model_family_id ? { model_family_id: input.model_family_id } : {}),
      ...(input.speed_tier ? { speed_tier: input.speed_tier } : {}),
      ...(input.repeat_index !== undefined ? { repeat_index: input.repeat_index } : {}),
      ...(input.repeat_total !== undefined ? { repeat_total: input.repeat_total } : {}),
      ...(input.execution ? { execution: input.execution } : {}),
    };
  });
  return {
    id: batch.id,
    created_at: batch.created_at,
    ...(batch.concurrency !== undefined ? { concurrency: batch.concurrency } : {}),
    ...(batch.chunk_group_id !== undefined ? { chunk_group_id: batch.chunk_group_id } : {}),
    ...(batch.chunk_index !== undefined ? { chunk_index: batch.chunk_index } : {}),
    ...(batch.chunk_total !== undefined ? { chunk_total: batch.chunk_total } : {}),
    ...(() => {
      const executions = batch.plan.jobs.map(job => canonical(job.execution ?? { backend: 'docker' }));
      return executions.length > 0 && new Set(executions).size === 1
        ? { execution: batch.plan.jobs[0]?.execution ?? { backend: 'docker' } }
        : {};
    })(),
    jobs,
  };
}
export async function lookupRun(root: string, runId: string) {
  id(runId);
  const rootKey = resolve(root);
  const indexedBatchId = runIndexByRoot.get(rootKey)?.get(runId);
  if (indexedBatchId) {
    try {
      const batch = await getBatch(root, indexedBatchId);
      const job = batch.jobs.find(item => item.run_id === runId);
      if (job) return { job, batchId: batch.id };
    } catch {
      // Stale index entry (batch removed or unreadable); fall through to full scan.
    }
    runIndexByRoot.get(rootKey)?.delete(runId);
  }
  for (const batch of await listBatches(root)) {
    const job = batch.jobs.find(job => job.run_id === runId);
    if (job) return { job, batchId: batch.id };
  }
}
export async function requestRunCancel(root: string, runId: string) {
  const run = await lookupRun(root, runId);
  if (!run || run.job.status !== 'running') throw new Error('No active batch job with this run ID');
  await writeFile(runStop(root, runId), '', { mode: 0o600 });
}
export async function requestBatchStop(root: string, batchId: string) {
  const batch = await getBatch(root, batchId);
  if (!batch.jobs.some(j => j.status === 'running' || j.status === 'queued')) throw new Error('Batch has no unfinished jobs');
  await writeFile(batchStop(root, batchId), '', { mode: 0o600 });
}
export interface EnqueueOptions {
  concurrency?: number;
  createdAt?: string;
  chunk_group_id?: string;
  chunk_index?: number;
  chunk_total?: number;
}

export async function enqueue(root: string, plan: Plan, opts: EnqueueOptions = {}) {
  const concurrency = opts.concurrency !== undefined ? concurrencySchema.parse(opts.concurrency) : undefined;
  const parsedPlan = planSchema.parse(plan);
  const batch: Batch = batchSchema.parse({
    schema_version: 1,
    id: randomUUID(),
    created_at: opts.createdAt ?? new Date().toISOString(),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(opts.chunk_group_id !== undefined ? { chunk_group_id: opts.chunk_group_id } : {}),
    ...(opts.chunk_index !== undefined ? { chunk_index: opts.chunk_index } : {}),
    ...(opts.chunk_total !== undefined ? { chunk_total: opts.chunk_total } : {}),
    plan: parsedPlan,
    jobs: parsedPlan.jobs.map(() => ({ status: 'queued' })),
  });
  // Validate worst-case serialized size BEFORE touching .batches/ so unreadable batches can never be published.
  serializeBatchChecked(batch);
  await mkdir(batchesDir(root), { recursive: true, mode: 0o700 });
  await persist(root, batch);
  return batch;
}

export async function enqueueChunked(
  root: string,
  plans: readonly Plan[],
  opts: { concurrency?: number; chunk_group_id?: string } = {},
): Promise<{ chunk_group_id: string; batches: Batch[] }> {
  if (!Array.isArray(plans) || plans.length === 0) {
    throw new Error('Expected at least one plan to enqueue');
  }
  if (plans.length > 1000) {
    throw new Error('Maximum 1000 chunks per chunked batch group');
  }
  const concurrency = opts.concurrency !== undefined ? concurrencySchema.parse(opts.concurrency) : undefined;
  const chunkGroupId = opts.chunk_group_id
    ? chunkGroupIdSchema.parse(opts.chunk_group_id)
    : `chk_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const createdAt = new Date().toISOString();
  const total = plans.length;
  const prepared: Batch[] = plans.map((rawPlan, idx) => {
    const parsedPlan = planSchema.parse(rawPlan);
    const batch = batchSchema.parse({
      schema_version: 1,
      id: randomUUID(),
      created_at: createdAt,
      ...(concurrency !== undefined ? { concurrency } : {}),
      chunk_group_id: chunkGroupId,
      chunk_index: idx + 1,
      chunk_total: total,
      plan: parsedPlan,
      jobs: parsedPlan.jobs.map(() => ({ status: 'queued' })),
    });
    // Pre-validate serialized size of every chunk BEFORE writing any file.
    serializeBatchChecked(batch);
    return batch;
  });

  await mkdir(batchesDir(root), { recursive: true, mode: 0o700 });
  const written: Batch[] = [];
  try {
    for (const batch of prepared) {
      await persist(root, batch);
      written.push(batch);
    }
  } catch (error) {
    for (const batch of written) {
      await rm(batchFile(root, batch.id), { force: true }).catch(() => {});
    }
    throw error;
  }
  return { chunk_group_id: chunkGroupId, batches: written };
}

// Lock the actual open file description in the child, then keep the parent's
// copy of the fd open. Linux releases it even when the owner is killed.
async function lock(root: string) {
  await mkdir(batchesDir(root), { recursive: true, mode: 0o700 });
  const fd = openSync(join(batchesDir(root), '.executor.lock'), 'a', 0o600);
  try {
    const result = spawnSync('flock', ['-n', '-E', '75', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (result.status === 75) throw new Error('Another batch executor owns this workspace');
    if (result.error || result.status !== 0) throw new Error('Local queue requires Linux flock (util-linux)');
  } catch (error) { closeSync(fd); throw error; }
  return () => closeSync(fd);
}

export async function dispatch(root: string, batchId: string, signal: AbortSignal, options: QueueOptions = {}) {
  id(batchId);
  const dispatchStartMs = Date.now();
  const release = await lock(root);
  let persistQueue = Promise.resolve();
  try {
    // A running job left by a previous lock owner was interrupted, not queued.
    // Reconcile and confirm sandbox cleanup before allowing any new job to launch in this workspace.
    const staleBatches = await listBatches(root);
    const staleJobs: Array<{ batch: Batch; index: number; job: Batch['jobs'][number] }> = [];
    for (const stale of staleBatches) {
      for (const [index, job] of stale.jobs.entries()) {
        if (job.status === 'running' && job.run_id) {
          staleJobs.push({ batch: stale, job, index });
        }
      }
    }
    if (staleJobs.length > 0) {
      if (options.recover) {
        for (const { job } of staleJobs) {
          await options.recover(job.run_id!);
        }
      } else {
        for (const { batch, job, index } of staleJobs) {
          const spec = batch.plan.jobs[index]!.execution;
          const injected = options.executor && matchesExecution(spec, options.executor) ? options.executor : undefined;
          await recoverExecution(root, job.run_id!, spec, signal, injected);
        }
      }
      const changedBatches = new Set<Batch>();
      for (const { batch: stale, job } of staleJobs) {
        if (await exists(runStop(root, job.run_id!)) || await exists(batchStop(root, stale.id))) {
          job.status = 'cancelled'; job.reason = 'cancelled';
        } else { job.status = 'interrupted'; job.reason = 'executor_lost'; }
        job.finished_at ??= new Date().toISOString();
        changedBatches.add(stale);
      }
      for (const stale of changedBatches) {
        await persist(root, stale);
      }
    }
    const batch = await getBatch(root, batchId);
    const concurrency = concurrencySchema.parse(options.concurrency ?? batch.concurrency ?? 1);
    const executors = new Map<string, ExecutorV1>();
    for (const job of batch.plan.jobs) {
      const spec = job.execution;
      if (spec?.backend !== 'vexelos-vm') continue;
      if ('socket_path' in spec && spec.topology === 'vm_1to1' && concurrency > 1) throw new Error('Dedicated VM requires concurrency 1');
      const key = vmKey(spec);
      executors.set(key, selectExecutor(spec, executors.get(key) ?? options.executor));
    }
    if (options.concurrency !== undefined && batch.concurrency !== concurrency) {
      batch.concurrency = concurrency;
    }

    // Serialize all in-memory batch mutations and batch.json writes so concurrent
    // workers never observe transient mutations or overwrite each other on disk.
    const persistLocked = (mutate?: () => boolean | void) => {
      const next = persistQueue.then(() => {
        const shouldWrite = mutate ? mutate() !== false : true;
        if (!shouldWrite) return;
        return persist(root, batch);
      });
      persistQueue = next.then(() => {}, () => {});
      return next;
    };

    const ojAccounts = options.ojAccounts ?? new OjAccounts();
    const ojPool = options.ojPool ?? new OjAccountPool(ojAccounts);

    const preflight = options.preflight ?? (async (plan: Plan) => {
      await checkRuntime(plan);
      await verifyPlan(plan, true, options.store, ojAccounts, options.inputLoaders);
    });
    const cancelPending = async () => {
      if (!await exists(batchStop(root, batchId))) return false;
      await persistLocked(() => {
        let changed = false;
        const nowIso = new Date().toISOString();
        for (const job of batch.jobs) {
          if (job.status === 'queued') {
            job.status = 'cancelled';
            job.reason = 'batch_stopped';
            job.finished_at = nowIso;
            changed = true;
          }
        }
        return changed;
      });
      return true;
    };
    if (await cancelPending() || signal.aborted || !batch.jobs.some(j => j.status === 'queued')) return batch;
    await preflight({ ...batch.plan, jobs: batch.plan.jobs.filter((_job, i) => batch.jobs[i]?.status === 'queued') });

    const pushDrain = new AbortController();
    const pushSignal = AbortSignal.any([signal, pushDrain.signal]);
    const pendingPushes: Promise<unknown>[] = [];
    const progressThrottleMs = Math.max(0, Math.floor(options.pushProgressThrottleMs ?? 5_000));
    const fireRunProgressPush = (
      planJob: PlanJob,
      runId: string,
      progress: Awaited<ReturnType<typeof readRunProgress>>,
      onDone: () => void,
    ) => {
      const dispatcher = options.pushDispatcher;
      if (!dispatcher || pushSignal.aborted) {
        onDone();
        return;
      }
      const validProblemIds = !progress.problem_breakdown_unavailable
        ? progress.problems.map(p => p.id)
        : undefined;
      const task = dispatcher
        .deliver(
          'run.progress',
          {
            run_id: runId,
            status: progress.status,
            ...(progress.reason ? { reason: progress.reason } : {}),
            agent_id: progress.agent_id || planJob.agent_id,
            ...(progress.agent_name || planJob.agent_name
              ? { agent_name: progress.agent_name ?? planJob.agent_name }
              : {}),
            contest_id: progress.contest_id || planJob.contest_id,
            ...(progress.contest_title ? { contest_title: progress.contest_title } : {}),
            data_version: progress.data_version ?? planJob.data_version,
            ...(progress.scoring_mode ? { scoring_mode: progress.scoring_mode } : {}),
            ...(progress.started_at ? { started_at: progress.started_at } : {}),
            elapsed_ms: progress.elapsed_ms,
            time_limit_ms: progress.time_limit_ms,
            remaining_ms: progress.remaining_ms,
            submissions_used: progress.submissions_used,
            max_submissions: progress.max_submissions,
            model_turns: progress.model_turns,
            last_activity_ms: progress.last_activity_ms,
            ...(progress.last_activity_type ? { last_activity_type: progress.last_activity_type } : {}),
            score: progress.score,
            max_score: progress.max_score,
            solved_count: progress.solved_count,
            problem_count: progress.problem_count,
            ...(progress.problem_breakdown_unavailable ? { problem_breakdown_unavailable: true } : {}),
            ...(validProblemIds ? { problems: progress.problems, recent_activity: progress.recent_activity } : {}),
            telemetry: progress.telemetry,
            timestamp: new Date().toISOString(),
          },
          { signal: pushSignal, ...(validProblemIds ? { validProblemIds } : {}) },
        )
        .catch(() => {
          // Push delivery failures must never fail or block runs.
        })
        .finally(onDone);
      pendingPushes.push(task);
    };
    const fireRunPush = (
      planJob: PlanJob,
      status: Batch['jobs'][number]['status'],
      reason: string | undefined,
      runId: string,
    ) => {
      const dispatcher = options.pushDispatcher;
      if (!dispatcher || pushSignal.aborted) return;
      if (status !== 'completed' && status !== 'void' && status !== 'cancelled' && status !== 'interrupted') return;
      const task = (async () => {
        const progress = await readRunProgress(root, runId).catch(() => undefined);
        if (pushSignal.aborted) return;
        await dispatcher.deliver(
          'run.completed',
          {
            run_id: runId,
            contest_id: planJob.contest_id,
            ...(progress?.contest_title ? { contest_title: progress.contest_title } : {}),
            data_version: planJob.data_version,
            agent_id: planJob.agent_id,
            ...(planJob.agent_name ? { agent_name: planJob.agent_name } : {}),
            agent_revision: planJob.agent_revision,
            status,
            ...(reason ? { reason } : {}),
            ...(progress ? {
              score: status === 'completed' ? progress.score : null,
              max_score: progress.max_score,
              solved_count: progress.solved_count,
              problem_count: progress.problem_count,
              elapsed_ms: progress.elapsed_ms,
              submissions_used: progress.submissions_used,
            } : {}),
            timestamp: new Date().toISOString(),
          },
          { signal: pushSignal },
        );
      })().catch(() => {
        // Push delivery failures must never fail or block runs.
      });
      pendingPushes.push(task);
    };

    const queuedIndices = batch.jobs.map((j, idx) => (j.status === 'queued' ? idx : -1)).filter(idx => idx >= 0);
    let cursor = 0;
    let fatalCleanupError: Error | undefined;
    let fatalMonitorError: Error | undefined;
    let fatalWorkerError: Error | undefined;
    let stopDispatching = false;
    const workerAbort = new AbortController();

    const worker = async () => {
      try {
        while (true) {
          if (stopDispatching || fatalCleanupError || fatalMonitorError || fatalWorkerError || signal.aborted) break;
          if (await exists(batchStop(root, batchId))) {
            stopDispatching = true;
            break;
          }
          // Recheck admission gate after awaiting filesystem check.
          if (stopDispatching || fatalCleanupError || fatalMonitorError || fatalWorkerError || signal.aborted) break;
          const i = queuedIndices[cursor++];
          if (i === undefined) break;
          const job = batch.jobs[i]!;
          if (job.status !== 'queued') continue;
          const planJob = batch.plan.jobs[i]!;

          const runId = randomUUID();
          await persistLocked(() => {
            job.run_id = runId;
            job.status = 'running';
          });
          options.onJobStart?.(runId, join(root, runId));

          const abort = new AbortController();
          const subscribed = AbortSignal.any([signal, workerAbort.signal, abort.signal]);
          const stopped = async () => await exists(runStop(root, runId)) || await exists(batchStop(root, batchId));
          const watchProgress = options.pushDispatcher
            ? await options.pushDispatcher.hasSubscribers('run.progress').catch(() => false)
            : false;
          let lastProgressKey = '';
          let lastProgressSentAt = 0;
          let progressPushInFlight = false;
          let done = false;
          let monitorError: unknown;
          const monitor = (async () => {
            try {
              while (!done && !subscribed.aborted) {
                if (await stopped()) { abort.abort(); break; }
                if (
                  watchProgress &&
                  !pushSignal.aborted &&
                  !progressPushInFlight &&
                  (lastProgressSentAt === 0 || Date.now() - lastProgressSentAt >= progressThrottleMs)
                ) {
                  const progress = await readRunProgress(root, runId, { maxActivity: 20 }).catch(() => undefined);
                  if (
                    progress &&
                    progress.status === 'running' &&
                    (progress.submissions_used > 0 ||
                      progress.solved_count > 0 ||
                      progress.last_activity_type === 'submission_received' ||
                      progress.last_activity_type === 'submission_judged')
                  ) {
                    const progressKey = `${progress.submissions_used}:${progress.solved_count}:${progress.score}:${progress.problems.map(p => `${p.id}=${p.status}:${p.attempts}:${p.best_score}`).join(',')}`;
                    if (progressKey !== lastProgressKey) {
                      lastProgressKey = progressKey;
                      lastProgressSentAt = Date.now();
                      progressPushInFlight = true;
                      fireRunProgressPush(planJob, runId, progress, () => {
                        progressPushInFlight = false;
                      });
                    }
                  }
                }
                await sleep(150);
              }
            } catch (error) { monitorError = error; abort.abort(); }
          })();

          let cleanupFailed = false;
          let nextStatus: Batch['jobs'][number]['status'] = 'void';
          let nextReason: string | undefined = 'runner_error';
          try {
            const result = await (options.execute ?? executeJob)(batch.plan, planJob, {
              out: root,
              runId,
              signal: subscribed,
              executor: planJob.execution?.backend === 'vexelos-vm'
                ? executors.get(vmKey(planJob.execution)) : options.executor,
              store: options.store,
              ojAccounts,
              ojPool,
              loadInputs: options.inputLoaders?.loadInputs,
            });
            cleanupFailed = result.reason === 'sandbox_cleanup_failed';
            if (cleanupFailed) {
              // Immediately close admissions BEFORE awaiting monitor so no sibling can launch another job.
              stopDispatching = true;
              fatalCleanupError ??= new Error(`Could not confirm cleanup for ${runId}; resume the batch after sandbox recovery`);
              nextStatus = 'running';
              nextReason = result.reason;
            } else {
              nextStatus = result.status;
              nextReason = result.reason;
            }
          } catch (error) {
            if (error instanceof SandboxCleanupError) {
              stopDispatching = true;
              cleanupFailed = true;
              fatalCleanupError ??= error;
              nextReason = 'sandbox_cleanup_failed';
            } else {
              nextStatus = 'void';
              nextReason = 'runner_error';
            }
          } finally {
            done = true;
            await monitor;
          }

          if (cleanupFailed) {
            // Keep the job marked running in memory and on disk at all times so recovery cleans up the sandbox.
            await persistLocked(() => {
              job.status = 'running';
              job.reason = nextReason;
            });
            break;
          }

          if (monitorError) {
            nextStatus = 'void';
            nextReason = 'queue_monitor_error';
            stopDispatching = true;
            fatalMonitorError ??= new Error('Could not monitor cancellation requests');
          } else if (nextStatus !== 'completed') {
            if (await stopped()) {
              nextStatus = 'cancelled';
              nextReason = 'cancelled';
            } else if (signal.aborted || workerAbort.signal.aborted) {
              nextStatus = 'interrupted';
              nextReason = 'executor_stopped';
            }
          }

          const finishedAt = nextStatus !== 'running'
            ? new Date().toISOString()
            : undefined;
          await persistLocked(() => {
            job.status = nextStatus;
            job.reason = nextReason;
            if (finishedAt) job.finished_at = finishedAt;
          });

          if (monitorError) break;
          fireRunPush(planJob, nextStatus, nextReason, runId);
        }
      } catch (error) {
        stopDispatching = true;
        fatalWorkerError ??= error instanceof Error ? error : new Error(String(error));
        workerAbort.abort(fatalWorkerError);
      }
    };

    const workerCount = Math.min(concurrency, queuedIndices.length);
    const settled = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
    for (const outcome of settled) {
      if (outcome.status === 'rejected') {
        fatalWorkerError ??= outcome.reason instanceof Error ? outcome.reason : new Error(String(outcome.reason));
      }
    }

    if (!fatalWorkerError) {
      await cancelPending().catch(error => {
        fatalWorkerError ??= error instanceof Error ? error : new Error(String(error));
      });
    }

    await persistQueue;

    if (options.pushDispatcher && !fatalCleanupError && !fatalMonitorError && !fatalWorkerError && !pushSignal.aborted) {
      const counts = { completed: 0, void: 0, cancelled: 0, interrupted: 0, queued: 0, running: 0 };
      for (const j of batch.jobs) counts[j.status]++;
      // Emit batch.completed ONLY when the batch is actually terminal (no queued or running jobs left).
      if (counts.queued === 0 && counts.running === 0) {
        const batchStatus = counts.cancelled > 0 || counts.interrupted > 0
          ? 'stopped'
          : counts.void === batch.jobs.length
            ? 'failed'
            : counts.completed === batch.jobs.length
              ? 'completed'
              : 'partial';
        pendingPushes.push(
          options.pushDispatcher.deliver(
            'batch.completed',
            {
              batch_id: batch.id,
              status: batchStatus,
              total: batch.jobs.length,
              completed: counts.completed,
              void: counts.void,
              cancelled: counts.cancelled,
              interrupted: counts.interrupted,
              duration_ms: Math.max(0, Date.now() - dispatchStartMs),
              ...(batch.jobs.length <= 1000 ? {
                jobs: batch.jobs.map((j, idx) => {
                  const p = batch.plan.jobs[idx]!;
                  return {
                    ...(j.run_id ? { run_id: j.run_id } : {}),
                    agent_id: p.agent_id,
                    ...(p.agent_name ? { agent_name: p.agent_name } : {}),
                    contest_id: p.contest_id,
                    data_version: p.data_version,
                    status: j.status,
                    ...(j.reason ? { reason: j.reason } : {}),
                  };
                }),
              } : {}),
              timestamp: new Date().toISOString(),
            },
            { signal: pushSignal },
          ).catch(() => {
            // Never fail dispatch on webhook delivery error.
          }),
        );
      }
    }

    if (pendingPushes.length) {
      const drainTimeoutMs = Math.max(50, Math.min(15_000, Math.floor(options.pushDrainTimeoutMs ?? 5_000)));
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      let onSignalAbort: (() => void) | undefined;
      const drainLimit = new Promise<void>(resolveDrain => {
        const finish = () => {
          pushDrain.abort();
          resolveDrain();
        };
        onSignalAbort = finish;
        if (signal.aborted) {
          finish();
          return;
        }
        drainTimer = setTimeout(finish, drainTimeoutMs);
        drainTimer.unref();
        signal.addEventListener('abort', finish, { once: true });
      });
      try {
        await Promise.race([Promise.allSettled(pendingPushes), drainLimit]);
      } finally {
        if (drainTimer) clearTimeout(drainTimer);
        if (onSignalAbort) signal.removeEventListener('abort', onSignalAbort);
      }
    }

    if (fatalCleanupError) throw fatalCleanupError;
    if (fatalMonitorError) throw fatalMonitorError;
    if (fatalWorkerError) throw fatalWorkerError;
    return batch;
  } finally {
    await persistQueue.catch(() => {});
    release();
  }
}

export async function readRunLog(root: string, runId: string, stream: 'stdout' | 'stderr') {
  id(runId);
  try { return await readFile(join(root, runId, `agent.${stream}.log`), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
}
