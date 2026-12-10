import type { CatalogAgent, CatalogContest } from '@studio-api';
import {
  collectContestPlatforms,
  deriveAgentModelFamily,
  filterCatalogAgents,
  filterCatalogContests,
  getGroupSelectionSummary,
  groupAgentsByModelFamily,
  groupContestsByPlatform,
  isAgentAttention,
  isAgentReady,
  shouldDefaultGrouped,
} from './catalog-grouping';

function makeAgent(overrides: Partial<CatalogAgent> & { id: string; model: string }): CatalogAgent {
  return {
    path: `agents/${overrides.id}.toml`,
    harness: 'codex',
    provider: 'openai-prod',
    provider_mode: 'provider',
    provider_available: true,
    valid: true,
    issues: [],
    ...overrides,
  };
}

function makeContest(overrides: Partial<CatalogContest> & { id: string; title: string; judge_kind: string }): CatalogContest {
  return {
    path: `contests/${overrides.id}/contest.json`,
    data_version: 1,
    problem_count: 5,
    time_limit_ms: 7_200_000,
    valid: true,
    issues: [],
    ...overrides,
  };
}

describe('catalog-grouping', () => {
  describe('deriveAgentModelFamily', () => {
    it('strips namespaces, routing tags, and snapshot dates while preserving distinct models', () => {
      expect(deriveAgentModelFamily('gpt-5.3-codex')).toEqual({
        key: 'gpt-5.3-codex',
        label: 'gpt-5.3-codex',
      });
      expect(deriveAgentModelFamily('openai/gpt-5.3-codex:fast')).toEqual({
        key: 'gpt-5.3-codex',
        label: 'gpt-5.3-codex',
      });
      expect(deriveAgentModelFamily('anthropic/claude-sonnet-4-5-20250929')).toEqual({
        key: 'claude-sonnet-4-5',
        label: 'claude-sonnet-4-5',
      });
      expect(deriveAgentModelFamily('google/gemini-2.5-pro-preview-06-05')).toEqual({
        key: 'gemini-2.5-pro',
        label: 'gemini-2.5-pro',
      });
      expect(deriveAgentModelFamily('google/gemini-2.5-pro-exp-03-25')).toEqual({
        key: 'gemini-2.5-pro',
        label: 'gemini-2.5-pro',
      });
      expect(deriveAgentModelFamily('gemini-2.5-pro-exp-0325')).toEqual({
        key: 'gemini-2.5-pro',
        label: 'gemini-2.5-pro',
      });
      expect(deriveAgentModelFamily('accounts/fireworks/models/deepseek-r1-2025-05-28')).toEqual({
        key: 'deepseek-r1',
        label: 'deepseek-r1',
      });
      expect(deriveAgentModelFamily('claude-sonnet-4-5@20250929')).toEqual({
        key: 'claude-sonnet-4-5',
        label: 'claude-sonnet-4-5',
      });
      expect(deriveAgentModelFamily('o3-mini')).toEqual({ key: 'o3-mini', label: 'o3-mini' });
      expect(deriveAgentModelFamily('o3')).toEqual({ key: 'o3', label: 'o3' });
      expect(deriveAgentModelFamily('   ')).toEqual({ key: 'unknown-model', label: '未指定模型' });
    });
  });

  describe('groupAgentsByModelFamily', () => {
    it('groups variants deterministically and sorts inner variants by effort, speed_tier, harness, name', () => {
      const agents: CatalogAgent[] = [
        makeAgent({ id: 'codex-high-ultra', model: 'openai/gpt-5.3-codex:ultrafast', vendor: 'openai', reasoning_effort: 'high', speed_tier: 'ultrafast' }),
        makeAgent({ id: 'claude-med', model: 'claude-sonnet-4-5-20250929', vendor: 'anthropic', reasoning_effort: 'medium', speed_tier: 'fast' }),
        makeAgent({ id: 'codex-low-std', model: 'gpt-5.3-codex', vendor: 'openai', reasoning_effort: 'low', speed_tier: 'standard' }),
        makeAgent({ id: 'codex-high-std', model: 'gpt-5.3-codex', vendor: 'openai', reasoning_effort: 'high', speed_tier: 'standard' }),
        makeAgent({ id: 'codex-high-fast', model: 'gpt-5.3-codex', vendor: 'openai', reasoning_effort: 'high', speed_tier: 'fast' }),
        makeAgent({ id: 'claude-broken', model: 'claude-sonnet-4-5', vendor: 'anthropic', valid: false, issues: ['Missing provider'] }),
        makeAgent({ id: 'claude-legacy', model: 'claude-sonnet-4-5', vendor: 'anthropic', provider_mode: 'legacy_env', credential_ready: false }),
      ];

      const groups = groupAgentsByModelFamily(agents);
      expect(groups.map(g => g.key)).toEqual(['claude-sonnet-4-5', 'gpt-5.3-codex']);

      const codexGroup = groups[1]!;
      expect(codexGroup.items.map(a => a.id)).toEqual([
        'codex-low-std',
        'codex-high-std',
        'codex-high-fast',
        'codex-high-ultra',
      ]);
      expect(codexGroup.efforts).toEqual(['low', 'high']);
      expect(codexGroup.speedTiers).toEqual(['standard', 'fast', 'ultrafast']);
      expect(codexGroup.vendors).toEqual(['openai']);
      expect(codexGroup.validCount).toBe(4);
      expect(codexGroup.invalidCount).toBe(0);

      const claudeGroup = groups[0]!;
      expect(claudeGroup.validCount).toBe(2);
      expect(claudeGroup.invalidCount).toBe(1);
      expect(claudeGroup.legacyCount).toBe(1);
    });
  });

  describe('filterCatalogAgents', () => {
    const agents: CatalogAgent[] = [
      makeAgent({ id: 'codex-std', name: 'Codex Low', model: 'gpt-5.3-codex', vendor: 'openai', harness: 'codex', reasoning_effort: 'low' }),
      makeAgent({ id: 'codex-fast', name: 'Codex Fast', model: 'gpt-5.3-codex', vendor: 'openai', harness: 'codex', reasoning_effort: 'high', speed_tier: 'fast' }),
      makeAgent({ id: 'builtin-ultra', name: 'Builtin Ultra', model: 'o4-mini', vendor: 'openai', harness: 'builtin-responses', speed_tier: 'ultrafast' }),
      makeAgent({ id: 'legacy-claude', model: 'claude-sonnet-4-5', vendor: 'anthropic', provider_mode: 'legacy_env', credential_ready: true }),
      makeAgent({ id: 'broken-agent', model: 'gemini-2.5-pro', vendor: 'google', valid: false, provider_available: false, issues: ['Bad config'] }),
    ];

    it('identifies ready vs attention agents accurately', () => {
      expect(isAgentReady(agents[0]!)).toBe(true);
      expect(isAgentReady(agents[3]!)).toBe(false);
      expect(isAgentAttention(agents[3]!)).toBe(true);
      expect(isAgentAttention(agents[4]!)).toBe(true);
    });

    it('composes query, speedTier, harness, vendor, and readiness status filters', () => {
      expect(filterCatalogAgents(agents, { speedTier: 'standard' }).map(a => a.id)).toEqual([
        'codex-std',
        'legacy-claude',
        'broken-agent',
      ]);
      expect(filterCatalogAgents(agents, { speedTier: 'fast' }).map(a => a.id)).toEqual(['codex-fast']);
      expect(filterCatalogAgents(agents, { harness: 'builtin-responses' }).map(a => a.id)).toEqual(['builtin-ultra']);
      expect(filterCatalogAgents(agents, { status: 'ready' }).map(a => a.id)).toEqual([
        'codex-std',
        'codex-fast',
        'builtin-ultra',
      ]);
      expect(filterCatalogAgents(agents, { status: 'attention' }).map(a => a.id)).toEqual([
        'legacy-claude',
        'broken-agent',
      ]);
      expect(filterCatalogAgents(agents, { query: 'gpt-5.3', speedTier: 'fast', status: 'ready' }).map(a => a.id)).toEqual([
        'codex-fast',
      ]);
      expect(filterCatalogAgents(agents, { vendor: 'anthropic' }).map(a => a.id)).toEqual(['legacy-claude']);
    });
  });

  describe('groupContestsByPlatform & filterCatalogContests', () => {
    const contests: CatalogContest[] = [
      makeContest({ id: 'local-2', title: 'Local Final B', judge_kind: 'local', scoring_mode: 'icpc', problem_count: 4 }),
      makeContest({ id: 'cf-2050', title: 'Codeforces Round 2050', judge_kind: 'codeforces', scoring_mode: 'cf', problem_count: 6, protocol_preset: 'cf-2h' }),
      makeContest({ id: 'cf-gym', title: 'CF Gym ICPC Regional', judge_kind: 'codeforces', scoring_mode: 'icpc', problem_count: 11, protocol_preset: 'icpc-5h' }),
      makeContest({ id: 'qoj-99', title: 'QOJ EC-Final', judge_kind: 'qoj', scoring_mode: 'icpc', problem_count: 13 }),
      makeContest({ id: 'vj-1', title: 'VJudge Training', judge_kind: 'vjudge', scoring_mode: 'ioi', problem_count: 3, valid: false, issues: ['Missing PDF'] }),
      makeContest({ id: 'local-1', title: 'Local Final A', judge_kind: 'local', scoring_mode: 'ioi', problem_count: 5 }),
    ];

    it('groups contests in canonical platform order with scoring breakdown and problem totals', () => {
      const groups = groupContestsByPlatform(contests);
      expect(groups.map(g => g.key)).toEqual(['codeforces', 'qoj', 'vjudge', 'local']);
      expect(groups.map(g => g.label)).toEqual(['Codeforces', 'QOJ', 'VJudge', '本地答案']);

      const cf = groups[0]!;
      expect(cf.items.map(c => c.id)).toEqual(['cf-gym', 'cf-2050']);
      expect(cf.totalProblems).toBe(17);
      expect(cf.scoringBreakdown).toEqual([
        { mode: 'cf', label: 'CF', count: 1 },
        { mode: 'icpc', label: 'ICPC', count: 1 },
      ]);
      expect(cf.protocolPresets).toEqual(['cf-2h', 'icpc-5h']);

      const vj = groups[2]!;
      expect(vj.invalidCount).toBe(1);
      expect(vj.validCount).toBe(0);
    });

    it('filters contests by query (including localized platform label), platform, scoringMode, and status', () => {
      expect(filterCatalogContests(contests, { query: '本地答案' }).map(c => c.id)).toEqual(['local-2', 'local-1']);
      expect(filterCatalogContests(contests, { platform: 'codeforces', scoringMode: 'cf' }).map(c => c.id)).toEqual(['cf-2050']);
      expect(filterCatalogContests(contests, { scoringMode: 'icpc' }).map(c => c.id)).toEqual(['local-2', 'cf-gym', 'qoj-99']);
      expect(filterCatalogContests(contests, { status: 'invalid' }).map(c => c.id)).toEqual(['vj-1']);
      expect(filterCatalogContests(contests, { status: 'ready', platform: 'vjudge' })).toEqual([]);
    });

    it('collects canonical platforms plus any custom platforms', () => {
      const custom = [...contests, makeContest({ id: 'atcoder-1', title: 'ABC 400', judge_kind: 'atcoder' })];
      expect(collectContestPlatforms(custom)).toEqual(['codeforces', 'qoj', 'vjudge', 'hydro', 'local', 'atcoder']);
    });
  });

  describe('shouldDefaultGrouped & getGroupSelectionSummary', () => {
    it('defaults to grouped only when at least 2 items share a group', () => {
      expect(shouldDefaultGrouped([{ items: [1] }, { items: [2] }])).toBe(false);
      expect(shouldDefaultGrouped([{ items: [1, 2] }, { items: [3] }])).toBe(true);
      expect(shouldDefaultGrouped([])).toBe(false);
    });

    it('computes tri-state selection summary ignoring invalid items', () => {
      const items = [
        { path: 'a', valid: true },
        { path: 'b', valid: true },
        { path: 'c', valid: false },
      ];
      expect(getGroupSelectionSummary(items, new Set())).toEqual({
        state: 'unchecked',
        checkedCount: 0,
        validCount: 2,
        validPaths: ['a', 'b'],
        disabled: false,
      });
      expect(getGroupSelectionSummary(items, new Set(['a']))).toEqual({
        state: 'indeterminate',
        checkedCount: 1,
        validCount: 2,
        validPaths: ['a', 'b'],
        disabled: false,
      });
      expect(getGroupSelectionSummary(items, new Set(['a', 'b']))).toEqual({
        state: 'checked',
        checkedCount: 2,
        validCount: 2,
        validPaths: ['a', 'b'],
        disabled: false,
      });
      expect(getGroupSelectionSummary([{ path: 'c', valid: false }], new Set())).toEqual({
        state: 'unchecked',
        checkedCount: 0,
        validCount: 0,
        validPaths: [],
        disabled: true,
      });
    });
  });
});
