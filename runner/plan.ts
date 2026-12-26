import { dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { createInference } from './model.js';
import {
  file as readBoundedFile,
  loadAgent,
  loadContest,
  loadInputs,
  modelKey,
  resolveOjAccountPolicy,
  selectMatchingOjAccounts,
  sha256,
  type Inputs,
  type OjAccountPolicyResolution,
  type RemoteJudgeConfig,
} from './config.js';
import { canonical } from './serialization.js';
import { imageFor, inspectImage } from './docker.js';
import type { Connections } from './connections.js';
import { speedTierSchema } from './harnesses.js';
import { OjAccountPool, OjAccounts } from './oj-accounts.js';
import { protocolDigest, protocolDigestForPreset, protocolForPreset, protocolPresetNames, resolveProtocolPreset } from './protocol.js';
import type { ExecutorV1 } from './executor/types.js';
import { executionRevision, executionSpecSchema } from './executor/supervisor.js';
import { runBench } from './run.js';

export { resolveOjAccountPolicy, selectMatchingOjAccounts, type OjAccountPolicyResolution };

const path = z.string().trim().min(1).max(4096);
const absPath = path.refine(isAbsolute, 'expected an absolute path');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const imageRef = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const MAX_PLAN_CELLS = 1000;
const MAX_PLAN_JOBS = 5000;
export const MAX_CHUNKED_CELLS = 50_000;
export const DEFAULT_MAX_CELLS_PER_CHUNK = MAX_PLAN_CELLS;
export const DEFAULT_MAX_JOBS_PER_CHUNK = MAX_PLAN_JOBS;
export const chunkGroupIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
export const chunkSizeSchema = z.number().int().min(1).max(MAX_PLAN_CELLS);
const axisSpecSchema = z.strictObject({ schema_version: z.literal(1),
  execution: executionSpecSchema.optional(),
  agents: z.array(path).min(1).max(100), contests: z.array(path).min(1).max(100),
}).refine(s => s.agents.length * s.contests.length <= MAX_PLAN_CELLS, `maximum ${MAX_PLAN_CELLS} jobs`);
export const cellSchema = z.strictObject({
  agent: path,
  contest: path,
  repeats: z.number().int().min(1).max(20).optional(),
});
export type MatrixCell = z.infer<typeof cellSchema>;
const cellsSpecSchema = z.strictObject({
  schema_version: z.literal(2),
  execution: executionSpecSchema.optional(),
  cells: z.array(cellSchema).min(1).max(MAX_PLAN_CELLS),
})
  .refine(s => new Set(s.cells.map(cell => JSON.stringify([cell.agent, cell.contest]))).size === s.cells.length, 'duplicate matrix cell')
  .refine(s => s.cells.reduce((sum, cell) => sum + (cell.repeats ?? 1), 0) <= MAX_PLAN_JOBS, `maximum ${MAX_PLAN_JOBS} jobs`);
export const specSchema = z.union([axisSpecSchema, cellsSpecSchema]);

const chunkedAxisSpecSchema = z.strictObject({
  schema_version: z.literal(1),
  execution: executionSpecSchema.optional(),
  agents: z.array(path).min(1).max(1000),
  contests: z.array(path).min(1).max(5000),
  chunk_size: chunkSizeSchema.optional(),
}).refine(s => s.agents.length * s.contests.length <= MAX_CHUNKED_CELLS, `maximum ${MAX_CHUNKED_CELLS} cells`);

const chunkedCellsSpecSchema = z.strictObject({
  schema_version: z.literal(2),
  execution: executionSpecSchema.optional(),
  cells: z.array(cellSchema).min(1).max(MAX_CHUNKED_CELLS),
  chunk_size: chunkSizeSchema.optional(),
}).refine(
  s => new Set(s.cells.map(cell => JSON.stringify([cell.agent, cell.contest]))).size === s.cells.length,
  'duplicate matrix cell',
);

export const chunkedSpecSchema = z.union([chunkedAxisSpecSchema, chunkedCellsSpecSchema]);
export const planJobSchema = z.strictObject({
  execution: executionSpecSchema.optional(),
  image: imageRef, harness: z.enum(['builtin-responses', 'codex']), model_family_id: z.string().optional(),
  agent_path: absPath, agent_id: z.string().min(1), agent_name: z.string().min(1).max(120).optional(),
  speed_tier: speedTierSchema.optional(), credential_source: z.string().min(1).max(256).optional(),
  agent_revision: digest,
  agent_sha256: digest, profile_sha256: digest, native_sha256: digest.optional(), effective_sha256: digest.optional(),
  contest_path: absPath, contest_id: z.string().min(1), contest_title: z.string().min(1).max(256).optional(),
  data_version: z.number().int().positive(), contest_revision: digest.optional(), contest_sha256: digest,
  protocol_preset: z.enum(protocolPresetNames).optional(),
  protocol_sha256: digest.optional(),
  repeat_index: z.number().int().min(1).max(20).optional(),
  repeat_total: z.number().int().min(1).max(20).optional(),
}).superRefine((job, ctx) => {
  if (job.execution?.backend === 'vexelos-vm' && job.image !== job.execution.rootfs_sha) {
    ctx.addIssue({ code: 'custom', path: ['image'], message: 'VexelOS rootfs mismatch' });
  }
  const hasIndex = job.repeat_index !== undefined;
  const hasTotal = job.repeat_total !== undefined;
  if (hasIndex !== hasTotal) {
    ctx.addIssue({
      code: 'custom',
      path: [hasIndex ? 'repeat_total' : 'repeat_index'],
      message: 'repeat_index and repeat_total must be present together',
    });
  } else if (hasIndex && hasTotal && job.repeat_index! > job.repeat_total!) {
    ctx.addIssue({
      code: 'custom',
      path: ['repeat_index'],
      message: 'repeat_index cannot exceed repeat_total',
    });
  }
});

export function validatePlanRepeatGroups(jobs: ReadonlyArray<z.infer<typeof planJobSchema>>): string | undefined {
  const groups = new Map<string, Array<z.infer<typeof planJobSchema>>>();
  for (const job of jobs) {
    const key = JSON.stringify([job.agent_path, job.contest_path]);
    const list = groups.get(key) ?? [];
    list.push(job);
    groups.set(key, list);
  }
  for (const list of groups.values()) {
    const withRepeats = list.filter(j => j.repeat_index !== undefined || j.repeat_total !== undefined);
    if (withRepeats.length === 0) {
      if (list.length > 1) return 'Duplicate non-repeated cell in plan';
      continue;
    }
    if (withRepeats.length !== list.length) {
      return 'Mixed repeated and non-repeated jobs for the same matrix cell';
    }
    const expectedTotal = list[0]!.repeat_total!;
    if (list.some(j => j.repeat_total !== expectedTotal)) {
      return 'Inconsistent repeat_total within a matrix cell repeat group';
    }
    if (list.length !== expectedTotal) {
      return `Incomplete repeat group: expected ${expectedTotal} jobs, found ${list.length}`;
    }
    const seen = new Set<number>();
    for (const j of list) {
      const idx = j.repeat_index!;
      if (idx < 1 || idx > expectedTotal || seen.has(idx)) {
        return `Duplicate or out-of-range repeat_index ${idx} in repeat group`;
      }
      seen.add(idx);
    }
  }
  return undefined;
}

export const planSchema = z.strictObject({
  schema_version: z.literal(2),
  protocol_sha256: digest,
  jobs: z.array(planJobSchema).min(1).max(MAX_PLAN_JOBS),
}).superRefine((plan, ctx) => {
  const repeatError = validatePlanRepeatGroups(plan.jobs);
  if (repeatError) {
    ctx.addIssue({
      code: 'custom',
      path: ['jobs'],
      message: repeatError,
    });
  }
});
export type Plan = z.infer<typeof planSchema>;
export type PlanJob = Plan['jobs'][number];
export async function readJson(path: string, limit = 16 * 1024 * 1024) {
  return JSON.parse((await readBoundedFile(path, limit)).toString('utf8')) as unknown;
}

export type PlanInputLoaders = {
  loadAgent: typeof loadAgent;
  loadContest: typeof loadContest;
  loadInputs: typeof loadInputs;
};

export async function makePlan(
  raw: unknown,
  base: string,
  getImage = inspectImage,
  store?: Connections,
  loaders: Partial<PlanInputLoaders> = {},
): Promise<Plan> {
  const loadAgentImpl = loaders.loadAgent ?? loadAgent;
  const loadContestImpl = loaders.loadContest ?? loadContest;
  const spec = specSchema.parse(raw);
  const axes = 'cells' in spec ? { agents: [...new Set(spec.cells.map(cell => cell.agent))],
    contests: [...new Set(spec.cells.map(cell => cell.contest))] } : spec;
  const images = new Map<string, string>();
  const paths = (entries: string[]) => {
    const result = entries.map(entry => resolve(base, entry));
    if (new Set(result).size !== result.length) throw new Error('Duplicate input paths in a matrix axis');
    return result;
  };
  const agents: {
    input: AgentInput;
    entry: Pick<PlanJob, 'agent_path' | 'agent_id' | 'agent_name' | 'speed_tier' | 'credential_source' | 'agent_revision' | 'agent_sha256' | 'profile_sha256' | 'native_sha256' | 'effective_sha256' | 'image' | 'harness' | 'model_family_id'>;
  }[] = [];
  for (const file of paths(axes.agents)) {
    const input = await loadAgentImpl(file, store);
    assertHarnessProtocolCompatible(input.profile);
    const { harness, model_family_id } = input.profile;
    let image: string | undefined = images.get(harness);
    if (!image) {
      image = spec.execution?.backend === 'vexelos-vm' ? spec.execution.rootfs_sha : await getImage(imageFor(harness));
      images.set(harness, image);
    }
    agents.push({
      input,
      entry: {
        agent_path: file, agent_id: input.agent.agent_id,
        ...(input.agentName ? { agent_name: input.agentName } : {}),
        speed_tier: input.speedTier,
        credential_source: credentialSourceFor(input),
        agent_revision: executionRevision(input, image, spec.execution),
        image, harness, ...(model_family_id ? { model_family_id } : {}),
        agent_sha256: input.agentDigest, profile_sha256: input.profileDigest, effective_sha256: input.effectiveDigest,
        ...(input.nativeDigest ? { native_sha256: input.nativeDigest } : {}),
      },
    });
  }
  const contests: Pick<PlanJob, 'contest_path' | 'contest_id' | 'contest_title' | 'data_version' | 'contest_revision' | 'contest_sha256' | 'protocol_preset' | 'protocol_sha256'>[] = [];
  const compatibility = new Map<string, Inputs['contest']>();
  for (const file of paths(axes.contests)) {
    const input = await loadContestImpl(file);
    compatibility.set(file, input.contest);
    const preset = resolveProtocolPreset(input.contest.rules);
    contests.push({
      contest_path: file, contest_id: input.contest.contest_id,
      contest_title: input.contest.title || input.contest.contest_id,
      data_version: input.contest.data_version,
      contest_revision: input.contestRevision,
      contest_sha256: input.contestDigest,
      protocol_preset: preset,
      protocol_sha256: protocolDigestForPreset(preset),
    });
  }
  if (new Set(agents.map(a => JSON.stringify([a.entry.agent_id, a.entry.agent_revision, a.entry.speed_tier ?? 'standard']))).size !== agents.length ||
      new Set(contests.map(c => JSON.stringify([c.contest_id, c.data_version, c.contest_sha256]))).size !== contests.length) {
    throw new Error('Duplicate Agent or Contest revision in a matrix axis');
  }
  const buildJob = (
    agent: typeof agents[number],
    contest: typeof contests[number],
    repeat?: { index: number; total: number },
  ): PlanJob => {
    if (spec.execution?.backend !== 'vexelos-vm') assertCompatible(agent.entry.harness, compatibility.get(contest.contest_path)!, agent.entry.agent_id);
    return {
      ...agent.entry, ...(spec.execution ? { execution: spec.execution } : {}),
      ...contest,
      ...(repeat ? { repeat_index: repeat.index, repeat_total: repeat.total } : {}),
    };
  };
  const jobs = 'cells' in spec ? spec.cells.flatMap(cell => {
    const agent = agents.find(item => item.entry.agent_path === resolve(base, cell.agent));
    const contest = contests.find(item => item.contest_path === resolve(base, cell.contest));
    if (!agent || !contest) throw new Error('Matrix cell references an unknown input');
    const total = cell.repeats ?? 1;
    if (cell.repeats === undefined) return [buildJob(agent, contest)];
    return Array.from({ length: total }, (_, idx) => buildJob(agent, contest, { index: idx + 1, total }));
  }) : agents.flatMap(agent => contests.map(contest => buildJob(agent, contest)));
  return planSchema.parse({ schema_version: 2, protocol_sha256: protocolDigest, jobs });
}
export interface MatrixCellChunk {
  chunk_index: number;
  chunk_total: number;
  cell_count: number;
  job_count: number;
  cells: MatrixCell[];
}

export interface ChunkMatrixCellsOptions {
  maxCellsPerChunk?: number;
  maxJobsPerChunk?: number;
}

/**
 * Partitions an arbitrarily large list of matrix cells into deterministic bounded chunks,
 * rejecting duplicate (agent, contest) pairs and strictly keeping each cell's entire repeat
 * group inside a single chunk.
 */
export function chunkMatrixCells(
  rawCells: ReadonlyArray<MatrixCell>,
  opts: ChunkMatrixCellsOptions = {},
): MatrixCellChunk[] {
  const maxCells = opts.maxCellsPerChunk ?? DEFAULT_MAX_CELLS_PER_CHUNK;
  const maxJobs = opts.maxJobsPerChunk ?? DEFAULT_MAX_JOBS_PER_CHUNK;
  if (!Number.isInteger(maxCells) || maxCells < 1 || maxCells > MAX_PLAN_CELLS) {
    throw new Error(`maxCellsPerChunk must be an integer between 1 and ${MAX_PLAN_CELLS}`);
  }
  if (!Number.isInteger(maxJobs) || maxJobs < 1 || maxJobs > MAX_PLAN_JOBS) {
    throw new Error(`maxJobsPerChunk must be an integer between 1 and ${MAX_PLAN_JOBS}`);
  }
  if (!Array.isArray(rawCells) || rawCells.length === 0) {
    throw new Error('Expected at least one matrix cell');
  }
  if (rawCells.length > MAX_CHUNKED_CELLS) {
    throw new Error(`Maximum ${MAX_CHUNKED_CELLS} matrix cells supported per chunked schedule`);
  }

  const seen = new Set<string>();
  const validatedCells: MatrixCell[] = [];
  for (const rawCell of rawCells) {
    const cell = cellSchema.parse(rawCell);
    const key = JSON.stringify([cell.agent, cell.contest]);
    if (seen.has(key)) {
      throw new Error(`Duplicate matrix cell: ${cell.agent} × ${cell.contest}`);
    }
    seen.add(key);
    const cellJobs = cell.repeats ?? 1;
    if (cellJobs > maxJobs) {
      throw new Error(`Cell repeat count (${cellJobs}) exceeds maxJobsPerChunk (${maxJobs})`);
    }
    validatedCells.push(cell);
  }

  const buckets: Array<{ cells: MatrixCell[]; job_count: number }> = [];
  let currentCells: MatrixCell[] = [];
  let currentJobs = 0;

  for (const cell of validatedCells) {
    const cellJobs = cell.repeats ?? 1;
    if (
      currentCells.length > 0 &&
      (currentCells.length + 1 > maxCells || currentJobs + cellJobs > maxJobs)
    ) {
      buckets.push({ cells: currentCells, job_count: currentJobs });
      currentCells = [];
      currentJobs = 0;
    }
    currentCells.push(cell);
    currentJobs += cellJobs;
  }
  if (currentCells.length > 0) {
    buckets.push({ cells: currentCells, job_count: currentJobs });
  }

  const totalChunks = buckets.length;
  return buckets.map((bucket, idx) => ({
    chunk_index: idx + 1,
    chunk_total: totalChunks,
    cell_count: bucket.cells.length,
    job_count: bucket.job_count,
    cells: bucket.cells,
  }));
}

export interface PlanChunk {
  chunk_index: number;
  chunk_total: number;
  cell_count: number;
  job_count: number;
  plan: Plan;
}

export interface ChunkedPlansResult {
  chunked: boolean;
  chunk_group_id?: string;
  total_cells: number;
  total_jobs: number;
  chunk_count: number;
  chunks: PlanChunk[];
}

export interface MakeChunkedPlansOptions {
  getImage?: typeof inspectImage;
  store?: Connections;
  loaders?: Partial<PlanInputLoaders>;
  chunkSize?: number;
  maxJobsPerChunk?: number;
}

export async function makeChunkedPlans(
  raw: unknown,
  base: string,
  opts: MakeChunkedPlansOptions = {},
): Promise<ChunkedPlansResult> {
  const loadAgentImpl = opts.loaders?.loadAgent ?? loadAgent;
  const loadContestImpl = opts.loaders?.loadContest ?? loadContest;
  const getImage = opts.getImage ?? inspectImage;
  const store = opts.store;
  const spec = chunkedSpecSchema.parse(raw);

  const normalizedCells: MatrixCell[] = 'cells' in spec
    ? spec.cells
    : spec.agents.flatMap(agent => spec.contests.map(contest => ({ agent, contest })));

  // Resolve and deduplicate cell coordinates relative to base before chunking.
  const seenResolvedCells = new Set<string>();
  const resolvedCells: Array<MatrixCell & { agentAbs: string; contestAbs: string }> = [];
  const uniqueAgentEntries: string[] = [];
  const seenAgentAbs = new Map<string, string>();
  const uniqueContestEntries: string[] = [];
  const seenContestAbs = new Map<string, string>();

  if (!('cells' in spec)) {
    const resolvedAgents = spec.agents.map(entry => resolve(base, entry));
    if (new Set(resolvedAgents).size !== resolvedAgents.length) {
      throw new Error('Duplicate input paths in a matrix axis');
    }
    const resolvedContests = spec.contests.map(entry => resolve(base, entry));
    if (new Set(resolvedContests).size !== resolvedContests.length) {
      throw new Error('Duplicate input paths in a matrix axis');
    }
  }

  for (const cell of normalizedCells) {
    const agentAbs = resolve(base, cell.agent);
    const contestAbs = resolve(base, cell.contest);
    const pairKey = JSON.stringify([agentAbs, contestAbs]);
    if (seenResolvedCells.has(pairKey)) {
      throw new Error(`Duplicate matrix cell: ${cell.agent} × ${cell.contest}`);
    }
    seenResolvedCells.add(pairKey);
    if (!seenAgentAbs.has(agentAbs)) {
      seenAgentAbs.set(agentAbs, cell.agent);
      uniqueAgentEntries.push(agentAbs);
    }
    if (!seenContestAbs.has(contestAbs)) {
      seenContestAbs.set(contestAbs, cell.contest);
      uniqueContestEntries.push(contestAbs);
    }
    resolvedCells.push({ ...cell, agentAbs, contestAbs });
  }

  const images = new Map<string, string>();
  const agentsByPath = new Map<string, {
    input: AgentInput;
    entry: Pick<PlanJob, 'agent_path' | 'agent_id' | 'agent_name' | 'speed_tier' | 'credential_source' | 'agent_revision' | 'agent_sha256' | 'profile_sha256' | 'native_sha256' | 'effective_sha256' | 'image' | 'harness' | 'model_family_id'>;
  }>();
  const agentRevisionKeys = new Set<string>();

  for (const file of uniqueAgentEntries) {
    const input = await loadAgentImpl(file, store);
    assertHarnessProtocolCompatible(input.profile);
    const { harness, model_family_id } = input.profile;
    let image: string | undefined = images.get(harness);
    if (!image) {
      image = spec.execution?.backend === 'vexelos-vm' ? spec.execution.rootfs_sha : await getImage(imageFor(harness));
      images.set(harness, image);
    }
    const entry = {
      agent_path: file,
      agent_id: input.agent.agent_id,
      ...(input.agentName ? { agent_name: input.agentName } : {}),
      speed_tier: input.speedTier,
      credential_source: credentialSourceFor(input),
      agent_revision: executionRevision(input, image, spec.execution),
      image,
      harness,
      ...(model_family_id ? { model_family_id } : {}),
      agent_sha256: input.agentDigest,
      profile_sha256: input.profileDigest,
      effective_sha256: input.effectiveDigest,
      ...(input.nativeDigest ? { native_sha256: input.nativeDigest } : {}),
    };
    const revKey = JSON.stringify([entry.agent_id, entry.agent_revision, entry.speed_tier ?? 'standard']);
    if (agentRevisionKeys.has(revKey)) {
      throw new Error('Duplicate Agent or Contest revision in a matrix axis');
    }
    agentRevisionKeys.add(revKey);
    agentsByPath.set(file, { input, entry });
  }

  const contestsByPath = new Map<string, Pick<PlanJob, 'contest_path' | 'contest_id' | 'contest_title' | 'data_version' | 'contest_revision' | 'contest_sha256' | 'protocol_preset' | 'protocol_sha256'>>();
  const compatibility = new Map<string, Inputs['contest']>();
  const contestRevisionKeys = new Set<string>();

  for (const file of uniqueContestEntries) {
    const input = await loadContestImpl(file);
    compatibility.set(file, input.contest);
    const preset = resolveProtocolPreset(input.contest.rules);
    const entry = {
      contest_path: file,
      contest_id: input.contest.contest_id,
      contest_title: input.contest.title || input.contest.contest_id,
      data_version: input.contest.data_version,
      contest_revision: input.contestRevision,
      contest_sha256: input.contestDigest,
      protocol_preset: preset,
      protocol_sha256: protocolDigestForPreset(preset),
    };
    const revKey = JSON.stringify([entry.contest_id, entry.data_version, entry.contest_sha256]);
    if (contestRevisionKeys.has(revKey)) {
      throw new Error('Duplicate Agent or Contest revision in a matrix axis');
    }
    contestRevisionKeys.add(revKey);
    contestsByPath.set(file, entry);
  }

  const maxCellsPerChunk = opts.chunkSize ?? spec.chunk_size ?? DEFAULT_MAX_CELLS_PER_CHUNK;
  const maxJobsPerChunk = opts.maxJobsPerChunk ?? DEFAULT_MAX_JOBS_PER_CHUNK;
  const cellChunks = chunkMatrixCells(
    resolvedCells.map(({ agentAbs, contestAbs, repeats }) => ({
      agent: agentAbs,
      contest: contestAbs,
      ...(repeats !== undefined ? { repeats } : {}),
    })),
    { maxCellsPerChunk, maxJobsPerChunk },
  );

  const chunks: PlanChunk[] = cellChunks.map(chunk => {
    const jobs: PlanJob[] = chunk.cells.flatMap(cell => {
      const agent = agentsByPath.get(cell.agent);
      const contest = contestsByPath.get(cell.contest);
      if (!agent || !contest) throw new Error('Matrix cell references an unknown input');
      if (spec.execution?.backend !== 'vexelos-vm') assertCompatible(agent.entry.harness, compatibility.get(contest.contest_path)!, agent.entry.agent_id);
      if (cell.repeats === undefined) {
        return [{ ...agent.entry, ...(spec.execution ? { execution: spec.execution } : {}), ...contest }];
      }
      const total = cell.repeats;
      return Array.from({ length: total }, (_, idx) => ({
        ...agent.entry, ...(spec.execution ? { execution: spec.execution } : {}),
        ...contest,
        repeat_index: idx + 1,
        repeat_total: total,
      }));
    });
    const plan = planSchema.parse({
      schema_version: 2,
      protocol_sha256: protocolDigest,
      jobs,
    });
    return {
      chunk_index: chunk.chunk_index,
      chunk_total: chunk.chunk_total,
      cell_count: chunk.cell_count,
      job_count: plan.jobs.length,
      plan,
    };
  });

  const totalCells = resolvedCells.length;
  const totalJobs = chunks.reduce((sum, item) => sum + item.job_count, 0);
  const chunked = chunks.length > 1;
  const chunkGroupId = chunked
    ? `chk_${sha256(canonical({
        protocol_sha256: protocolDigest,
        chunk_total: chunks.length,
        chunks: chunks.map(c => c.plan.jobs.map(j => [
          j.agent_id,
          j.agent_revision,
          j.contest_id,
          j.data_version,
          j.contest_sha256,
          j.repeat_index ?? null,
          j.repeat_total ?? null,
        ])),
      })).slice(0, 24)}`
    : undefined;

  return {
    chunked,
    ...(chunkGroupId ? { chunk_group_id: chunkGroupId } : {}),
    total_cells: totalCells,
    total_jobs: totalJobs,
    chunk_count: chunks.length,
    chunks,
  };
}

export async function planFromFile(file: string) {
  return makePlan(await readJson(file), dirname(resolve(file)));
}
type AgentInput = Awaited<ReturnType<typeof loadAgent>>;
type ContestInput = Omit<Awaited<ReturnType<typeof loadContest>>, 'pdf' | 'judge' | 'attachments'>;
export function assertCompatible(harness: Inputs['profile']['harness'], contest: Inputs['contest'], agentId: string) {
  if (harness === 'builtin-responses' && (contest.judge.kind !== 'local' || contest.materials.attachments.length > 0)) {
    throw new Error(`Incompatible cell ${agentId} × ${contest.contest_id}: built-in Responses supports PDF and local answers only`);
  }
}
function credentialSourceFor(input: Pick<AgentInput, 'connection' | 'profile'>) {
  return input.connection ? `provider:${input.connection}` : `env:${input.profile.api_key_env}`;
}
export function assertHarnessProtocolCompatible(profile: Inputs['profile']) {
  if (profile.api !== 'responses' && profile.api !== 'passthrough') {
    throw new Error(`Harness ${profile.harness} requires a responses or passthrough provider (got ${profile.api})`);
  }
}

export async function checkOjReadiness(
  judge: RemoteJudgeConfig,
  ojAccounts?: OjAccounts,
): Promise<void> {
  await resolveOjAccountPolicy(judge, ojAccounts);
}

function verifyAgent(job: PlanJob, input: AgentInput, contest: ContestInput['contest']) {
  assertHarnessProtocolCompatible(input.profile);
  const expectedPreset = resolveProtocolPreset(contest.rules);
  const expectedProtocolSha = protocolDigestForPreset(expectedPreset);
  if (job.protocol_preset !== undefined && job.protocol_preset !== expectedPreset) {
    throw new Error('Plan protocol preset does not match contest rules; regenerate the plan');
  }
  if (job.protocol_sha256 !== undefined && job.protocol_sha256 !== expectedProtocolSha) {
    throw new Error('Plan protocol fingerprint changed; regenerate the plan');
  }
  if (!job.credential_source) {
    throw new Error('Plan predates credential source pinning; regenerate the plan');
  }
  // Display metadata such as `name` may change without invalidating an existing plan;
  // executionRevision also locks the complete VM boot configuration and workspace_exec policy.
  if (input.agent.agent_id !== job.agent_id ||
      input.profile.harness !== job.harness || input.profile.model_family_id !== job.model_family_id ||
      (job.speed_tier ?? 'standard') !== (input.speedTier ?? 'standard') ||
      job.credential_source !== credentialSourceFor(input) ||
      input.profileDigest !== job.profile_sha256 || input.nativeDigest !== job.native_sha256 || input.effectiveDigest !== job.effective_sha256 ||
      executionRevision(input, job.image, job.execution) !== job.agent_revision) {
    throw new Error('Agent inputs changed; regenerate the plan');
  }
}
function verifyContest(job: PlanJob, input: ContestInput) {
  if (input.contestDigest !== job.contest_sha256 || input.contest.contest_id !== job.contest_id ||
      input.contest.data_version !== job.data_version ||
      (job.contest_revision !== undefined && input.contestRevision !== job.contest_revision)) {
    throw new Error('Contest inputs changed; regenerate the plan');
  }
}
export async function verifyJob(plan: Plan, job: PlanJob, store?: Connections, loadInputsImpl = loadInputs) {
  if (plan.protocol_sha256 !== protocolDigest) throw new Error('Evaluation protocol changed; regenerate the plan');
  const inputs = await loadInputsImpl(job.contest_path, job.agent_path, store);
  verifyContest(job, inputs);
  verifyAgent(job, inputs, inputs.contest);
  if (job.execution?.backend !== 'vexelos-vm') assertCompatible(job.harness, inputs.contest, job.agent_id);
  return inputs;
}
export async function verifyPlan(
  plan: Plan,
  runtime = false,
  store?: Connections,
  ojAccounts?: OjAccounts,
  loaders: Partial<PlanInputLoaders> = {},
) {
  const loadAgentImpl = loaders.loadAgent ?? loadAgent;
  const loadContestImpl = loaders.loadContest ?? loadContest;
  const agents = new Map<string, AgentInput>();
  const contests = new Map<string, ContestInput>();
  for (const job of plan.jobs) {
    let agent = agents.get(job.agent_path);
    if (!agent) { agent = await loadAgentImpl(job.agent_path, store); agents.set(job.agent_path, agent); }
    let contest = contests.get(job.contest_path);
    if (!contest) {
      const { pdf: _pdf, judge: _judge, attachments: _attachments, ...meta } = await loadContestImpl(job.contest_path);
      contest = meta;
      contests.set(job.contest_path, contest);
    }
    if (runtime) await modelKey(agent, store);
    verifyContest(job, contest);
    verifyAgent(job, agent, contest.contest);
    if (job.execution?.backend !== 'vexelos-vm') assertCompatible(job.harness, contest.contest, job.agent_id);
    if (runtime && contest.contest.judge.kind !== 'local') {
      await checkOjReadiness(contest.contest.judge, ojAccounts);
    }
  }
}
export async function checkRuntime(plan: Plan) {
  if (plan.protocol_sha256 !== protocolDigest) throw new Error('Evaluation protocol changed; regenerate the plan');
  for (const image of new Set(plan.jobs.filter(job => job.execution?.backend !== 'vexelos-vm').map(job => job.image))) await inspectImage(image);
}
export async function executeJob(
  plan: Plan,
  job: PlanJob,
  opts: {
    out: string;
    runId: string;
    signal: AbortSignal;
    executor?: ExecutorV1;
    store?: Connections;
    ojAccounts?: OjAccounts;
    ojPool?: OjAccountPool;
    loadInputs?: PlanInputLoaders['loadInputs'];
  },
) {
  job = planJobSchema.parse(job);
  const inputs = await verifyJob(plan, job, opts.store, opts.loadInputs ?? loadInputs);
  const key = await modelKey(inputs, opts.store);
  opts.signal.throwIfAborted();
  const preset = protocolForPreset(resolveProtocolPreset(inputs.contest.rules));
  const infer = job.execution?.backend !== 'vexelos-vm' && inputs.profile.harness === 'builtin-responses'
    ? createInference(key, inputs.profile, { requestTimeoutMs: preset.requestTimeoutMs, maxOutputTokens: preset.maxOutputTokens })
    : undefined;
  return runBench(inputs, {
    ...opts,
    execution: job.execution ?? { backend: 'docker' },
    image: job.image,
    infer,
    key,
    executor: opts.executor,
    ojAccounts: opts.ojAccounts,
    ojPool: opts.ojPool,
  });
}
