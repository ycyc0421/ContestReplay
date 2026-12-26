import { describe, expect, it } from 'vitest';
import { makeVmFingerprint } from '../test/vm-fingerprint';
import type { NormalizedResult } from './results-schema';
import {
  extractContestBaselines,
  scoreResult,
  verifyRunConsistency,
} from './scoring';
import { buildLeaderboard, inspectImportedResults } from './leaderboard';
import { buildGhostRaceTimeline } from './ghost-race';

const DIGEST_1 = '1'.repeat(64);
const DIGEST_2 = '2'.repeat(64);
const REV_GPT_FAST = '3'.repeat(64);
const REV_GPT_STD = '4'.repeat(64);
const REV_CLAUDE_STD = '5'.repeat(64);
const REV_IMPORT_SELF = '6'.repeat(64);
const REV_IMPORT_LEGACY = '7'.repeat(64);
const DIGEST_DIFF = '9'.repeat(64);

function makeRun(overrides: Partial<NormalizedResult> & { run_id: string; agent_id: string }): NormalizedResult {
  return {
    schema_version: 3,
    source: 'official',
    contest_id: 'icpc-2025',
    contest_title: 'ICPC 2025 Test',
    data_version: 2,
    contest_revision: DIGEST_1,
    protocol_id: 'codex-pdf-pages-mcp',
    protocol_version: 1,
    protocol_sha256: DIGEST_2,
    protocol_preset: 'icpc-5h',
    scoring_mode: 'icpc',
    points_known: true,
    agent_name: overrides.agent_name ?? overrides.agent_id,
    agent_revision: REV_GPT_FAST,
    harness: { kind: 'codex', version: '0.170.0' },
    model: {
      requested: 'gpt-5.3-codex',
      observed: ['gpt-5.3-codex'],
      family: 'gpt-5.3-codex',
      vendor: 'openai',
      reasoning_effort: 'high',
      speed_tier: 'standard',
    },
    modelFamily: { key: 'gpt-5.3-codex', label: 'gpt-5.3-codex' },
    score: 2,
    max_score: 5,
    total_problems: 5,
    submissions: [],
    ...overrides,
  };
}

