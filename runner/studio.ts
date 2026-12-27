import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { realpath, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { FieldError } from './agent-manifest.js';
import { saveAgent } from './author.js';
import { coverageRerunRequestSchema } from './automation.js';
import { importCodeforces } from './codeforces.js';
import { Connections } from './connections.js';
import { OjAccounts, type previewContest as defaultPreviewContest, type probeOjAccountSession as defaultProbeOjAccount } from './judges/index.js';
import { chunkGroupIdSchema, executeJob, makeChunkedPlans, planSchema, type Plan } from './plan.js';
import {
  buildGhostRace,
  buildRunReplay,
  readRunFinishedAt,
  readRunLogSlice,
  readRunProgress,
  scoringModeSchema,
  summarizeCompletedRun,
  summarizeLiveRun,
  type RunProgress,
} from './progress.js';
import { protocolDigestForPreset } from './protocol.js';
import {
  createPushTargetSchema,
  patchPushTargetSchema,
  PushDispatcher,
  PushTargetError,
  pushTargetId,
  PushTargets,
  rotatePushTargetSchema,
} from './push.js';
import {
  concurrencySchema,
  dispatch,
  enqueue,
  enqueueChunked,
  getBatch,
  listBatches,
  lookupRun,
  readRunLog,
  requestBatchStop,
  requestRunCancel,
  summarize,
  type QueueOptions,
} from './queue.js';
import { exportBatch, exportRun, rankResults, resultBundle, type Result } from './results.js';
import { WorkspaceIndex } from './sqlite-index.js';
import {
  loadStudioContest,
  outputPath,
  resolveStudioContestFromParsed,
  sanitizeStudioIssue,
  withWorkspaceLock,
} from './contest-author.js';
import { configError, configRoute, isConfigRoute, loadStudioAgent } from './studio-config-api.js';
import { coverageResponseSchema, type CoverageCell } from './studio-contract.js';
import { serveStudioStatic, studioCsp } from './studio-static.js';

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function body(req: IncomingMessage, limit = 64 * 1024) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new HttpError(415, 'Expected application/json');
  if (Number(req.headers['content-length'] ?? 0) > limit) throw new HttpError(413, 'Request too large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, 'Request too large');
    chunks.push(chunk as Buffer);
  }
  let data: unknown;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'Invalid JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'Expected JSON object');
  return data as Record<string, unknown>;
}

function reply(res: ServerResponse, status: number, content: string, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': studioCsp,
    'Referrer-Policy': 'no-referrer',
  });
  res.end(content);
}

const MAX_SSE_CONNECTIONS = 64;
const DEFAULT_SSE_DRAIN_TIMEOUT_MS = 15_000;
const TERMINAL_JOB_STATUSES = new Set(['completed', 'void', 'cancelled', 'interrupted']);
type OmittedRunReason = 'missing_run_file' | 'invalid_run_metadata' | 'invalid_event_log' | 'export_failed';

export interface SseWritable {
  destroyed: boolean;
  writableEnded: boolean;
  write(chunk: string): boolean;
  end(): void;
  once(event: 'drain', listener: () => void): unknown;
  off(event: 'drain', listener: () => void): unknown;
}

export function createSseWriter(
  res: SseWritable,
  opts: { drainTimeoutMs?: number; onClose: () => void },
) {
  const drainTimeoutMs = Math.max(20, Math.min(60_000, Math.floor(opts.drainTimeoutMs ?? DEFAULT_SSE_DRAIN_TIMEOUT_MS)));
  let closed = false;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let waitingForDrain = false;
  let pendingChunk: string | undefined;
  let closeAfterFlush = false;

  const clearDrainTimer = () => {
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    clearDrainTimer();
    waitingForDrain = false;
    pendingChunk = undefined;
    closeAfterFlush = false;
    res.off('drain', onDrain);
    opts.onClose();
  };

  const onDrain = () => {
    clearDrainTimer();
    if (closed || res.destroyed || res.writableEnded) return;
    waitingForDrain = false;
    while (!closed && !waitingForDrain && pendingChunk !== undefined) {
      const nextChunk = pendingChunk;
      const shouldClose = closeAfterFlush;
      pendingChunk = undefined;
      closeAfterFlush = false;
      write(nextChunk, shouldClose);
    }
    if (!closed && !waitingForDrain && closeAfterFlush) {
      close();
    }
  };

  const write = (chunk: string, isTerminal = false): boolean => {
    if (closed || res.destroyed || res.writableEnded) return false;
    if (waitingForDrain) {
      if (chunk !== ': ping\n\n' || pendingChunk === undefined) {
        pendingChunk = chunk;
      }
      if (isTerminal) closeAfterFlush = true;
      return true;
    }
    try {
      const ok = res.write(chunk);
      if (!ok) {
        waitingForDrain = true;
        if (isTerminal) closeAfterFlush = true;
        clearDrainTimer();
        drainTimer = setTimeout(close, drainTimeoutMs);
        drainTimer.unref();
        res.once('drain', onDrain);
      } else if (isTerminal) {
        close();
      }
      return true;
    } catch {
      close();
      return false;
    }
  };

  const finishWhenFlushed = () => {
    if (closed) return;
    if (waitingForDrain) closeAfterFlush = true;
    else close();
  };

  return { write, finishWhenFlushed, close, isWaitingForDrain: () => waitingForDrain };
}

function isMissingError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function parseUuidParam(raw: string, label: string): string {
  const parsed = z.uuid().safeParse(raw);
  if (!parsed.success) throw new HttpError(400, `Invalid ${label}`);
  return parsed.data;
}

function classifyOmittedReason(error: unknown): OmittedRunReason {
  if (isMissingError(error)) return 'missing_run_file';
  if (error instanceof z.ZodError) return 'invalid_run_metadata';
  if (error instanceof SyntaxError) {
    return error.stack?.includes('readJson') ? 'invalid_run_metadata' : 'invalid_event_log';
  }
  if (error instanceof Error) {
    if (error.message === 'Run ID mismatch' || /^Invalid JSON:/i.test(error.message)) {
      return 'invalid_run_metadata';
    }
    if (error.message === 'Invalid run event sequence' || /^Run .+ did not complete$/.test(error.message)) {
      return 'invalid_event_log';
    }
  }
  return 'export_failed';
}

