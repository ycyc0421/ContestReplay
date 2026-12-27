import type { CatalogAgent, CatalogContest, PlanResponse, PreflightReport } from '@studio-api';

export type BatchStage = 'catalog' | 'matrix' | 'review';
export type MatrixView = 'matrix' | 'list';

export const cellKey = (agent: string, contest: string) => JSON.stringify([agent, contest]);

export function parseCellSafe(key: string): [string, string] | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      parsed[0].length > 0 &&
      typeof parsed[1] === 'string' &&
      parsed[1].length > 0
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
    // malformed entry
  }
  return null;
}

export const parseCell = (key: string): [string, string] => parseCellSafe(key) ?? ['', ''];

export interface BatchDraft {
  agents: string[];
  contests: string[];
  cells: string[];
}

export interface BatchRerunPair {
  agent_id: string;
  contest_id: string;
  agent_path?: string;
  contest_path?: string;
  data_version?: number;
  protocol_preset?: string;
}

export interface BatchRerunHandoff {
  version: 1;
  source: 'coverage';
  created_at: string;
  pairs: BatchRerunPair[];
}

export interface ResolvedRerunHandoff {
  agentPaths: string[];
  contestPaths: string[];
  cellKeys: string[];
  matchedCount: number;
  skippedCount: number;
  warnings: string[];
}

export const RERUN_STORAGE_PREFIX = 'cr.batch.rerun.';
const MAX_STORED_RERUN_HANDOFFS = 8;

type RerunStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'length' | 'key'>;

function defaultSessionStorage(): RerunStorage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function generateRerunToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeRerunPair(raw: unknown): BatchRerunPair | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const agent_id = typeof rec.agent_id === 'string' ? rec.agent_id.trim() : '';
  const contest_id = typeof rec.contest_id === 'string' ? rec.contest_id.trim() : '';
  if (!agent_id || !contest_id) return null;
  return {
    agent_id,
    contest_id,
    ...(typeof rec.agent_path === 'string' && rec.agent_path.trim() ? { agent_path: rec.agent_path.trim() } : {}),
    ...(typeof rec.contest_path === 'string' && rec.contest_path.trim() ? { contest_path: rec.contest_path.trim() } : {}),
    ...(typeof rec.data_version === 'number' && Number.isInteger(rec.data_version) && rec.data_version > 0 ? { data_version: rec.data_version } : {}),
    ...(typeof rec.protocol_preset === 'string' && rec.protocol_preset.trim() ? { protocol_preset: rec.protocol_preset.trim() } : {}),
  };
}

export function createRerunHandoff(
  pairs: readonly BatchRerunPair[],
  storage: RerunStorage | null = defaultSessionStorage(),
): string {
  const deduped: BatchRerunPair[] = [];
  const seen = new Set<string>();
  for (const raw of pairs) {
    const clean = sanitizeRerunPair(raw);
    if (!clean) continue;
    const sig = JSON.stringify([clean.agent_id, clean.contest_id, clean.agent_path ?? '', clean.contest_path ?? '', clean.data_version ?? 0]);
    if (seen.has(sig)) continue;
    seen.add(sig);
    deduped.push(clean);
  }

  const token = generateRerunToken();
  const payload: BatchRerunHandoff = {
    version: 1,
    source: 'coverage',
    created_at: new Date().toISOString(),
    pairs: deduped,
  };

  if (storage) {
    try {
      const existing: Array<{ key: string; createdAt: string }> = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (!key || !key.startsWith(RERUN_STORAGE_PREFIX)) continue;
        let createdAt = '';
        try {
          const parsed = JSON.parse(storage.getItem(key) ?? '') as { created_at?: unknown };
          if (typeof parsed?.created_at === 'string') createdAt = parsed.created_at;
        } catch {
          // prune corrupt entries first
        }
        existing.push({ key, createdAt });
      }
      if (existing.length >= MAX_STORED_RERUN_HANDOFFS) {
        existing.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const removeCount = existing.length - MAX_STORED_RERUN_HANDOFFS + 1;
        for (const item of existing.slice(0, removeCount)) {
          storage.removeItem(item.key);
        }
      }
      storage.setItem(`${RERUN_STORAGE_PREFIX}${token}`, JSON.stringify(payload));
    } catch {
      // sessionStorage unavailable or quota exceeded
    }
  }

  return token;
}