describe('multi-scoring engine (ICPC / IOI / Codeforces) & per-problem breakdown', () => {
  it('calculates ICPC solved count, penalty minutes, non-penalized exclusions, and annotated submission timeline', () => {
    const run = makeRun({
      run_id: '10000000-0000-4000-8000-000000000001',
      agent_id: 'icpc-a',
      submissions: [
        // Problem A: CE (not penalized) -> WA (+20) -> AC at 15m -> 15 + 20 = 35 min
        { id: 's1', problem_id: 'A', elapsed_ms: 5 * 60_000, verdict: 'CE', language: 'cpp20' },
        { id: 's2', problem_id: 'A', elapsed_ms: 10 * 60_000, verdict: 'WA', language: 'cpp20' },
        { id: 's3', problem_id: 'A', elapsed_ms: 15 * 60_000 + 45_000, verdict: 'AC', language: 'cpp20' },
        // Post-AC submission should be ignored
        { id: 's4', problem_id: 'A', elapsed_ms: 20 * 60_000, verdict: 'WA', language: 'cpp20' },
        // Problem B: invalid_submission & SKIPPED (not penalized) -> AC at 40m -> 40 min
        { id: 's5', problem_id: 'B', elapsed_ms: 30 * 60_000, verdict: 'invalid_submission' },
        { id: 's6', problem_id: 'B', elapsed_ms: 35 * 60_000, verdict: 'SKIPPED' },
        { id: 's7', problem_id: 'B', elapsed_ms: 40 * 60_000, verdict: 'accepted' },
        // Problem C: unsolved TLE should NOT add penalty
        { id: 's8', problem_id: 'C', elapsed_ms: 50 * 60_000, verdict: 'TLE' },
      ],
    });

    const scored = scoreResult(run, 'icpc');
    expect(scored.scoring_unavailable).toBeUndefined();
    expect(scored.solved).toBe(2);
    expect(scored.primary).toBe(2);
    expect(scored.penalty_minutes).toBe(75);
    expect(scored.per_problem.A?.attempts_before_ac).toBe(1);
    expect(scored.per_problem.A?.non_penalized_before_ac).toBe(1);
    expect(scored.per_problem.A?.penalty_minutes).toBe(35);
    expect(scored.per_problem.A?.submissions.map(s => s.note)).toEqual([
      '不计罚时',
      '+20 min',
      '首过计 15m',
      'AC 后忽略',
    ]);
    expect(scored.per_problem.B?.attempts_before_ac).toBe(0);
    expect(scored.per_problem.B?.non_penalized_before_ac).toBe(2);
    expect(scored.per_problem.C?.solved).toBe(false);
    expect(scored.per_problem.C?.last_verdict).toBe('TLE');
  });

  it('calculates IOI best per-problem score sum and last improvement time', () => {
    const run = makeRun({
      run_id: '10000000-0000-4000-8000-000000000002',
      agent_id: 'ioi-a',
      scoring_mode: 'ioi',
      score: 170,
      max_score: 200,
      submissions: [
        { id: 's1', problem_id: 'P1', elapsed_ms: 10 * 60_000, verdict: 'PARTIAL', score: 40, max_points: 100 },
        { id: 's2', problem_id: 'P1', elapsed_ms: 30 * 60_000, verdict: 'AC', score: 100, max_points: 100 },
        // Lower score after 100 must NOT advance lastImproveMs
        { id: 's3', problem_id: 'P1', elapsed_ms: 90 * 60_000, verdict: 'PARTIAL', score: 60, max_points: 100 },
        { id: 's4', problem_id: 'P2', elapsed_ms: 50 * 60_000, verdict: 'PARTIAL', score: 70, max_points: 100 },
      ],
    });

    const scored = scoreResult(run, 'ioi');
    expect(scored.primary).toBe(170);
    expect(scored.solved).toBe(1);
    expect(scored.tie_break_ms).toBe(50 * 60_000);
    expect(scored.per_problem.P2?.points).toBe(70);
    expect(scored.per_problem.P2?.max_points).toBe(100);
    expect(scored.scoring_unavailable).toBeUndefined();
  });

  it('calculates Codeforces dynamic points and flags points_known=false cleanly', () => {
    const cfRun = makeRun({
      run_id: '10000000-0000-4000-8000-000000000003',
      agent_id: 'cf-a',
      scoring_mode: 'cf',
      points_known: true,
      submissions: [
        { id: 's1', problem_id: 'A', elapsed_ms: 10 * 60_000, verdict: 'AC', max_points: 500 },
        { id: 's2', problem_id: 'B', elapsed_ms: 20 * 60_000, verdict: 'WA', max_points: 1000 },
        { id: 's3', problem_id: 'B', elapsed_ms: 25 * 60_000, verdict: 'AC', max_points: 1000 },
      ],
    });

    const scored = scoreResult(cfRun, 'cf');
    expect(scored.primary).toBe(1330);
    expect(scored.solved).toBe(2);
    expect(scored.per_problem.B?.cf_base_points).toBe(1000);
    expect(scored.per_problem.B?.cf_wrong_deduction).toBe(50);

    const unknownPts = makeRun({
      run_id: '10000000-0000-4000-8000-000000000004',
      agent_id: 'cf-unknown',
      scoring_mode: 'cf',
      points_known: false,
      submissions: [{ id: 's1', problem_id: 'A', elapsed_ms: 10 * 60_000, verdict: 'AC', max_points: 500 }],
    });
    const scoredUnknown = scoreResult(unknownPts, 'cf');
    expect(scoredUnknown.scoring_unavailable).toBe(true);
    expect(scoredUnknown.caveat).toContain('points_known=false');
  });
});

