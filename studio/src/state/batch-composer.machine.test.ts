import type { CatalogAgent, CatalogContest, PlanResponse } from '@studio-api';
import {
  batchComposerReducer,
  cellKey,
  createInitialBatchComposerState,
  createRerunHandoff,
  extractRerunToken,
  readRerunHandoff,
  resolveRerunHandoff,
  sanitizeBatchDraft,
} from './batch-composer.machine';

const fakePlan: PlanResponse = {
  token: '11111111-1111-4111-8111-111111111111',
  jobs: [{ agent_id: 'a', agent_revision: 'r'.repeat(64), contest_id: 'c', data_version: 1 }],
};

describe('batchComposerReducer', () => {
  it('prunes deleted/invalid agents and contests from draft selections', () => {
    let s = createInitialBatchComposerState({
      agents: ['agents/a.toml', 'agents/deleted.toml'],
      contests: ['contests/c.json', 'contests/broken.json'],
      cells: [
        cellKey('agents/a.toml', 'contests/c.json'),
        cellKey('agents/deleted.toml', 'contests/broken.json'),
      ],
    });
    s = batchComposerReducer(s, { type: 'RECONCILE_AGENTS', validPaths: new Set(['agents/a.toml']) });
    s = batchComposerReducer(s, { type: 'RECONCILE_CONTESTS', validPaths: new Set(['contests/c.json']) });
    expect(s.selectedAgents).toEqual(['agents/a.toml']);
    expect(s.selectedContests).toEqual(['contests/c.json']);
    expect(s.selectedCells).toEqual([cellKey('agents/a.toml', 'contests/c.json')]);
  });

  it('discards stale PLAN_READY and invalidates existing plan when FILTER_INCOMPATIBLE removes cells', () => {
    let s = createInitialBatchComposerState({
      agents: ['agents/a.toml'],
      contests: ['contests/c.json'],
      cells: [cellKey('agents/a.toml', 'contests/c.json')],
    });
    const gen0 = s.selectionGen;
    // User toggles cell while plan request is in-flight
    s = batchComposerReducer(s, { type: 'TOGGLE_CELL', agent: 'agents/a.toml', contest: 'contests/c.json' });
    // Late plan response from gen0 MUST be ignored
    s = batchComposerReducer(s, { type: 'PLAN_READY', plan: fakePlan, gen: gen0 });
    expect(s.plan).toBeNull();
    expect(s.stage).not.toBe('review');

    // Re-select and accept plan at current gen
    s = batchComposerReducer(s, { type: 'TOGGLE_CELL', agent: 'agents/a.toml', contest: 'contests/c.json' });
    s = batchComposerReducer(s, { type: 'PLAN_READY', plan: fakePlan, gen: s.selectionGen });
    expect(s.plan).toEqual(fakePlan);
    expect(s.stage).toBe('review');

    // Incompatible filter removes the cell AND MUST invalidate the plan
    s = batchComposerReducer(s, {
      type: 'FILTER_INCOMPATIBLE',
      compatibleMap: new Map([[cellKey('agents/a.toml', 'contests/c.json'), false]]),
    });
    expect(s.selectedCells).toEqual([]);
    expect(s.plan).toBeNull();
    expect(s.stage).toBe('matrix');
  });

  it('sanitizes malformed sessionStorage draft entries safely without throwing', () => {
    const clean = sanitizeBatchDraft({
      agents: ['agents/a.toml', 123, ''],
      contests: ['contests/c.json'],
      cells: ['{broken-json', JSON.stringify(['only-one']), cellKey('agents/a.toml', 'contests/c.json'), cellKey('agents/ghost.toml', 'contests/c.json')],
    });
    expect(clean).toEqual({
      agents: ['agents/a.toml'],
      contests: ['contests/c.json'],
      cells: [cellKey('agents/a.toml', 'contests/c.json')],
    });
  });

  it('adds pending agent via URL param and pairs only against valid contests', () => {
    let s = createInitialBatchComposerState({
      agents: [],
      contests: ['contests/valid.json', 'contests/stale.json'],
      cells: [],
    });
    s = batchComposerReducer(s, {
      type: 'ADD_PENDING',
      kind: 'agent',
      path: 'agents/fresh.toml',
      validOpposite: new Set(['contests/valid.json']),
    });
    expect(s.selectedAgents).toEqual(['agents/fresh.toml']);
    expect(s.selectedCells).toEqual([cellKey('agents/fresh.toml', 'contests/valid.json')]);
  });

  it('supports idempotent SET_CELL_VALUE for drag-to-paint without redundant generation bumps', () => {
    const k1 = cellKey('agents/a.toml', 'contests/c1.json');
    const k2 = cellKey('agents/a.toml', 'contests/c2.json');
    let s = createInitialBatchComposerState({
      agents: ['agents/a.toml'],
      contests: ['contests/c1.json', 'contests/c2.json'],
      cells: [k1],
    });
    const gen0 = s.selectionGen;
    // Selecting an already-selected cell is a no-op
    const same = batchComposerReducer(s, { type: 'SET_CELL_VALUE', agent: 'agents/a.toml', contest: 'contests/c1.json', selected: true });
    expect(same).toBe(s);
    expect(same.selectionGen).toBe(gen0);

    // Selecting an unselected cell adds it and bumps selectionGen
    s = batchComposerReducer(s, { type: 'SET_CELL_VALUE', agent: 'agents/a.toml', contest: 'contests/c2.json', selected: true });
    expect(s.selectedCells).toEqual([k1, k2]);
    expect(s.selectionGen).toBe(gen0 + 1);

    // Deselecting an unselected cell is a no-op
    s = batchComposerReducer(s, { type: 'SET_CELL_VALUE', agent: 'agents/a.toml', contest: 'contests/c2.json', selected: false });
    expect(s.selectedCells).toEqual([k1]);
    const sameDeselect = batchComposerReducer(s, { type: 'SET_CELL_VALUE', agent: 'agents/a.toml', contest: 'contests/c2.json', selected: false });
    expect(sameDeselect).toBe(s);
  });

  it('supports INVERT_COMPATIBLE and SELECT_UNCOVERED presets cleanly', () => {
    const k1 = cellKey('agents/a.toml', 'contests/c1.json');
    const k2 = cellKey('agents/a.toml', 'contests/c2.json');
    const k3 = cellKey('agents/b.toml', 'contests/c1.json');
    let s = createInitialBatchComposerState({
      agents: ['agents/a.toml', 'agents/b.toml'],
      contests: ['contests/c1.json', 'contests/c2.json'],
      cells: [k1],
    });
    s = batchComposerReducer(s, { type: 'INVERT_COMPATIBLE', compatibleKeys: [k1, k2, k3] });
    expect(s.selectedCells).toEqual([k2, k3]);

    // Empty compatible list is a no-op
    const unchangedInvert = batchComposerReducer(s, { type: 'INVERT_COMPATIBLE', compatibleKeys: [] });
    expect(unchangedInvert).toBe(s);

    // SELECT_UNCOVERED selects deduplicated uncovered cells and is idempotent
    s = batchComposerReducer(s, { type: 'SELECT_UNCOVERED', uncoveredKeys: [k1, k3, k1] });
    expect(s.selectedCells).toEqual([k1, k3]);
    const unchangedUncovered = batchComposerReducer(s, { type: 'SELECT_UNCOVERED', uncoveredKeys: [k3, k1] });
    expect(unchangedUncovered).toBe(s);
  });

  it('hydrates exact sparse rerun pairs into Step 2 matrix without expanding full Cartesian product', () => {
    const kA1 = cellKey('agents/a.toml', 'contests/c1.json');
    const kB2 = cellKey('agents/b.toml', 'contests/c2.json');
    let s = createInitialBatchComposerState({
      agents: ['agents/old.toml'],
      contests: ['contests/old.json'],
      cells: [cellKey('agents/old.toml', 'contests/old.json')],
    });
    s = batchComposerReducer(s, { type: 'PLAN_READY', plan: fakePlan, gen: s.selectionGen });
    expect(s.stage).toBe('review');

    s = batchComposerReducer(s, {
      type: 'HYDRATE_RERUN',
      agents: ['agents/a.toml', 'agents/b.toml'],
      contests: ['contests/c1.json', 'contests/c2.json'],
      cells: [kA1, kB2],
    });
    expect(s.stage).toBe('matrix');
    expect(s.view).toBe('matrix');
    expect(s.plan).toBeNull();
    expect(s.selectedAgents).toEqual(['agents/a.toml', 'agents/b.toml']);
    expect(s.selectedContests).toEqual(['contests/c1.json', 'contests/c2.json']);
    // Only the 2 sparse diagonal pairs, NOT all 4 Cartesian cells
    expect(s.selectedCells).toEqual([kA1, kB2]);
    expect(s.selectedCells).not.toContain(cellKey('agents/a.toml', 'contests/c2.json'));
    expect(s.selectedCells).not.toContain(cellKey('agents/b.toml', 'contests/c1.json'));
  });

  it('supports in-place Step 2 add/remove of agents and contests while preserving existing sparse edits', () => {
    const kA1 = cellKey('agents/a.toml', 'contests/c1.json');
    const kB2 = cellKey('agents/b.toml', 'contests/c2.json');
    let s = createInitialBatchComposerState({
      agents: ['agents/a.toml', 'agents/b.toml'],
      contests: ['contests/c1.json', 'contests/c2.json'],
      cells: [kA1, kB2],
    });
    s = batchComposerReducer(s, { type: 'SET_STAGE', stage: 'matrix' });

    // Adding a third agent appends its cells without modifying existing sparse cells for a & b
    s = batchComposerReducer(s, { type: 'TOGGLE_AGENT', path: 'agents/c.toml' });
    expect(s.stage).toBe('matrix');
    expect(s.selectedAgents).toEqual(['agents/a.toml', 'agents/b.toml', 'agents/c.toml']);
    expect(s.selectedCells).toEqual([
      kA1,
      kB2,
      cellKey('agents/c.toml', 'contests/c1.json'),
      cellKey('agents/c.toml', 'contests/c2.json'),
    ]);

    // Removing agent b cleanly strips only b's cells and is idempotent
    s = batchComposerReducer(s, { type: 'REMOVE_AGENT', path: 'agents/b.toml' });
    expect(s.selectedAgents).toEqual(['agents/a.toml', 'agents/c.toml']);
    expect(s.selectedCells).toEqual([
      kA1,
      cellKey('agents/c.toml', 'contests/c1.json'),
      cellKey('agents/c.toml', 'contests/c2.json'),
    ]);
    const sameAfterDuplicateRemove = batchComposerReducer(s, { type: 'REMOVE_AGENT', path: 'agents/b.toml' });
    expect(sameAfterDuplicateRemove).toBe(s);

    // Removing contest c2 strips only c2's cells while keeping c1 cells intact
    s = batchComposerReducer(s, { type: 'REMOVE_CONTEST', path: 'contests/c2.json' });
    expect(s.selectedContests).toEqual(['contests/c1.json']);
    expect(s.selectedCells).toEqual([kA1, cellKey('agents/c.toml', 'contests/c1.json')]);
  });

  it('persists, parses and resolves rerun handoffs including missing/invalid warnings', () => {
    const store = new Map<string, string>();
    const mockStorage = {
      get length() { return store.size; },
      key: (i: number) => [...store.keys()][i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };

    const token = createRerunHandoff(
      [
        { agent_id: 'a1', contest_id: 'c1', data_version: 2 },
        { agent_id: 'a1', contest_id: 'c1', data_version: 2 }, // duplicate
        { agent_id: 'a2', contest_id: 'c2' },
        { agent_id: 'missing-agent', contest_id: 'c1' },
        { agent_id: 'broken-agent', contest_id: 'c1' },
      ],
      mockStorage,
    );

    expect(extractRerunToken(`#rerun=${token}`)).toBe(token);
    expect(extractRerunToken(`rerun=${token}`)).toBe(token);
    expect(extractRerunToken(`?foo=1&rerun=${token}`)).toBe(token);
    expect(extractRerunToken('')).toBeNull();

    const handoff = readRerunHandoff(token, mockStorage);
    expect(handoff).not.toBeNull();
    expect(handoff!.pairs).toHaveLength(4);

    const catalogAgents: CatalogAgent[] = [
      { id: 'a1', name: 'Agent One', path: 'agents/a1.toml', model: 'm1', harness: 'codex', provider_available: true, valid: true, issues: [] },
      { id: 'a2', name: 'Agent Two', path: 'agents/a2.toml', model: 'm2', harness: 'codex', provider_available: true, valid: true, issues: [] },
      { id: 'broken-agent', name: 'Broken Agent', path: 'agents/broken.toml', model: 'm3', harness: 'codex', provider_available: false, valid: false, issues: ['invalid'] },
    ];
    const catalogContests: CatalogContest[] = [
      { id: 'c1', path: 'contests/c1-v1.json', title: 'Contest 1 v1', data_version: 1, judge_kind: 'local', problem_count: 3, time_limit_ms: 1_800_000, valid: true, issues: [] },
      { id: 'c1', path: 'contests/c1-v2.json', title: 'Contest 1 v2', data_version: 2, judge_kind: 'local', problem_count: 3, time_limit_ms: 1_800_000, valid: true, issues: [] },
      { id: 'c2', path: 'contests/c2.json', title: 'Contest 2', data_version: 1, judge_kind: 'codeforces', problem_count: 6, time_limit_ms: 7_200_000, valid: true, issues: [] },
    ];

    const resolved = resolveRerunHandoff(handoff!, catalogAgents, catalogContests);
    expect(resolved.agentPaths).toEqual(['agents/a1.toml', 'agents/a2.toml']);
    expect(resolved.contestPaths).toEqual(['contests/c1-v2.json', 'contests/c2.json']);
    expect(resolved.cellKeys).toEqual([
      cellKey('agents/a1.toml', 'contests/c1-v2.json'),
      cellKey('agents/a2.toml', 'contests/c2.json'),
    ]);
    expect(resolved.matchedCount).toBe(2);
    expect(resolved.skippedCount).toBe(2);
    expect(resolved.warnings).toEqual([
      '未找到 Agent「missing-agent」',
      'Agent「Broken Agent」配置无效',
    ]);
  });

  it('TOGGLE_AGENT_GROUP and TOGGLE_CONTEST_GROUP atomically select all or deselect all in a group', () => {
    let state = createInitialBatchComposerState({ agents: ['a1'], contests: ['c1', 'c2'], cells: [cellKey('a1', 'c1')] });

    // Partial selection -> selects entire agent group and connects newly added agents to existing contests
    state = batchComposerReducer(state, { type: 'TOGGLE_AGENT_GROUP', paths: ['a1', 'a2', 'a3'] });
    expect(state.selectedAgents).toEqual(['a1', 'a2', 'a3']);
    expect(state.selectedCells).toEqual(
      expect.arrayContaining([
        cellKey('a1', 'c1'),
        cellKey('a2', 'c1'),
        cellKey('a2', 'c2'),
        cellKey('a3', 'c1'),
        cellKey('a3', 'c2'),
      ]),
    );
    // Existing sparse selection for a1 is preserved (a1 x c2 was not force-added)
    expect(state.selectedCells).not.toContain(cellKey('a1', 'c2'));

    // All selected -> deselects entire agent group and removes its cells
    state = batchComposerReducer(state, { type: 'TOGGLE_AGENT_GROUP', paths: ['a1', 'a2', 'a3'] });
    expect(state.selectedAgents).toEqual([]);
    expect(state.selectedCells).toEqual([]);

    // Contest group toggle: adds all contests in group, then removes them
    state = batchComposerReducer(state, { type: 'TOGGLE_AGENT', path: 'a1' });
    state = batchComposerReducer(state, { type: 'TOGGLE_CONTEST_GROUP', paths: ['c1', 'c3'] });
    expect(state.selectedContests).toEqual(['c1', 'c2', 'c3']);
    expect(state.selectedCells).toContain(cellKey('a1', 'c3'));

    state = batchComposerReducer(state, { type: 'TOGGLE_CONTEST_GROUP', paths: ['c1', 'c3'] });
    expect(state.selectedContests).toEqual(['c2']);
    expect(state.selectedCells).toEqual([cellKey('a1', 'c2')]);
  });
});