const raceRequestSchema = z.strictObject({
  run_ids: z.array(z.uuid()).min(1).max(8),
  scoring_mode: scoringModeSchema.optional(),
  sample_step_ms: z.number().int().positive().max(3_600_000).optional(),
});

const MAX_STUDIO_RUN_CACHE_ENTRIES = 16_384;

interface RunStatSignature {
  runKey: string;
  eventsKey: string;
}

interface CachedProgressSummary {
  runKey: string;
  eventsKey: string;
  progress: RunProgress;
}

interface CachedFinishedAt {
  runKey: string;
  finishedAt: string | undefined;
}

interface CachedExportedRun {
  runKey: string;
  eventsKey: string;
  result: Result;
}

const runProgressSummaryCache = new Map<string, CachedProgressSummary>();
const runFinishedAtCache = new Map<string, CachedFinishedAt>();
const exportedRunCache = new Map<string, CachedExportedRun>();

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_STUDIO_RUN_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function statFileSig(filePath: string): Promise<string | undefined> {
  try {
    const info = await stat(filePath);
    return `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
    return undefined;
  }
}

async function statRunSignature(root: string, runId: string): Promise<RunStatSignature | undefined> {
  const runDir = join(root, runId);
  const [runKey, eventsKey] = await Promise.all([
    statFileSig(join(runDir, 'run.json')),
    statFileSig(join(runDir, 'events.jsonl')),
  ]);
  if (!runKey || runKey === 'missing' || !eventsKey) return undefined;
  return { runKey, eventsKey };
}

async function readRunProgressSummaryCached(root: string, runId: string): Promise<RunProgress> {
  const cacheKey = `${resolve(root)}\0${runId}`;
  const sig = await statRunSignature(root, runId);
  if (sig) {
    const cached = runProgressSummaryCache.get(cacheKey);
    if (cached && cached.runKey === sig.runKey && cached.eventsKey === sig.eventsKey) {
      runProgressSummaryCache.delete(cacheKey);
      runProgressSummaryCache.set(cacheKey, cached);
      const base = cached.progress;
      if (base.status === 'running' && base.started_at) {
        const startedEpoch = Date.parse(base.started_at);
        if (Number.isFinite(startedEpoch)) {
          const wallElapsed = Math.max(0, Math.floor(Date.now() - startedEpoch));
          const elapsed_ms = Math.max(base.elapsed_ms, Math.min(base.time_limit_ms, wallElapsed));
          return { ...base, elapsed_ms, remaining_ms: Math.max(0, base.time_limit_ms - elapsed_ms) };
        }
      }
      return base;
    }
  }
  const progress = await readRunProgress(root, runId, { maxActivity: 0 });
  if (sig) {
    setBoundedCache(runProgressSummaryCache, cacheKey, { runKey: sig.runKey, eventsKey: sig.eventsKey, progress });
  }
  return progress;
}

async function readRunFinishedAtCached(root: string, runId: string): Promise<string | undefined> {
  const cacheKey = `${resolve(root)}\0${runId}`;
  const runKey = await statFileSig(join(root, runId, 'run.json'));
  if (runKey && runKey !== 'missing') {
    const cached = runFinishedAtCache.get(cacheKey);
    if (cached && cached.runKey === runKey) {
      runFinishedAtCache.delete(cacheKey);
      runFinishedAtCache.set(cacheKey, cached);
      return cached.finishedAt;
    }
  }
  const finishedAt = await readRunFinishedAt(root, runId);
  if (runKey && runKey !== 'missing') {
    setBoundedCache(runFinishedAtCache, cacheKey, { runKey, finishedAt });
  }
  return finishedAt;
}

async function exportRunCached(root: string, runId: string): Promise<Result> {
  const cacheKey = `${resolve(root)}\0${runId}`;
  const sig = await statRunSignature(root, runId);
  if (sig) {
    const cached = exportedRunCache.get(cacheKey);
    if (cached && cached.runKey === sig.runKey && cached.eventsKey === sig.eventsKey) {
      exportedRunCache.delete(cacheKey);
      exportedRunCache.set(cacheKey, cached);
      return cached.result;
    }
  }
  const result = await exportRun(root, runId);
  if (sig) {
    setBoundedCache(exportedRunCache, cacheKey, { runKey: sig.runKey, eventsKey: sig.eventsKey, result });
  }
  return result;
}

export interface StartStudioOptions {
  base?: string;
  getImage?: NonNullable<Parameters<typeof makeChunkedPlans>[2]>['getImage'];
  queue?: QueueOptions;
  store?: Connections;
  ojAccounts?: OjAccounts;
  pushTargets?: PushTargets;
  pushDispatcher?: PushDispatcher;
  previewContest?: typeof defaultPreviewContest;
  probeOjAccount?: typeof defaultProbeOjAccount;
  ssePollMs?: number;
  sseDrainTimeoutMs?: number;
}

export async function startStudio(root: string, port = 0, opts: StartStudioOptions = {}) {
  const requestedBase = resolve(opts.base ?? process.cwd());
  // Canonicalize once before makePlan resolves relative entries, so a symlinked workspace
  // never turns a valid relative manifest into an absolute alias the Studio loader rejects.
  const base = await realpath(requestedBase).catch(() => requestedBase);
  const store = opts.store ?? new Connections();
  const ojAccounts = opts.ojAccounts ?? opts.queue?.ojAccounts ?? new OjAccounts();
  const pushTargets = opts.pushTargets ?? new PushTargets();
  const pushDispatcher = opts.pushDispatcher ?? opts.queue?.pushDispatcher ?? new PushDispatcher(pushTargets);
  const ssePollMs = Math.max(50, Math.min(5_000, Math.floor(opts.ssePollMs ?? 750)));
  const sseDrainTimeoutMs = Math.max(50, Math.min(60_000, Math.floor(opts.sseDrainTimeoutMs ?? DEFAULT_SSE_DRAIN_TIMEOUT_MS)));
  type StoredPlanEntry =
    | { chunked: false; plan: Plan }
    | { chunked: true; chunk_group_id: string; plans: Plan[] };
  const plans = new Map<string, StoredPlanEntry>();
  const control = new AbortController();
  const sseResponses = new Set<ServerResponse>();
  let worker: Promise<unknown> | undefined;
  let lastError: string | null = null;
  let host = '';
  const json = (res: ServerResponse, data: unknown, status = 200) => reply(res, status, JSON.stringify(data));

  const serializePlanJobs = (plan: Plan) =>
    plan.jobs.map(({
      agent_id, agent_name, agent_revision, contest_id, contest_title, contest_revision,
      data_version, protocol_preset, protocol_sha256, speed_tier, repeat_index, repeat_total,
      execution, image,
    }) => ({
      image,
      agent_id,
      ...(agent_name ? { agent_name } : {}),
      agent_revision,
      contest_id,
      contest_title: contest_title ?? contest_id,
      ...(contest_revision ? { contest_revision } : {}),
      data_version,
      ...(protocol_preset ? { protocol_preset } : {}),
      protocol_sha256: protocol_sha256 ?? plan.protocol_sha256,
      ...(speed_tier ? { speed_tier } : {}),
      ...(repeat_index !== undefined ? { repeat_index } : {}),
      ...(repeat_total !== undefined ? { repeat_total } : {}),
      ...(execution ? { execution } : {}),
    }));

  const storePlanEntry = (entry: StoredPlanEntry): string => {
    while (plans.size >= 8) plans.delete(plans.keys().next().value!);
    const token = randomUUID();
    plans.set(token, entry);
    return token;
  };

  const launchSequence = async (start: () => Promise<string[]>, concurrency?: number): Promise<string[]> => {
    if (worker || control.signal.aborted) throw new HttpError(409, 'Studio is already running a batch or shutting down');
    lastError = null;
    const idsPromise = start();
    const loadStudioInputs = async (contestFile: string, agentFile: string, inputStore?: Connections) => ({
      ...await loadStudioContest(root, base, contestFile),
      ...((await loadStudioAgent(base, root, agentFile, inputStore ?? store)).loaded),
    });
    const inputLoaders = {
      loadAgent: async (file: string, inputStore?: Connections) =>
        (await loadStudioAgent(base, root, file, inputStore ?? store)).loaded,
      loadContest: (file: string) => loadStudioContest(root, base, file),
      loadInputs: loadStudioInputs,
    };
    const task = idsPromise.then(async batchIds => {
      for (const batchId of batchIds) {
        if (control.signal.aborted) break;
        await dispatch(root, batchId, control.signal, {
          ...opts.queue,
          store,
          ojAccounts,
          pushDispatcher,
          inputLoaders,
          execute: opts.queue?.execute ?? ((plan, job, jobOpts) => executeJob(plan, job, { ...jobOpts, loadInputs: loadStudioInputs })),
          ...(concurrency !== undefined ? { concurrency } : {}),
        });
      }
    });
    worker = task.catch(error => { lastError = error instanceof Error ? error.message : 'Batch failed'; })
      .finally(() => { worker = undefined; });
    return idsPromise;
  };

  const launch = async (start: () => Promise<string>, concurrency?: number) => {
    const ids = await launchSequence(async () => [await start()], concurrency);
    return ids[0]!;
  };

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    void (async () => {
      if (req.headers.host !== host) throw new HttpError(403, 'Invalid host');
      const origin = req.headers.origin;
      if ((origin && origin !== `http://${host}`) || req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'Invalid origin');
      if (
        ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method ?? '') &&
        (origin !== `http://${host}` || req.headers['x-cr-studio'] !== '1')
      ) {
        throw new HttpError(403, 'Same-origin Studio requests only');
      }
      const url = new URL(req.url ?? '/', 'http://' + host);
      const path = url.pathname;

      if (req.method === 'GET' && path !== '/api' && !path.startsWith('/api/') && await serveStudioStatic(path, res)) return;

      if (isConfigRoute(path)) {
        try {
          const result = await configRoute(
            path,
            req,
            {
              root,
              base,
              store,
              ojAccounts,
              signal: control.signal,
              getImage: opts.getImage,
              previewContest: opts.previewContest,
              probeOjAccount: opts.probeOjAccount,
            },
            () => body(
              req,
              path === '/api/preflight'
                ? 8 * 1024 * 1024
                : path === '/api/matrix'
                  ? 4 * 1024 * 1024
                  : 512 * 1024,
            ),
          );
          return json(res, result.data, result.status);
        } catch (error) {
          if (error instanceof HttpError) return json(res, { error: error.message, issues: [] }, error.status);
          const { status, ...failure } = configError(error);
          return json(res, path === '/api/agents/validate' ? { valid: false, ...failure, warnings: [] } : failure, status);
        }
      }

      // Push targets & deliveries
      const pushMatch = path.match(/^\/api\/push-targets(?:\/([^/]+)(\/rotate|\/test)?)?$/);
      if (pushMatch) {
        try {
          if (!pushMatch[1]) {
            if (req.method === 'GET') return json(res, { targets: await pushTargets.list() });
            if (req.method === 'POST') {
              const created = await pushTargets.create(createPushTargetSchema.parse(await body(req)));
              return json(res, created, 201);
            }
          } else {
            const targetId = pushTargetId.parse(pushMatch[1]);
            if (pushMatch[2] === '/rotate' && req.method === 'POST') {
              const rotated = await pushTargets.rotate(targetId, rotatePushTargetSchema.parse(await body(req)));
              return json(res, rotated);
            }
            if (pushMatch[2] === '/test' && req.method === 'POST') {
              if (req.headers['content-type']?.split(';')[0] === 'application/json') {
                await body(req);
              }
              const delivery = await pushDispatcher.testTarget(targetId);
              return json(res, delivery);
            }
            if (!pushMatch[2]) {
              if (req.method === 'PATCH') {
                const updated = await pushTargets.patch(targetId, patchPushTargetSchema.parse(await body(req)));
                return json(res, updated);
              }
              if (req.method === 'DELETE') {
                await pushTargets.remove(targetId);
                return json(res, { deleted: true });
              }
            }
          }
        } catch (error) {
          if (error instanceof HttpError) throw error;
          if (error instanceof PushTargetError) throw new HttpError(error.status, error.message);
          if (error instanceof z.ZodError) throw new HttpError(400, error.issues.map(i => i.message).join('; '));
          throw error;
        }
      }

      if (req.method === 'GET' && path === '/api/push-deliveries') {
        try {
          const limitRaw = url.searchParams.get('limit');
          const limit = limitRaw !== null ? Number(limitRaw) : 50;
          if (!Number.isFinite(limit) || limit < 1) throw new HttpError(400, 'Invalid limit parameter');
          const targetParam = url.searchParams.get('target_id') ?? undefined;
          const targetId = targetParam ? pushTargetId.parse(targetParam) : undefined;
          return json(res, { deliveries: await pushDispatcher.listDeliveries(limit, targetId) });
        } catch (error) {
          if (error instanceof HttpError) throw error;
          if (error instanceof PushTargetError) throw new HttpError(error.status, error.message);
          throw new HttpError(400, error instanceof Error ? error.message : 'Invalid query');
        }
      }

      // Batches with live_summary on running jobs, final_summary on completed jobs, and finished_at on terminal jobs (bounded concurrency)
      if (req.method === 'GET' && path === '/api/batches') {
        const summaries = (await listBatches(root)).map(summarize);
        const targetJobs = summaries.flatMap(b =>
          b.jobs.filter(job =>
            job.run_id && (
              job.status === 'running' ||
              job.status === 'completed' ||
              (!job.finished_at && TERMINAL_JOB_STATUSES.has(job.status))
            ),
          ),
        );
        for (let i = 0; i < targetJobs.length; i += 8) {
          const chunk = targetJobs.slice(i, i + 8);
          await Promise.all(
            chunk.map(async job => {
              const enrichedJob = job as typeof job & {
                finished_at?: string;
                live_summary?: ReturnType<typeof summarizeLiveRun>;
                final_summary?: ReturnType<typeof summarizeCompletedRun>;
              };
              if (!enrichedJob.finished_at && TERMINAL_JOB_STATUSES.has(job.status)) {
                const runFinishedAt = await readRunFinishedAtCached(root, job.run_id!).catch(() => undefined);
                if (runFinishedAt) enrichedJob.finished_at = runFinishedAt;
              }
              if (job.status !== 'running' && job.status !== 'completed') return;
              const progress = job.status === 'running'
                ? await readRunProgress(root, job.run_id!).catch(() => undefined)
                : await readRunProgressSummaryCached(root, job.run_id!).catch(() => undefined);
              if (!progress) return;
              if (progress.contest_title && (!job.contest_title || job.contest_title === job.contest_id)) {
                job.contest_title = progress.contest_title;
              }
              if (job.status === 'running') {
                enrichedJob.live_summary = summarizeLiveRun(progress);
              } else if (job.status === 'completed') {
                enrichedJob.final_summary = summarizeCompletedRun(progress);
              }
            }),
          );
        }
        return json(res, { batches: summaries, error: lastError, busy: !!worker });
      }

      if (req.method === 'POST' && ['/api/config/agent', '/api/config/contest', '/api/config/codeforces'].includes(path)) {
        const rawBody = await body(req);
        if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
          throw new HttpError(400, 'Expected JSON object');
        }
        const { file, config } = rawBody as { file?: unknown; config?: unknown };
        if (typeof file !== 'string' || !file.trim()) throw new HttpError(400, 'Expected local output path');
        try {
          const isAgent = path.endsWith('/agent');
          const isCodeforces = path.endsWith('/codeforces');
          const target = await outputPath(base, file, root);
          if (isAgent) {
            if (!target.endsWith('.toml')) {
              throw new FieldError(['file'], 'Agent output must end in .toml');
            }
            await withWorkspaceLock(base, root, async () => {
              await saveAgent(target, config);
            });
          } else {
            if (!target.endsWith('.json')) {
              throw new FieldError(['file'], 'Contest output must end in .json');
            }
            let rawContest: unknown = config;
            if (isCodeforces) {
              const input = z.strictObject({
                contest: z.number().int().positive(),
                id: z.string().min(1),
                pdf: z.string().min(1),
                handle: z.string().min(1),
                languages: z.record(z.string(), z.number().int().positive()),
              }).parse(config);
              const result = await importCodeforces(input.contest, control.signal);
              const pointsKnown = result.problems.every(
                p => typeof p.points === 'number' && Number.isFinite(p.points) && p.points >= 1,
              );
              rawContest = {
                schema_version: 2,
                contest_id: input.id,
                data_version: 1,
                title: result.contest.name,
                source: { name: 'Codeforces', url: `https://codeforces.com/contest/${input.contest}` },
                materials: { entrypoint: { kind: 'pdf', path: input.pdf } },
                problems: result.problems.map(p => {
                  const verified = typeof p.points === 'number' && Number.isFinite(p.points) && p.points >= 1;
                  return { id: p.index, max_points: verified ? Math.round(p.points!) : 1, points_verified: verified };
                }),
                judge: {
                  kind: 'codeforces',
                  contest_id: input.contest,
                  handle: input.handle,
                  languages: input.languages,
                  points_known: pointsKnown,
                },
              };
            }
            await withWorkspaceLock(base, root, async () => {
              const { contest } = await resolveStudioContestFromParsed(root, base, target, rawContest, 'config', {
                allowWorkspaceRootFallback: true,
                normalizeRelativePaths: true,
              });
              const { statement: _legacy, ...manifest } = contest;
              await writeFile(target, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
            });
          }
          const realBase = await realpath(base);
          return json(res, { path: relative(realBase, target) }, 201);
        } catch (error) {
          const err = configError(error);
          const realBase = await realpath(base).catch(() => base);
          const sensitive = [base, realBase, root];
          return json(
            res,
            {
              error: sanitizeStudioIssue(err.error, sensitive),
              issues: err.issues.map(item => ({
                ...item,
                message: sanitizeStudioIssue(item.message, sensitive),
              })),
            },
            err.status,
          );
        }
      }

      const exported = path.match(/^\/api\/batches\/([^/]+)\/results$/);
      if (req.method === 'GET' && exported) {
        const batchId = parseUuidParam(exported[1]!, 'batch ID');
        let bundle;
        try {
          bundle = await exportBatch(root, batchId);
        } catch (error) {
          if (isMissingError(error)) throw new HttpError(404, 'Batch not found');
          throw error;
        }
        res.setHeader('Content-Disposition', 'attachment; filename="results.json"');
        return json(res, bundle);
      }

      if (req.method === 'POST' && path === '/api/plan') {
        const loadAgentForStudio = async (file: string, inputStore?: Connections) =>
          (await loadStudioAgent(base, root, file, inputStore ?? store)).loaded;
        const payload = await body(req, 8 * 1024 * 1024);
        const result = await makeChunkedPlans(payload, base, {
          getImage: opts.getImage,
          store,
          loaders: {
            loadAgent: loadAgentForStudio,
            loadContest: (file: string) => loadStudioContest(root, base, file),
          },
        });
        if (!result.chunked) {
          const plan = result.chunks[0]!.plan;
          const token = storePlanEntry({ chunked: false, plan });
          return json(res, {
            token,
            jobs: serializePlanJobs(plan),
          });
        }
        const chunkPlans = result.chunks.map(c => c.plan);
        const token = storePlanEntry({
          chunked: true,
          chunk_group_id: result.chunk_group_id!,
          plans: chunkPlans,
        });
        return json(res, {
          token,
          jobs: serializePlanJobs(chunkPlans[0]!),
          chunked: true,
          chunk_group_id: result.chunk_group_id!,
          chunk_count: result.chunk_count,
          total_cells: result.total_cells,
          total_jobs: result.total_jobs,
          chunks: result.chunks.map(c => ({
            chunk_index: c.chunk_index,
            chunk_total: c.chunk_total,
            cell_count: c.cell_count,
            job_count: c.job_count,
            jobs: serializePlanJobs(c.plan),
            plan: c.plan,
          })),
          plan: chunkPlans[0]!,
          plans: chunkPlans,
        });
      }

      if (req.method === 'POST' && (path === '/api/batches' || path === '/api/batches/chunked')) {
        const payload = await body(req, 16 * 1024 * 1024);
        const { token, plans: rawPlans, chunk_group_id: rawChunkGroupId, concurrency: rawConcurrency } = payload;
        const concurrency = rawConcurrency !== undefined ? concurrencySchema.parse(rawConcurrency) : undefined;

        if (rawPlans !== undefined) {
          const parsedPlans = z.array(planSchema).min(1).max(1000).parse(rawPlans);
          const validatedGroupId = rawChunkGroupId !== undefined ? chunkGroupIdSchema.parse(rawChunkGroupId) : undefined;
          // Enforce Studio workspace confinement for every unique input path in submitted plans.
          const checkedAgents = new Set<string>();
          const checkedContests = new Set<string>();
          for (const plan of parsedPlans) {
            for (const job of plan.jobs) {
              if (!checkedAgents.has(job.agent_path)) {
                await loadStudioAgent(base, root, job.agent_path, store);
                checkedAgents.add(job.agent_path);
              }
              if (!checkedContests.has(job.contest_path)) {
                await loadStudioContest(root, base, job.contest_path);
                checkedContests.add(job.contest_path);
              }
            }
          }
          let chunkGroupId = validatedGroupId;
          const batchIds = await launchSequence(async () => {
            const enqueued = await enqueueChunked(root, parsedPlans, {
              concurrency,
              ...(validatedGroupId ? { chunk_group_id: validatedGroupId } : {}),
            });
            chunkGroupId = enqueued.chunk_group_id;
            return enqueued.batches.map(b => b.id);
          }, concurrency);
          return json(res, {
            id: batchIds[0]!,
            batch_ids: batchIds,
            chunk_group_id: chunkGroupId,
            chunk_count: batchIds.length,
          }, 202);
        }

        const entry = typeof token === 'string' ? plans.get(token) : undefined;
        if (!entry) throw new HttpError(400, 'Preview the plan again');

        if (!entry.chunked) {
          const id = await launch(async () => (await enqueue(root, entry.plan, { concurrency })).id, concurrency);
          plans.delete(token as string);
          if (path === '/api/batches/chunked') {
            return json(res, { id, batch_ids: [id], chunk_count: 1 }, 202);
          }
          return json(res, { id }, 202);
        }

        const batchIds = await launchSequence(async () => {
          const enqueued = await enqueueChunked(root, entry.plans, {
            concurrency,
            chunk_group_id: entry.chunk_group_id,
          });
          return enqueued.batches.map(b => b.id);
        }, concurrency);
        plans.delete(token as string);
        return json(res, {
          id: batchIds[0]!,
          batch_ids: batchIds,
          chunk_group_id: entry.chunk_group_id,
          chunk_count: batchIds.length,
        }, 202);
      }

      if (req.method === 'POST' && path === '/api/coverage/rerun-plan') {
        const input = coverageRerunRequestSchema.parse(await body(req, 8 * 1024 * 1024));
        let cells = input.cells;
        if (!cells) {
          const index = new WorkspaceIndex(root);
          try {
            await index.sync({ base, root, store });
            const diff = index.findUncoveredCells({
              agentIds: input.agent_ids,
              contestIds: input.contest_ids,
              minRepeats: input.min_repeats,
              includeVoid: input.include_void,
              maxCells: 50_000,
            });
            cells = diff.cells.map(gap => ({
              agent: gap.agent,
              contest: gap.contest,
              ...(gap.missing_repeats > 1 ? { repeats: Math.min(20, gap.missing_repeats) } : {}),
            }));
          } finally {
            index.close();
          }
        }
        if (cells.length === 0) {
          return json(res, {
            empty: true,
            chunked: false,
            chunk_count: 0,
            total_cells: 0,
            total_jobs: 0,
            chunks: [],
          });
        }
        const loadAgentForStudio = async (file: string, inputStore?: Connections) =>
          (await loadStudioAgent(base, root, file, inputStore ?? store)).loaded;
        const result = await makeChunkedPlans(
          {
            schema_version: 2,
            cells,
            ...(input.chunk_size !== undefined ? { chunk_size: input.chunk_size } : {}),
          },
          base,
          {
            getImage: opts.getImage,
            store,
            loaders: {
              loadAgent: loadAgentForStudio,
              loadContest: (file: string) => loadStudioContest(root, base, file),
            },
          },
        );
        const chunkPlans = result.chunks.map(c => c.plan);
        const token = storePlanEntry(
          result.chunked
            ? { chunked: true, chunk_group_id: result.chunk_group_id!, plans: chunkPlans }
            : { chunked: false, plan: chunkPlans[0]! },
        );
        return json(res, {
          empty: false,
          token,
          chunked: result.chunked,
          ...(result.chunk_group_id ? { chunk_group_id: result.chunk_group_id } : {}),
          chunk_count: result.chunk_count,
          total_cells: result.total_cells,
          total_jobs: result.total_jobs,
          jobs: serializePlanJobs(chunkPlans[0]!),
          chunks: result.chunks.map(c => ({
            chunk_index: c.chunk_index,
            chunk_total: c.chunk_total,
            cell_count: c.cell_count,
            job_count: c.job_count,
            jobs: serializePlanJobs(c.plan),
            plan: c.plan,
          })),
          plan: chunkPlans[0]!,
          ...(result.chunked ? { plans: chunkPlans } : {}),
        });
      }

      const batch = path.match(/^\/api\/batches\/([^/]+)\/(stop|resume)$/);
      if (req.method === 'POST' && batch) {
        await body(req);
        const id = parseUuidParam(batch[1]!, 'batch ID');
        if (batch[2] === 'resume') {
          try {
            await getBatch(root, id);
          } catch (error) {
            if (isMissingError(error)) throw new HttpError(404, 'Batch not found');
            throw error;
          }
          await launch(async () => id);
        } else {
          try {
            await requestBatchStop(root, id);
          } catch (error) {
            if (isMissingError(error)) throw new HttpError(404, 'Batch not found');
            throw error;
          }
        }
        return json(res, { id }, 202);
      }

      // Coverage-driven matrix endpoint
      if (req.method === 'GET' && path === '/api/coverage') {
        const batches = await listBatches(root); // newest first
        // Read run progress with bounded concurrency (chunks of 8) so we can score and order by actual execution recency.
        const uniqueRunIds = [...new Set(
          batches.flatMap(b => b.jobs.map(j => j.run_id).filter((id): id is string => Boolean(id))),
        )];
        const progressByRunId = new Map<string, Awaited<ReturnType<typeof readRunProgress>>>();
        for (let i = 0; i < uniqueRunIds.length; i += 8) {
          const chunk = uniqueRunIds.slice(i, i + 8);
          const loaded = await Promise.all(
            chunk.map(async runId => [runId, await readRunProgressSummaryCached(root, runId).catch(() => undefined)] as const),
          );
          for (const [runId, progress] of loaded) {
            if (progress) progressByRunId.set(runId, progress);
          }
        }

        type RecencyRank = {
          executed: number;
          activityTs: number;
          isActive: number;
          batchCreatedMs: number;
          jobIndex: number;
        };
        const isMoreRecent = (a: RecencyRank, b: RecencyRank): boolean =>
          a.executed !== b.executed ? a.executed > b.executed
            : a.activityTs !== b.activityTs ? a.activityTs > b.activityTs
              : a.isActive !== b.isActive ? a.isActive > b.isActive
                : a.batchCreatedMs !== b.batchCreatedMs ? a.batchCreatedMs > b.batchCreatedMs
                  : a.jobIndex > b.jobIndex;

        const nowMs = Date.now();
        const map = new Map<string, { cell: CoverageCell; latestRank: RecencyRank; bestPrimary?: number; bestRaw?: number }>();
        for (const b of batches) {
          const batchCreatedMs = Date.parse(b.created_at) || 0;
          for (let i = 0; i < b.jobs.length; i++) {
            const job = b.jobs[i]!;
            const planJob = b.plan.jobs[i]!;
            const effectiveProtocolSha =
              planJob.protocol_sha256 ??
              (planJob.protocol_preset ? protocolDigestForPreset(planJob.protocol_preset) : b.plan.protocol_sha256);
            const effectiveContestRev = planJob.contest_revision ?? planJob.contest_sha256;
            const key = JSON.stringify([
              planJob.agent_id,
              planJob.agent_revision,
              planJob.profile_sha256,
              planJob.effective_sha256 ?? '',
              planJob.contest_id,
              planJob.data_version,
              effectiveContestRev,
              effectiveProtocolSha,
            ]);
            const progress = job.run_id ? progressByRunId.get(job.run_id) : undefined;
            const startedAtMs = progress?.started_at ? Date.parse(progress.started_at) : NaN;
            const executed = job.run_id !== undefined || job.status === 'running' ? 1 : 0;
            const activityTs = Number.isFinite(startedAtMs)
              ? startedAtMs + (progress?.elapsed_ms ?? 0)
              : job.status === 'running'
                ? nowMs
                : batchCreatedMs;
            const rank: RecencyRank = {
              executed,
              activityTs,
              isActive: job.status === 'running' ? 1 : 0,
              batchCreatedMs,
              jobIndex: i,
            };

            const resolvedAgentName = planJob.agent_name ?? progress?.agent_name;
            const resolvedContestTitle = planJob.contest_title ?? progress?.contest_title ?? planJob.contest_id;

            let entry = map.get(key);
            if (!entry) {
              const cell: CoverageCell = {
                agent_id: planJob.agent_id,
                ...(resolvedAgentName ? { agent_name: resolvedAgentName } : {}),
                agent_revision: planJob.agent_revision,
                profile_sha256: planJob.profile_sha256,
                ...(planJob.effective_sha256 ? { effective_sha256: planJob.effective_sha256 } : {}),
                contest_id: planJob.contest_id,
                contest_title: resolvedContestTitle,
                ...(effectiveContestRev ? { contest_revision: effectiveContestRev } : {}),
                data_version: planJob.data_version,
                ...(planJob.protocol_preset ? { protocol_preset: planJob.protocol_preset } : {}),
                protocol_sha256: effectiveProtocolSha,
                completed_count: 0,
                void_count: 0,
                latest_status: job.status,
                ...(job.run_id ? { latest_run_id: job.run_id } : {}),
              };
              entry = { cell, latestRank: rank };
              map.set(key, entry);
            } else {
              if (!entry.cell.agent_name && resolvedAgentName) entry.cell.agent_name = resolvedAgentName;
              if ((!entry.cell.contest_title || entry.cell.contest_title === entry.cell.contest_id) && resolvedContestTitle) {
                entry.cell.contest_title = resolvedContestTitle;
              }
              if (isMoreRecent(rank, entry.latestRank)) {
                entry.latestRank = rank;
                entry.cell.latest_status = job.status;
                if (job.run_id) entry.cell.latest_run_id = job.run_id;
                else delete entry.cell.latest_run_id;
              }
            }

            if (job.status === 'completed') {
              entry.cell.completed_count++;
              if (progress) {
                const candidatePrimary = progress.mode_primary ?? progress.score;
                const candidateRaw = progress.raw_score ?? progress.score;
                const candidateRawMax = progress.raw_max_score ?? progress.max_score;
                const candidateMode = progress.scoring_mode ?? 'last_ac';
                const isBetter =
                  entry.bestPrimary === undefined ||
                  candidatePrimary > entry.bestPrimary ||
                  (candidatePrimary === entry.bestPrimary && candidateRaw > (entry.bestRaw ?? -1));
                if (isBetter) {
                  entry.bestPrimary = candidatePrimary;
                  entry.bestRaw = candidateRaw;
                  entry.cell.best_score = progress.score;
                  entry.cell.max_score = progress.max_score;
                  entry.cell.solved_count = progress.solved_count;
                  entry.cell.total_problems = progress.total_problems ?? progress.problem_count;
                  entry.cell.raw_score = candidateRaw;
                  entry.cell.raw_max_score = candidateRawMax;
                  entry.cell.scoring_mode = candidateMode;
                  entry.cell.mode_primary = candidatePrimary;
                }
              }
            } else if (job.status === 'void') {
              entry.cell.void_count++;
            }
          }
        }
        return json(res, coverageResponseSchema.parse({ cells: [...map.values()].map(v => v.cell) }));
      }

      // Ranked results (supports Policy C model grouping & multi-scoring)
      if (req.method === 'GET' && path === '/api/results/ranked') {
        const scoringParam = url.searchParams.get('scoring') ?? undefined;
        const scoring = scoringParam ? scoringModeSchema.parse(scoringParam) : undefined;
        const groupByParam = url.searchParams.get('group_by') ?? 'revision';
        const groupBy = z.enum(['revision', 'model']).parse(groupByParam);
        const vendor = url.searchParams.get('vendor') || undefined;
        const family = url.searchParams.get('family') || undefined;
        const batchIdParam = url.searchParams.get('batch_id') || undefined;

        let targetBatches;
        if (batchIdParam) {
          const validBatchId = parseUuidParam(batchIdParam, 'batch_id');
          try {
            targetBatches = [await getBatch(root, validBatchId)];
          } catch (error) {
            if (isMissingError(error)) throw new HttpError(404, 'Batch not found');
            throw error;
          }
        } else {
          targetBatches = await listBatches(root);
        }
        const seenRunIds = new Set<string>();
        const orderedRunIds: string[] = [];
        for (const b of targetBatches) {
          for (const job of b.jobs) {
            if (job.status !== 'completed' || !job.run_id || seenRunIds.has(job.run_id)) continue;
            seenRunIds.add(job.run_id);
            orderedRunIds.push(job.run_id);
          }
        }
        const results: Result[] = [];
        const omitted_runs: Array<{ run_id: string; reason: OmittedRunReason }> = [];
        for (let i = 0; i < orderedRunIds.length; i += 8) {
          const chunk = orderedRunIds.slice(i, i + 8);
          const outcomes = await Promise.all(
            chunk.map(async runId => {
              try {
                return { ok: true as const, result: await exportRunCached(root, runId) };
              } catch (error) {
                return { ok: false as const, run_id: runId, reason: classifyOmittedReason(error) };
              }
            }),
          );
          for (const outcome of outcomes) {
            if (outcome.ok) results.push(outcome.result);
            else omitted_runs.push({ run_id: outcome.run_id, reason: outcome.reason });
          }
        }
        const groups = rankResults(resultBundle(results), { scoring, groupBy, vendor, family });
        return json(res, {
          scoring_mode: scoring ?? null,
          group_by: groupBy,
          groups,
          omitted_runs,
        });
      }

      // Ghost Race
      if (req.method === 'POST' && path === '/api/runs/race') {
        const input = raceRequestSchema.parse(await body(req));
        for (const runId of input.run_ids) {
          if (!await lookupRun(root, runId)) throw new HttpError(404, `Unknown batch run: ${runId}`);
        }
        const race = await buildGhostRace(root, input.run_ids, {
          scoringMode: input.scoring_mode,
          sampleStepMs: input.sample_step_ms,
        });
        return json(res, race);
      }

      // Run-specific routes: progress, events (SSE), logs (full or sliced), replay, cancel
      const run = path.match(/^\/api\/runs\/([^/]+)\/(logs|cancel|progress|events|replay)$/);
      if (run) {
        const runId = parseUuidParam(run[1]!, 'run ID');
        const action = run[2]!;

        if (req.method === 'GET' && action === 'progress') {
          if (!await lookupRun(root, runId)) throw new HttpError(404, 'Unknown batch run');
          return json(res, await readRunProgress(root, runId));
        }

        if (req.method === 'GET' && action === 'events') {
          if (sseResponses.size >= MAX_SSE_CONNECTIONS) {
            throw new HttpError(503, 'Too many concurrent SSE streams');
          }
          if (!await lookupRun(root, runId)) throw new HttpError(404, 'Unknown batch run');
          if (res.destroyed || res.writableEnded || control.signal.aborted) return;
          if (sseResponses.size >= MAX_SSE_CONNECTIONS) {
            throw new HttpError(503, 'Too many concurrent SSE streams');
          }
          req.setTimeout(0);
          res.setTimeout(0);
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': studioCsp,
            'Referrer-Policy': 'no-referrer',
          });
          sseResponses.add(res);
          let closed = false;
          let timer: ReturnType<typeof setInterval> | undefined;
          let lastSent = '';
          let polling = false;
          let sseWriter!: ReturnType<typeof createSseWriter>;

          const cleanup = () => {
            if (closed) return;
            closed = true;
            if (timer) clearInterval(timer);
            sseWriter?.close();
            sseResponses.delete(res);
            req.off('close', cleanup);
            res.off('close', cleanup);
            req.off('error', cleanup);
            res.off('error', cleanup);
            control.signal.removeEventListener('abort', cleanup);
            if (!res.writableEnded && !res.destroyed) res.end();
          };

          sseWriter = createSseWriter(res, {
            drainTimeoutMs: sseDrainTimeoutMs,
            onClose: cleanup,
          });

          req.once('close', cleanup);
          res.once('close', cleanup);
          req.on('error', cleanup);
          res.on('error', cleanup);
          control.signal.addEventListener('abort', cleanup, { once: true });

          const emitTerminalStatus = (status: string, reason?: string) => {
            const payload = JSON.stringify({
              run_id: runId,
              status,
              ...(reason ? { reason } : {}),
            });
            sseWriter.write(`event: status\ndata: ${payload}\n\n`, true);
          };

          const tick = async () => {
            if (closed || polling || res.destroyed || res.writableEnded) return;
            polling = true;
            try {
              const snapshot = await readRunProgress(root, runId);
              if (closed || res.destroyed || res.writableEnded) return;
              const serialized = JSON.stringify(snapshot);
              const changed = serialized !== lastSent;
              const isSnapshotTerminal = snapshot.status === 'completed' || snapshot.status === 'void';
              if (changed) {
                lastSent = serialized;
                if (!sseWriter.write(`event: progress\ndata: ${serialized}\n\n`, isSnapshotTerminal)) return;
              }
              if (isSnapshotTerminal) {
                if (!changed) sseWriter.finishWhenFlushed();
                return;
              }
              // Non-terminal progress snapshot: verify the queue job still exists and has not terminated.
              const current = await lookupRun(root, runId).catch(() => undefined);
              if (closed || res.destroyed || res.writableEnded) return;
              if (!current || TERMINAL_JOB_STATUSES.has(current.job.status)) {
                emitTerminalStatus(current?.job.status ?? 'void', current?.job.reason);
                return;
              }
              if (!changed) {
                sseWriter.write(': ping\n\n');
              }
            } catch {
              if (closed || res.destroyed || res.writableEnded) return;
              // Run progress unavailable (e.g. ENOENT before run.json is written): check queue job status.
              const current = await lookupRun(root, runId).catch(() => undefined);
              if (closed || res.destroyed || res.writableEnded) return;
              if (!current || TERMINAL_JOB_STATUSES.has(current.job.status)) {
                emitTerminalStatus(current?.job.status ?? 'void', current?.job.reason);
                return;
              }
              sseWriter.write(': ping\n\n');
            } finally {
              polling = false;
            }
          };

          await tick();
          if (!closed) {
            timer = setInterval(() => { void tick(); }, ssePollMs);
            timer.unref();
          }
          return;
        }

        if (req.method === 'GET' && action === 'logs') {
          if (!await lookupRun(root, runId)) throw new HttpError(404, 'Unknown batch run');
          if (url.searchParams.has('stream') || url.searchParams.has('offset') || url.searchParams.has('limit')) {
            const stream = z.enum(['stdout', 'stderr']).parse(url.searchParams.get('stream') ?? 'stdout');
            const offset = url.searchParams.has('offset') ? Number(url.searchParams.get('offset')) : 0;
            const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined;
            if (!Number.isFinite(offset) || offset < 0) throw new HttpError(400, 'Invalid offset parameter');
            if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) throw new HttpError(400, 'Invalid limit parameter');
            return json(res, await readRunLogSlice(root, runId, stream, offset, limit));
          }
          const [stdout, stderr] = await Promise.all([readRunLog(root, runId, 'stdout'), readRunLog(root, runId, 'stderr')]);
          return json(res, { stdout, stderr });
        }

        if (req.method === 'GET' && action === 'replay') {
          if (!await lookupRun(root, runId)) throw new HttpError(404, 'Unknown batch run');
          const includeSources = ['1', 'true'].includes((url.searchParams.get('include_sources') ?? '').toLowerCase());
          const includeSession = ['1', 'true'].includes((url.searchParams.get('include_session') ?? '').toLowerCase());
          return json(res, await buildRunReplay(root, runId, { includeSources, includeSession }));
        }

        if (req.method === 'POST' && action === 'cancel') {
          await body(req);
          await requestRunCancel(root, runId);
          return json(res, { requested: true }, 202);
        }
      }

      throw new HttpError(404, 'Not found');
    })().catch(error => {
      if (!res.destroyed && !res.headersSent) {
        const status = error instanceof HttpError
          ? error.status
          : isMissingError(error)
            ? 404
            : error instanceof z.ZodError
              ? 400
              : 400;
        const message = error instanceof z.ZodError
          ? error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
          : isMissingError(error)
            ? 'Resource not found'
            : error instanceof Error ? error.message : 'Request failed';
        json(res, { error: message }, status);
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    });
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', rejectPromise);
      const address = server.address();
      if (!address || typeof address === 'string') return rejectPromise(new Error('Unable to bind Studio'));
      host = `127.0.0.1:${address.port}`;
      resolvePromise();
    });
  });

  return {
    url: `http://${host}`,
    async close() {
      control.abort();
      for (const sse of sseResponses) {
        if (!sse.writableEnded && !sse.destroyed) sse.end();
      }
      sseResponses.clear();
      const closed = new Promise<void>((resolvePromise, rejectPromise) => server.close(error => error ? rejectPromise(error) : resolvePromise()));
      server.closeAllConnections();
      await Promise.all([closed, worker]);
    },
  };
}

export async function serveStudio(root: string, port: number, signal: AbortSignal) {
  const studio = await startStudio(root, port);
  console.log(`Studio: ${studio.url}`);
  try {
    if (!signal.aborted) await new Promise<void>(resolvePromise => signal.addEventListener('abort', () => resolvePromise(), { once: true }));
  } finally { await studio.close(); }
}