describe('Policy A two-layer merging (Repeat Aggregation + School/Team Rank), First Blood, and Duplicate Conflicts', () => {
  const officialRuns: NormalizedResult[] = [
    // Repeat Run #2 (worse penalty) inserted BEFORE Best Run #1 to prove best-first sorting!
    makeRun({
      run_id: '20000000-0000-4000-8000-000000000012',
      agent_id: 'gpt-high-fast',
      agent_name: 'GPT-5.3 · High (Fast)',
      agent_revision: REV_GPT_FAST,
      model: { requested: 'gpt-5.3-codex', observed: ['gpt-5.3-codex'], vendor: 'openai', reasoning_effort: 'high', speed_tier: 'fast' },
      modelFamily: { key: 'gpt-5.3-codex', label: 'gpt-5.3-codex' },
      score: 4,
      submissions: [
        { id: 'r2-1', problem_id: 'A', elapsed_ms: 8 * 60_000, verdict: 'AC' },
        { id: 'r2-2', problem_id: 'B', elapsed_ms: 18 * 60_000, verdict: 'AC' },
        { id: 'r2-3', problem_id: 'C', elapsed_ms: 28 * 60_000, verdict: 'AC' },
        { id: 'r2-4', problem_id: 'D', elapsed_ms: 48 * 60_000, verdict: 'AC' },
      ],
    }),
    // Repeat Run #1 (Best Run)
    makeRun({
      run_id: '20000000-0000-4000-8000-000000000001',
      agent_id: 'gpt-high-fast',
      agent_name: 'GPT-5.3 · High (Fast)',
      agent_revision: REV_GPT_FAST,
      model: { requested: 'gpt-5.3-codex', observed: ['gpt-5.3-codex'], vendor: 'openai', reasoning_effort: 'high', speed_tier: 'fast' },
      modelFamily: { key: 'gpt-5.3-codex', label: 'gpt-5.3-codex' },
      score: 4,
      submissions: [
        { id: 'a1', problem_id: 'A', elapsed_ms: 5 * 60_000, verdict: 'AC' },
        { id: 'a2', problem_id: 'B', elapsed_ms: 12 * 60_000, verdict: 'AC' },
        { id: 'a3', problem_id: 'C', elapsed_ms: 20 * 60_000, verdict: 'AC' },
        { id: 'a4', problem_id: 'D', elapsed_ms: 35 * 60_000, verdict: 'AC' },
      ],
    }),
    // Distinct config for same model family (Standard)
    makeRun({
      run_id: '20000000-0000-4000-8000-000000000002',
      agent_id: 'gpt-high-std',
      agent_name: 'GPT-5.3 · High (Std)',
      agent_revision: REV_GPT_STD,
      model: { requested: 'gpt-5.3-codex', observed: ['gpt-5.3-codex'], vendor: 'openai', reasoning_effort: 'high', speed_tier: 'standard' },
      modelFamily: { key: 'gpt-5.3-codex', label: 'gpt-5.3-codex' },
      score: 3,
      submissions: [
        { id: 'b1', problem_id: 'A', elapsed_ms: 8 * 60_000, verdict: 'AC' },
        { id: 'b2', problem_id: 'B', elapsed_ms: 18 * 60_000, verdict: 'AC' },
        { id: 'b3', problem_id: 'C', elapsed_ms: 30 * 60_000, verdict: 'AC' },
      ],
    }),
    // Claude ties First Blood on Problem A at 5 min!
    makeRun({
      run_id: '20000000-0000-4000-8000-000000000003',
      agent_id: 'claude-high-std',
      agent_name: 'Claude 4.5 · High',
      agent_revision: REV_CLAUDE_STD,
      model: { requested: 'claude-sonnet-4-5', observed: ['claude-sonnet-4-5'], vendor: 'anthropic', reasoning_effort: 'high', speed_tier: 'standard' },
      modelFamily: { key: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5' },
      score: 3,
      submissions: [
        { id: 'c1', problem_id: 'A', elapsed_ms: 5 * 60_000, verdict: 'AC' },
        { id: 'c2', problem_id: 'B', elapsed_ms: 22 * 60_000, verdict: 'AC' },
        { id: 'c3', problem_id: 'C', elapsed_ms: 15 * 60_000, verdict: 'AC' },
      ],
    }),
  ];

  const consistentImport = makeRun({
    run_id: '30000000-0000-4000-8000-000000000001',
    source: 'imported',
    agent_id: 'my-self-run',
    agent_name: '我的自跑 Codex',
    agent_revision: REV_IMPORT_SELF,
    score: 3,
    submissions: [
      { id: 'm1', problem_id: 'A', elapsed_ms: 6 * 60_000, verdict: 'AC' },
      { id: 'm2', problem_id: 'B', elapsed_ms: 15 * 60_000, verdict: 'AC' },
      { id: 'm3', problem_id: 'C', elapsed_ms: 25 * 60_000, verdict: 'AC' },
    ],
  });

  const mismatchedImport = makeRun({
    run_id: '30000000-0000-4000-8000-000000000002',
    source: 'imported',
    agent_id: 'legacy-mismatched',
    agent_name: '旧协议自跑',
    agent_revision: REV_IMPORT_LEGACY,
    data_version: 1,
    protocol_sha256: DIGEST_DIFF,
    contest_revision: DIGEST_DIFF,
    score: 5,
    submissions: [
      { id: 'x1', problem_id: 'A', elapsed_ms: 2 * 60_000, verdict: 'AC' },
      { id: 'x2', problem_id: 'B', elapsed_ms: 4 * 60_000, verdict: 'AC' },
      { id: 'x3', problem_id: 'C', elapsed_ms: 6 * 60_000, verdict: 'AC' },
      { id: 'x4', problem_id: 'D', elapsed_ms: 8 * 60_000, verdict: 'AC' },
      { id: 'x5', problem_id: 'E', elapsed_ms: 10 * 60_000, verdict: 'AC' },
    ],
  });

  const baselines = extractContestBaselines(officialRuns);

  it('verifies exact protocol_sha256, data_version, and contest_revision consistency', () => {
    const ok = verifyRunConsistency(consistentImport, baselines);
    expect(ok.status).toBe('consistent');
    expect(ok.reasons).toEqual([]);

    const bad = verifyRunConsistency(mismatchedImport, baselines);
    expect(bad.status).toBe('mismatch');
    expect(bad.reasons.map(r => r.code)).toEqual([
      'protocol_mismatch',
      'data_version_mismatch',
      'contest_revision_mismatch',
    ]);

    const unknown = verifyRunConsistency(
      makeRun({ run_id: '30000000-0000-4000-8000-000000000003', agent_id: 'u', contest_id: 'non-existent' }),
      baselines,
    );
    expect(unknown.status).toBe('mismatch');
    expect(unknown.reasons[0]?.code).toBe('unknown_contest');

    const crossBackend = verifyRunConsistency(
      makeRun({
        run_id: '30000000-0000-4000-8000-000000000004',
        source: 'imported',
        agent_id: 'vexelos-run',
        environment: {
          backend: 'vexelos-vm',
          abi_profile: 'vexelos-x86_64-musl-abi-v1',
          topology: 'vm_1to1',
          kernel_sha: `sha256:${DIGEST_1}`,
        },
      }),
      baselines,
    );
    expect(crossBackend.status).toBe('mismatch');
    expect(crossBackend.reasons.map(r => r.code)).toEqual(['environment_mismatch']);

    const diffProtocolId = verifyRunConsistency(
      makeRun({
        run_id: '30000000-0000-4000-8000-000000000005',
        source: 'imported',
        agent_id: 'diff-proto-id',
        protocol_id: 'broker-fd-v1',
      }),
      baselines,
    );
    expect(diffProtocolId.status).toBe('mismatch');
    expect(diffProtocolId.reasons.map(r => r.code)).toEqual(['protocol_mismatch']);

    const diffProtocolVersion = verifyRunConsistency(
      makeRun({
        run_id: '30000000-0000-4000-8000-000000000006',
        source: 'imported',
        agent_id: 'diff-proto-ver',
        protocol_version: 2,
      }),
      baselines,
    );
    expect(diffProtocolVersion.status).toBe('mismatch');
    expect(diffProtocolVersion.reasons.map(r => r.code)).toEqual(['protocol_mismatch']);
  });

  it('aggregates repeat runs under Layer 1 (Best Run default) and ranks School Rank vs Team Rank cleanly', () => {
    const schoolRank = buildLeaderboard(officialRuns, [], baselines, {
      contestId: 'icpc-2025',
      viewMode: 'grouped',
      speedTrack: 'all',
      scoringMode: 'auto',
      vendor: 'all',
      harness: 'all',
      search: '',
      includeInconsistentImports: false,
      knownProblemIds: ['A', 'B', 'C', 'D', 'E'],
    });

    // 2 model families: gpt-5.3-codex (2 configs, top config has 2 repeat runs) + claude-sonnet-4-5
    expect(schoolRank.rows).toHaveLength(2);
    expect(schoolRank.rows[0]?.groupLabel).toBe('gpt-5.3-codex');
    expect(schoolRank.rows[0]?.result.agent_id).toBe('gpt-high-fast');
    expect(schoolRank.totalFilteredConfigs).toBe(3);
    expect(schoolRank.totalFilteredRuns).toBe(4);
    expect(schoolRank.rows[0]?.result.run_id).toBe('20000000-0000-4000-8000-000000000001'); // Best Run!
    expect(schoolRank.rows[0]?.runs).toHaveLength(2);
    expect(schoolRank.rows[0]?.runs[1]?.result.run_id).toBe('20000000-0000-4000-8000-000000000012');
    expect(schoolRank.rows[0]?.variants.map(v => v.result.agent_id)).toEqual(['gpt-high-fast', 'gpt-high-std']);

    // First Blood: A is tied at 5m between GPT-5.3 and Claude; C belongs to Claude (15m); B/D belong to GPT-5.3
    expect(schoolRank.firstBloodByProblem.A?.run_ids).toHaveLength(2);
    expect(schoolRank.firstBloodByProblem.B?.run_ids).toEqual(['20000000-0000-4000-8000-000000000001']);
    expect(schoolRank.firstBloodByProblem.C?.run_ids).toEqual(['20000000-0000-4000-8000-000000000003']);
    expect(schoolRank.firstBloodByProblem.E).toBeUndefined();

    // Team Rank (flat): 3 distinct configs (NOT 4 runs — Layer 1 repeat aggregation is always-on!)
    const teamRank = buildLeaderboard(officialRuns, [], baselines, {
      contestId: 'icpc-2025',
      viewMode: 'flat',
      speedTrack: 'all',
      scoringMode: 'auto',
      vendor: 'all',
      harness: 'all',
      search: '',
      includeInconsistentImports: false,
    });
    expect(teamRank.rows).toHaveLength(3);
    expect(teamRank.rows[0]?.runs).toHaveLength(2);
    expect(teamRank.rows.map(r => r.result.agent_id)).toEqual(['gpt-high-fast', 'claude-high-std', 'gpt-high-std']);
  });

  it('re-selects Standard representative in School Rank when filtering Standard track and isolates mismatched imports', () => {
    const standardOnly = buildLeaderboard(officialRuns, [consistentImport, mismatchedImport], baselines, {
      contestId: 'icpc-2025',
      viewMode: 'grouped',
      speedTrack: 'standard',
      scoringMode: 'auto',
      vendor: 'all',
      harness: 'all',
      search: '',
      includeInconsistentImports: false,
    });

    expect(standardOnly.rows.map(r => r.result.agent_id)).toEqual([
      'claude-high-std',
      'my-self-run',
      'gpt-high-std',
    ]);
    expect(standardOnly.mismatchedContestImports).toHaveLength(1);
    expect(standardOnly.rows.some(r => r.result.agent_id === 'legacy-mismatched')).toBe(false);
  });

  const vmFingerprint = makeVmFingerprint(DIGEST_2);

  it('detects v4 topology conflicts within imports and against official runs', () => {
    const original = makeRun({
      ...consistentImport,
      schema_version: 4,
      environment_fingerprint: vmFingerprint,
    });
    const changed = makeRun({
      ...original,
      environment_fingerprint: { ...vmFingerprint, topology: 'shared_vm_multi_domain' },
    });
    const official = makeRun({ ...original, source: 'official' });
    expect(inspectImportedResults([original, changed], [], baselines).conflicts)
      .toMatchObject([{ kind: 'within_import_conflict' }]);
    expect(inspectImportedResults([changed], [official], extractContestBaselines([official])).conflicts)
      .toMatchObject([{ kind: 'collides_with_official_conflict' }]);
  });

  const previewQuery = {
    contestId: 'icpc-2025',
    viewMode: 'flat',
    speedTrack: 'all',
    scoringMode: 'auto',
    vendor: 'all',
    harness: 'all',
    search: '',
    includeInconsistentImports: false,
  } as const;

  it.each(['flat', 'grouped'] as const)('isolates v4 environments and aggregates matching repeats in %s preview', viewMode => {
    const imports = [
      vmFingerprint,
      vmFingerprint,
      { ...vmFingerprint, kernel_sha: `sha256:${DIGEST_DIFF}` },
      { ...vmFingerprint, abi_profile: 'other-abi' },
      { ...vmFingerprint, workspace_exec: true },
      { ...vmFingerprint, topology: 'shared_vm_multi_domain' as const },
    ].map((fingerprint, index) => makeRun({
      ...consistentImport,
      schema_version: 4,
      run_id: `40000000-0000-4000-8000-00000000000${index}`,
      environment_fingerprint: fingerprint,
    }));
    const query = { ...previewQuery, viewMode };
    const isolated = buildLeaderboard(officialRuns, imports, baselines, query);
    expect(isolated.mismatchedContestImports).toHaveLength(imports.length);
    for (const item of isolated.mismatchedContestImports) {
      expect(item.consistency.reasons.map(reason => reason.code)).toEqual(['environment_mismatch']);
    }
    expect(isolated.rows.every(row => row.result.source === 'official')).toBe(true);

    const preview = buildLeaderboard(officialRuns, imports, baselines, { ...query, includeInconsistentImports: true });
    const entries = preview.rows.filter(row => row.result.source === 'imported');
    expect(entries.map(row => row.runs.length).sort()).toEqual([1, 1, 1, 1, 2]);
    expect(entries.every(row => row.isUnranked && row.rank === null)).toBe(true);
    expect(preview.rows.at(-1)?.isUnranked).toBe(true);
  });

  it.each(['flat', 'grouped'] as const)('separates protocol, data and harness changes in %s preview', viewMode => {
    const changes: Partial<NormalizedResult>[] = [
      {},
      { protocol_id: 'other' },
      { protocol_version: 2 },
      { protocol_sha256: DIGEST_DIFF },
      { data_version: 3 },
      { contest_revision: DIGEST_DIFF },
      { harness: { ...consistentImport.harness, version: '0.180.0' } },
      { environment_fingerprint: { ...vmFingerprint, harness_version: '0.180.0' } },
    ];
    const imports = changes.map((change, index) => makeRun({
      ...consistentImport,
      schema_version: 4,
      run_id: `50000000-0000-4000-8000-00000000000${index}`,
      environment_fingerprint: vmFingerprint,
      ...change,
    }));
    const preview = buildLeaderboard(officialRuns, imports, baselines, {
      ...previewQuery, viewMode, includeInconsistentImports: true,
    });
    const rows = preview.rows.filter(row => row.isUnranked);
    expect(rows).toHaveLength(imports.length);
    for (const row of rows) {
      expect(row.variants).toHaveLength(1);
      expect(row.runs).toHaveLength(1);
    }
  });

  it('only shows isolated problem IDs in preview and excludes previews from problem statistics', () => {
    const extra = makeRun({
      ...mismatchedImport,
      submissions: [
        { id: 'existing', problem_id: 'A', elapsed_ms: 1000, verdict: 'AC' },
        { id: 'extra', problem_id: 'Z', elapsed_ms: 5000, verdict: 'AC' },
      ],
    });
    const clean = buildLeaderboard(officialRuns, [], baselines, previewQuery);
    const hidden = buildLeaderboard(officialRuns, [extra], baselines, previewQuery);
    expect(hidden.problemIds).toEqual(clean.problemIds);
    const preview = buildLeaderboard(officialRuns, [extra], baselines, {
      ...previewQuery, includeInconsistentImports: true,
    });
    expect(preview.problemIds).toContain('Z');
    expect(preview.problemStats).toEqual({
      ...clean.problemStats,
      Z: { problem_id: 'Z', ac_configs: 0, total_submissions: 0, total_configs: clean.summaryStats.ranked_configs },
    });
  });

  it('explicitly distinguishes identical vs conflicting duplicate run_ids (within import and colliding with official)', () => {
    const collidingIdentical: NormalizedResult = { ...officialRuns[1]!, source: 'imported' };
    const collidingConflict: NormalizedResult = {
      ...officialRuns[2]!,
      source: 'imported',
      agent_name: 'Tampered Official Run',
      score: 10,
    };
    const withinIdentical: NormalizedResult = { ...consistentImport };
    const withinConflict: NormalizedResult = {
      ...consistentImport,
      agent_name: 'Conflicting Self Run',
      score: 5,
    };

    const inspected = inspectImportedResults(
      [consistentImport, withinIdentical, withinConflict, collidingIdentical, collidingConflict],
      officialRuns,
      baselines,
    );

    // Only the first unique non-colliding imported run survives
    expect(inspected.items).toHaveLength(1);
    expect(inspected.items[0]?.result.run_id).toBe(consistentImport.run_id);
    expect(inspected.conflicts.map(c => c.kind)).toEqual([
      'within_import_identical',
      'within_import_conflict',
      'collides_with_official_identical',
      'collides_with_official_conflict',
    ]);
  });

  it('builds synchronized client-side Ghost Racing timeline with vendor metadata', () => {
    const timeline = buildGhostRaceTimeline(
      [
        { result: officialRuns[2]!, unranked: false },
        { result: consistentImport, unranked: false },
      ],
      'icpc',
      ['A', 'B', 'C', 'D', 'E'],
    );
    expect(timeline).not.toBeNull();
    expect(timeline!.participants).toHaveLength(2);
    expect(timeline!.participants[0]?.model_vendor).toBe('openai');
    const finalSample = timeline!.samples[timeline!.samples.length - 1]!;
    expect(finalSample.standings[0]?.agent_id).toBe('my-self-run');
    expect(finalSample.standings[0]?.rank).toBe(1);
    expect(timeline!.milestones).toHaveLength(6);
    expect(finalSample.standings[1]?.agent_id).toBe('gpt-high-std');
    expect(finalSample.standings[1]?.rank).toBe(2);
  });
});