export function readRerunHandoff(
  token: string,
  storage: Pick<Storage, 'getItem'> | null = defaultSessionStorage(),
): BatchRerunHandoff | null {
  if (!token || !storage) return null;
  try {
    const raw = storage.getItem(`${RERUN_STORAGE_PREFIX}${token}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<BatchRerunHandoff>;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.pairs)) return null;
    const pairs = parsed.pairs.map(sanitizeRerunPair).filter((item): item is BatchRerunPair => item !== null);
    if (pairs.length === 0) return null;
    return {
      version: 1,
      source: 'coverage',
      created_at: typeof parsed.created_at === 'string' ? parsed.created_at : '',
      pairs,
    };
  } catch {
    return null;
  }
}

export function extractRerunToken(hashOrSearch: string): string | null {
  const cleaned = hashOrSearch.replace(/^[#?]+/, '').trim();
  if (!cleaned) return null;
  const params = new URLSearchParams(cleaned);
  const value = params.get('rerun')?.trim() ?? '';
  return /^[A-Za-z0-9_-]{4,64}$/.test(value) ? value : null;
}

function matchCatalogPath<T extends { path: string }>(entries: readonly T[], requestedPath: string): T | undefined {
  const exact = entries.find(item => item.path === requestedPath);
  if (exact) return exact;
  const suffixMatches = entries.filter(item => requestedPath.endsWith(`/${item.path}`));
  return suffixMatches.length === 1 ? suffixMatches[0] : undefined;
}

export function resolveRerunHandoff(
  handoff: BatchRerunHandoff,
  agents: readonly CatalogAgent[],
  contests: readonly CatalogContest[],
): ResolvedRerunHandoff {
  const agentPaths: string[] = [];
  const contestPaths: string[] = [];
  const cellKeys: string[] = [];
  const agentSet = new Set<string>();
  const contestSet = new Set<string>();
  const cellSet = new Set<string>();
  const warningSet = new Set<string>();
  let skippedCount = 0;

  for (const pair of handoff.pairs) {
    let matchedAgent: CatalogAgent | undefined;
    if (pair.agent_path) {
      matchedAgent = matchCatalogPath(agents, pair.agent_path);
    }
    if (!matchedAgent) {
      const byId = agents.filter(item => item.id === pair.agent_id);
      matchedAgent = byId.find(item => item.valid) ?? byId[0];
    }

    let matchedContest: CatalogContest | undefined;
    if (pair.contest_path) {
      matchedContest = matchCatalogPath(contests, pair.contest_path);
    }
    if (!matchedContest) {
      const byId = contests.filter(item => item.id === pair.contest_id);
      const validById = byId.filter(item => item.valid);
      matchedContest =
        validById.find(
          item =>
            (pair.data_version === undefined || item.data_version === pair.data_version) &&
            (!pair.protocol_preset || !item.protocol_preset || item.protocol_preset === pair.protocol_preset),
        ) ??
        validById.find(item => pair.data_version === undefined || item.data_version === pair.data_version) ??
        validById[0] ??
        byId[0];
    }

    let pairValid = true;
    if (!matchedAgent) {
      warningSet.add(`未找到 Agent「${pair.agent_id}」`);
      pairValid = false;
    } else if (!matchedAgent.valid) {
      warningSet.add(`Agent「${matchedAgent.name?.trim() || matchedAgent.id}」配置无效`);
      pairValid = false;
    }

    if (!matchedContest) {
      warningSet.add(`未找到 Contest「${pair.contest_id}」`);
      pairValid = false;
    } else if (!matchedContest.valid) {
      warningSet.add(`Contest「${matchedContest.title || matchedContest.id}」配置无效`);
      pairValid = false;
    }

    if (!pairValid || !matchedAgent || !matchedContest) {
      skippedCount += 1;
      continue;
    }

    if (!agentSet.has(matchedAgent.path)) {
      agentSet.add(matchedAgent.path);
      agentPaths.push(matchedAgent.path);
    }
    if (!contestSet.has(matchedContest.path)) {
      contestSet.add(matchedContest.path);
      contestPaths.push(matchedContest.path);
    }
    const key = cellKey(matchedAgent.path, matchedContest.path);
    if (!cellSet.has(key)) {
      cellSet.add(key);
      cellKeys.push(key);
    }
  }

  return {
    agentPaths,
    contestPaths,
    cellKeys,
    matchedCount: cellKeys.length,
    skippedCount,
    warnings: [...warningSet],
  };
}

export function sanitizeBatchDraft(raw: unknown): BatchDraft {
  if (!raw || typeof raw !== 'object') return { agents: [], contests: [], cells: [] };
  const rec = raw as Partial<BatchDraft>;
  const agents = [...new Set((Array.isArray(rec.agents) ? rec.agents : []).filter((v): v is string => typeof v === 'string' && v.length > 0))];
  const contests = [...new Set((Array.isArray(rec.contests) ? rec.contests : []).filter((v): v is string => typeof v === 'string' && v.length > 0))];
  const agentSet = new Set(agents);
  const contestSet = new Set(contests);
  const cells: string[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(rec.cells) ? rec.cells : []) {
    if (typeof item !== 'string') continue;
    const pair = parseCellSafe(item);
    if (!pair) continue;
    if (!agentSet.has(pair[0]) || !contestSet.has(pair[1])) continue;
    const canonical = cellKey(pair[0], pair[1]);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      cells.push(canonical);
    }
  }
  return { agents, contests, cells };
}

export interface BatchComposerState {
  stage: BatchStage;
  view: MatrixView;
  selectedAgents: string[];
  selectedContests: string[];
  selectedCells: string[];
  repeats: number;
  concurrency: number;
  chunkSize: number | null;
  selectionGen: number;
  plan: PlanResponse | null;
  planGen: number | null;
  preflight: PreflightReport | null;
  preflightGen: number | null;
}

export type BatchComposerEvent =
  | { type: 'SET_STAGE'; stage: BatchStage }
  | { type: 'SET_VIEW'; view: MatrixView }
  | { type: 'SET_REPEATS'; repeats: number }
  | { type: 'SET_CONCURRENCY'; concurrency: number }
  | { type: 'EXECUTION_CHANGED' }
  | { type: 'SET_CHUNK_SIZE'; chunkSize: number | null }
  | { type: 'TOGGLE_AGENT'; path: string }
  | { type: 'TOGGLE_CONTEST'; path: string }
  | { type: 'REMOVE_AGENT'; path: string }
  | { type: 'REMOVE_CONTEST'; path: string }
  | { type: 'SELECT_AGENTS'; paths: string[] }
  | { type: 'SELECT_CONTESTS'; paths: string[] }
  | { type: 'TOGGLE_AGENT_GROUP'; paths: string[] }
  | { type: 'TOGGLE_CONTEST_GROUP'; paths: string[] }
  | { type: 'HYDRATE_RERUN'; agents: string[]; contests: string[]; cells: string[] }
  | { type: 'TOGGLE_CELL'; agent: string; contest: string }
  | { type: 'SET_CELL_VALUE'; agent: string; contest: string; selected: boolean }
  | { type: 'TOGGLE_CELL_GROUP'; keys: string[] }
  | { type: 'INVERT_COMPATIBLE'; compatibleKeys: string[] }
  | { type: 'SELECT_UNCOVERED'; uncoveredKeys: string[] }
  | { type: 'SET_CELLS'; keys: string[] }
  | { type: 'RECONCILE_AGENTS'; validPaths: Set<string> }
  | { type: 'RECONCILE_CONTESTS'; validPaths: Set<string> }
  | { type: 'FILTER_INCOMPATIBLE'; compatibleMap: Map<string, boolean> }
  | { type: 'ADD_PENDING'; kind: 'agent' | 'contest'; path: string; validOpposite?: Set<string> }
  | { type: 'PLAN_READY'; plan: PlanResponse; gen: number }
  | { type: 'SET_PREFLIGHT'; preflight: PreflightReport | null; gen: number };

export function createInitialBatchComposerState(draft: BatchDraft): BatchComposerState {
  const clean = sanitizeBatchDraft(draft);
  return {
    stage: 'catalog',
    view: 'matrix',
    selectedAgents: clean.agents,
    selectedContests: clean.contests,
    selectedCells: clean.cells,
    repeats: 1,
    concurrency: 1,
    chunkSize: null,
    selectionGen: 0,
    plan: null,
    planGen: null,
    preflight: null,
    preflightGen: null,
  };
}

function invalidateSelection(state: BatchComposerState): BatchComposerState {
  return {
    ...state,
    selectionGen: state.selectionGen + 1,
    plan: null,
    planGen: null,
    preflight: null,
    preflightGen: null,
    stage: state.stage === 'review' ? 'matrix' : state.stage,
  };
}

export function batchComposerReducer(
  state: BatchComposerState,
  event: BatchComposerEvent,
): BatchComposerState {
  switch (event.type) {
    case 'SET_STAGE':
      return { ...state, stage: event.stage };

    case 'SET_VIEW':
      return { ...state, view: event.view };

    case 'SET_REPEATS':
      if (event.repeats === state.repeats) return state;
      return {
        ...invalidateSelection(state),
        repeats: event.repeats,
      };

    case 'SET_CONCURRENCY':
      return { ...state, concurrency: event.concurrency };

    case 'EXECUTION_CHANGED':
      return invalidateSelection(state);

    case 'SET_CHUNK_SIZE':
      if (event.chunkSize === state.chunkSize) return state;
      return {
        ...state,
        chunkSize: event.chunkSize,
        selectionGen: state.selectionGen + 1,
        plan: null,
        planGen: null,
      };

    case 'TOGGLE_AGENT': {
      const base = invalidateSelection(state);
      const exists = base.selectedAgents.includes(event.path);
      if (exists) {
        return {
          ...base,
          selectedAgents: base.selectedAgents.filter(p => p !== event.path),
          selectedCells: base.selectedCells.filter(k => parseCell(k)[0] !== event.path),
        };
      }
      const nextCells = new Set(base.selectedCells);
      for (const contest of base.selectedContests) nextCells.add(cellKey(event.path, contest));
      return {
        ...base,
        selectedAgents: [...base.selectedAgents, event.path],
        selectedCells: [...nextCells],
      };
    }

    case 'TOGGLE_CONTEST': {
      const base = invalidateSelection(state);
      const exists = base.selectedContests.includes(event.path);
      if (exists) {
        return {
          ...base,
          selectedContests: base.selectedContests.filter(p => p !== event.path),
          selectedCells: base.selectedCells.filter(k => parseCell(k)[1] !== event.path),
        };
      }
      const nextCells = new Set(base.selectedCells);
      for (const agent of base.selectedAgents) nextCells.add(cellKey(agent, event.path));
      return {
        ...base,
        selectedContests: [...base.selectedContests, event.path],
        selectedCells: [...nextCells],
      };
    }

    case 'REMOVE_AGENT': {
      if (!state.selectedAgents.includes(event.path)) return state;
      const base = invalidateSelection(state);
      return {
        ...base,
        selectedAgents: base.selectedAgents.filter(p => p !== event.path),
        selectedCells: base.selectedCells.filter(k => parseCell(k)[0] !== event.path),
      };
    }

    case 'REMOVE_CONTEST': {
      if (!state.selectedContests.includes(event.path)) return state;
      const base = invalidateSelection(state);
      return {
        ...base,
        selectedContests: base.selectedContests.filter(p => p !== event.path),
        selectedCells: base.selectedCells.filter(k => parseCell(k)[1] !== event.path),
      };
    }

    case 'HYDRATE_RERUN': {
      const clean = sanitizeBatchDraft({
        agents: event.agents,
        contests: event.contests,
        cells: event.cells,
      });
      const base = invalidateSelection(state);
      return {
        ...base,
        stage: clean.agents.length > 0 && clean.contests.length > 0 ? 'matrix' : 'catalog',
        view: 'matrix',
        selectedAgents: clean.agents,
        selectedContests: clean.contests,
        selectedCells: clean.cells,
      };
    }

    case 'SELECT_AGENTS': {
      const toAdd = event.paths.filter(p => !state.selectedAgents.includes(p));
      if (!toAdd.length) return state;
      const base = invalidateSelection(state);
      const nextCells = new Set(base.selectedCells);
      for (const agent of toAdd) {
        for (const contest of base.selectedContests) nextCells.add(cellKey(agent, contest));
      }
      return {
        ...base,
        selectedAgents: [...base.selectedAgents, ...toAdd],
        selectedCells: [...nextCells],
      };
    }

    case 'SELECT_CONTESTS': {
      const toAdd = event.paths.filter(p => !state.selectedContests.includes(p));
      if (!toAdd.length) return state;
      const base = invalidateSelection(state);
      const nextCells = new Set(base.selectedCells);
      for (const contest of toAdd) {
        for (const agent of base.selectedAgents) nextCells.add(cellKey(agent, contest));
      }
      return {
        ...base,
        selectedContests: [...base.selectedContests, ...toAdd],
        selectedCells: [...nextCells],
      };
    }

    case 'TOGGLE_AGENT_GROUP': {
      const uniquePaths = [...new Set(event.paths)];
      if (!uniquePaths.length) return state;
      const base = invalidateSelection(state);
      const allSelected = uniquePaths.every(p => base.selectedAgents.includes(p));
      if (allSelected) {
        const removeSet = new Set(uniquePaths);
        return {
          ...base,
          selectedAgents: base.selectedAgents.filter(p => !removeSet.has(p)),
          selectedCells: base.selectedCells.filter(k => !removeSet.has(parseCell(k)[0])),
        };
      }
      const toAdd = uniquePaths.filter(p => !base.selectedAgents.includes(p));
      const nextCells = new Set(base.selectedCells);
      for (const agent of toAdd) {
        for (const contest of base.selectedContests) nextCells.add(cellKey(agent, contest));
      }
      return {
        ...base,
        selectedAgents: [...base.selectedAgents, ...toAdd],
        selectedCells: [...nextCells],
      };
    }

    case 'TOGGLE_CONTEST_GROUP': {
      const uniquePaths = [...new Set(event.paths)];
      if (!uniquePaths.length) return state;
      const base = invalidateSelection(state);
      const allSelected = uniquePaths.every(p => base.selectedContests.includes(p));
      if (allSelected) {
        const removeSet = new Set(uniquePaths);
        return {
          ...base,
          selectedContests: base.selectedContests.filter(p => !removeSet.has(p)),
          selectedCells: base.selectedCells.filter(k => !removeSet.has(parseCell(k)[1])),
        };
      }
      const toAdd = uniquePaths.filter(p => !base.selectedContests.includes(p));
      const nextCells = new Set(base.selectedCells);
      for (const contest of toAdd) {
        for (const agent of base.selectedAgents) nextCells.add(cellKey(agent, contest));
      }
      return {
        ...base,
        selectedContests: [...base.selectedContests, ...toAdd],
        selectedCells: [...nextCells],
      };
    }

    case 'TOGGLE_CELL': {
      const base = invalidateSelection(state);
      const key = cellKey(event.agent, event.contest);
      const exists = base.selectedCells.includes(key);
      return {
        ...base,
        selectedCells: exists ? base.selectedCells.filter(k => k !== key) : [...base.selectedCells, key],
      };
    }

    case 'SET_CELL_VALUE': {
      const key = cellKey(event.agent, event.contest);
      const exists = state.selectedCells.includes(key);
      if (exists === event.selected) return state;
      const base = invalidateSelection(state);
      return {
        ...base,
        selectedCells: event.selected ? [...base.selectedCells, key] : base.selectedCells.filter(k => k !== key),
      };
    }

    case 'TOGGLE_CELL_GROUP': {
      if (event.keys.length === 0) return state;
      const base = invalidateSelection(state);
      const current = new Set(base.selectedCells);
      const allSelected = event.keys.every(k => current.has(k));
      for (const k of event.keys) {
        if (allSelected) current.delete(k);
        else current.add(k);
      }
      return { ...base, selectedCells: [...current] };
    }

    case 'INVERT_COMPATIBLE': {
      if (event.compatibleKeys.length === 0) return state;
      const current = new Set(state.selectedCells);
      const next = [...new Set(event.compatibleKeys)].filter(k => !current.has(k));
      const base = invalidateSelection(state);
      return { ...base, selectedCells: next };
    }

    case 'SELECT_UNCOVERED': {
      const next = [...new Set(event.uncoveredKeys)];
      if (next.length === state.selectedCells.length && next.every(k => state.selectedCells.includes(k))) {
        return state;
      }
      const base = invalidateSelection(state);
      return { ...base, selectedCells: next };
    }

    case 'SET_CELLS': {
      const next = [...new Set(event.keys)];
      if (next.length === state.selectedCells.length && next.every(k => state.selectedCells.includes(k))) {
        return state;
      }
      const base = invalidateSelection(state);
      return { ...base, selectedCells: next };
    }

    case 'RECONCILE_AGENTS': {
      const nextAgents = state.selectedAgents.filter(p => event.validPaths.has(p));
      const nextCells = state.selectedCells.filter(k => event.validPaths.has(parseCell(k)[0]));
      if (nextAgents.length === state.selectedAgents.length && nextCells.length === state.selectedCells.length) {
        return state;
      }
      return { ...invalidateSelection(state), selectedAgents: nextAgents, selectedCells: nextCells };
    }

    case 'RECONCILE_CONTESTS': {
      const nextContests = state.selectedContests.filter(p => event.validPaths.has(p));
      const nextCells = state.selectedCells.filter(k => event.validPaths.has(parseCell(k)[1]));
      if (nextContests.length === state.selectedContests.length && nextCells.length === state.selectedCells.length) {
        return state;
      }
      return { ...invalidateSelection(state), selectedContests: nextContests, selectedCells: nextCells };
    }

    case 'FILTER_INCOMPATIBLE': {
      const nextCells = state.selectedCells.filter(k => event.compatibleMap.get(k) !== false);
      if (nextCells.length === state.selectedCells.length) return state;
      return { ...invalidateSelection(state), selectedCells: nextCells };
    }

    case 'ADD_PENDING': {
      const base = invalidateSelection(state);
      const nextCells = new Set(base.selectedCells);
      if (event.kind === 'agent') {
        const nextAgents = base.selectedAgents.includes(event.path)
          ? base.selectedAgents
          : [...base.selectedAgents, event.path];
        for (const contest of base.selectedContests) {
          if (!event.validOpposite || event.validOpposite.has(contest)) {
            nextCells.add(cellKey(event.path, contest));
          }
        }
        return {
          ...base,
          stage: 'catalog',
          selectedAgents: nextAgents,
          selectedCells: [...nextCells],
        };
      }
      const nextContests = base.selectedContests.includes(event.path)
        ? base.selectedContests
        : [...base.selectedContests, event.path];
      for (const agent of base.selectedAgents) {
        if (!event.validOpposite || event.validOpposite.has(agent)) {
          nextCells.add(cellKey(agent, event.path));
        }
      }
      return {
        ...base,
        stage: 'catalog',
        selectedContests: nextContests,
        selectedCells: [...nextCells],
      };
    }

    case 'PLAN_READY':
      if (event.gen !== state.selectionGen) return state;
      return { ...state, plan: event.plan, planGen: event.gen, preflight: null, preflightGen: null, stage: 'review' };

    case 'SET_PREFLIGHT':
      if (event.gen !== state.selectionGen) return state;
      return { ...state, preflight: event.preflight, preflightGen: event.gen };
  }
}
