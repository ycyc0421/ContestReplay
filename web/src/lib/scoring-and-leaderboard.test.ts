import { describe, expect, it } from 'vitest';
import type { NormalizedResult } from './results-schema';
import {
  extractContestBaselines,
  scoreResult,
  verifyRunConsistency,
} from './scoring';
import { buildLeaderboard } from './leaderboard';
import { buildGhostRaceTimeline } from './ghost-race';

const DIGEST_1 = '1'.repeat(64);
const DIGEST_2 = '2'.repeat(64);
const DIGEST_3 = '3'.repeat(64);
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
    agent_revision: DIGEST_3,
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

describe('multi-scoring engine (ICPC / IOI / Codeforces)', () => {
  it('calculates ICPC solved count and penalty minutes while excluding non-penalized verdicts', () => {
    const run = makeRun({
      run_id: '10000000-0000-4000-8000-000000000001',
      agent_id: 'icpc-a',
      submissions: [
        // Problem A: CE (not penalized) -> WA (+20) -> AC at 15m -> 15 + 20 = 35 min
        { id: 's1', problem_id: 'A', elapsed_ms: 5 * 60_000, verdict: 'CE' },
        { id: 's2', problem_id: 'A', elapsed_ms: 10 * 60_000, verdict: 'WA' },
        { id: 's3', problem_id: 'A', elapsed_ms: 15 * 60_000 + 45_000, verdict: 'AC' },
        // Post-AC submission should be ignored
        { id: 's4', problem_id: 'A', elapsed_ms: 20 * 60_000, verdict: 'WA' },
        // Problem B: invalid_submission & SKIPPED (not penalized) -> AC at 40m -> 40 min
        { id: 's5', problem_id: 'B', elapsed_ms: 30 * 60_000, verdict: 'invalid_submission' },
        { id: 's6', problem_id: 'B', elapsed_ms: 35 * 60_000, verdict: 'SKIPPED' },
        { id: 's7', problem_id: 'B', elapsed_ms: 40 * 60_000, verdict: 'accepted' },
        // Problem C: unsolved WA should NOT add penalty
        { id: 's8', problem_id: 'C', elapsed_ms: 50 * 60_000, verdict: 'TLE' },
      ],
    });

    const scored = scoreResult(run, 'icpc');
    expect(scored.solved).toBe(2);
    expect(scored.primary).toBe(2);
    expect(scored.penalty_minutes).toBe(75);
    expect(scored.per_problem.A?.attempts_before_ac).toBe(1);
    expect(scored.per_problem.B?.attempts_before_ac).toBe(0);
    expect(scored.per_problem.C?.solved).toBe(false);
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
    expect(scored.scoring_unavailable).toBeUndefined();
  });

  it('calculates Codeforces dynamic points and flags points_known=false cleanly', () => {
    const cfRun = makeRun({
      run_id: '10000000-0000-4000-8000-000000000003',
      agent_id: 'cf-a',
      scoring_mode: 'cf',
      points_known: true,
      submissions: [
        // 500 * (1 - 10/250) = 480
        { id: 's1', problem_id: 'A', elapsed_ms: 10 * 60_000, verdict: 'AC', max_points: 500 },
        // 1000 * (1 - 25/250) - 50*1 = 900 - 50 = 850
        { id: 's2', problem_id: 'B', elapsed_ms: 20 * 60_000, verdict: 'WA', max_points: 1000 },
        { id: 's3', problem_id: 'B', elapsed_ms: 25 * 60_000, verdict: 'AC', max_points: 1000 },
      ],
    });

    const scored = scoreResult(cfRun, 'cf');
    expect(scored.primary).toBe(1330);
    expect(scored.solved).toBe(2);
    expect(scored.scoring_unavailable).toBeUndefined();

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

describe('consistency verification, Policy A+C grouping, and Standard/Fast track filtering', () => {
  const officialRuns: NormalizedResult[] = [
    makeRun({
      run_id: '20000000-0000-4000-8000-000000000001',
      agent_id: 'gpt-high-fast',
      agent_name: 'GPT-5.3 · High (Fast)',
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
    makeRun({
      run_id: '20000000-0000-4000-8000-000000000002',
      agent_id: 'gpt-high-std',
      agent_name: 'GPT-5.3 · High (Std)',
      model: { requested: 'gpt-5.3-codex', observed: ['gpt-5.3-codex'], vendor: 'openai', reasoning_effort: 'high', speed_tier: 'standard' },
      modelFamily: { key: 'gpt-5.3-codex', label: 'gpt-5.3-codex' },
      score: 3,
      submissions: [
        { id: 'b1', problem_id: 'A', elapsed_ms: 8 * 60_000, verdict: 'AC' },
        { id: 'b2', problem_id: 'B', elapsed_ms: 18 * 60_000, verdict: 'AC' },
        { id: 'b3', problem_id: 'C', elapsed_ms: 30 * 60_000, verdict: 'AC' },
      ],
    }),
    makeRun({
      run_id: '20000000-0000-4000-8000-000000000003',
      agent_id: 'claude-high-std',
      agent_name: 'Claude 4.5 · High',
      model: { requested: 'claude-sonnet-4-5', observed: ['claude-sonnet-4-5'], vendor: 'anthropic', reasoning_effort: 'high', speed_tier: 'standard' },
      modelFamily: { key: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5' },
      score: 3,
      submissions: [
        { id: 'c1', problem_id: 'A', elapsed_ms: 10 * 60_000, verdict: 'AC' },
        { id: 'c2', problem_id: 'B', elapsed_ms: 22 * 60_000, verdict: 'AC' },
        { id: 'c3', problem_id: 'C', elapsed_ms: 40 * 60_000, verdict: 'AC' },
      ],
    }),
  ];

  const consistentImport = makeRun({
    run_id: '30000000-0000-4000-8000-000000000001',
    source: 'imported',
    agent_id: 'my-self-run',
    agent_name: '我的自跑 Codex',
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

  it('implements Policy C grouped view with lossless expandable variants and Policy A flat view', () => {
    const grouped = buildLeaderboard(officialRuns, [], baselines, {
      contestId: 'icpc-2025',
      viewMode: 'grouped',
      speedTrack: 'all',
      scoringMode: 'auto',
      vendor: 'all',
      harness: 'all',
      search: '',
      includeInconsistentImports: false,
    });

    expect(grouped.rows).toHaveLength(2);
    expect(grouped.rows[0]?.groupLabel).toBe('gpt-5.3-codex');
    expect(grouped.rows[0]?.result.agent_id).toBe('gpt-high-fast');
    expect(grouped.rows[0]?.variants.map(v => v.result.agent_id)).toEqual(['gpt-high-fast', 'gpt-high-std']);

    const flat = buildLeaderboard(officialRuns, [], baselines, {
      contestId: 'icpc-2025',
      viewMode: 'flat',
      speedTrack: 'all',
      scoringMode: 'auto',
      vendor: 'all',
      harness: 'all',
      search: '',
      includeInconsistentImports: false,
    });
    expect(flat.rows).toHaveLength(3);
    expect(flat.rows.map(r => r.result.agent_id)).toEqual(['gpt-high-fast', 'gpt-high-std', 'claude-high-std']);
  });

  it('filters Standard vs Fast/Ultrafast tracks and isolates mismatched imports by default', () => {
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

    // Fast run excluded; consistent self-run beats official standard runs on penalty; mismatched 5/5 run is isolated!
    expect(standardOnly.rows.map(r => r.result.agent_id)).toEqual([
      'my-self-run',
      'gpt-high-std',
      'claude-high-std',
    ]);
    expect(standardOnly.mismatchedContestImports).toHaveLength(1);
    expect(standardOnly.rows.some(r => r.result.agent_id === 'legacy-mismatched')).toBe(false);

    // When opt-in preview is enabled, mismatched run appears at bottom with rank: null
    const withPreview = buildLeaderboard(officialRuns, [consistentImport, mismatchedImport], baselines, {
      contestId: 'icpc-2025',
      viewMode: 'flat',
      speedTrack: 'standard',
      scoringMode: 'auto',
      vendor: 'all',
      harness: 'all',
      search: '',
      includeInconsistentImports: true,
    });
    const mismatchedRow = withPreview.rows.find(r => r.result.agent_id === 'legacy-mismatched');
    expect(mismatchedRow?.rank).toBeNull();
    expect(mismatchedRow?.isUnranked).toBe(true);
    expect(withPreview.rows[withPreview.rows.length - 1]?.result.agent_id).toBe('legacy-mismatched');
  });

  it('builds synchronized client-side Ghost Racing timeline comparing official and imported runs', () => {
    const timeline = buildGhostRaceTimeline(
      [
        { result: officialRuns[1]!, unranked: false },
        { result: consistentImport, unranked: false },
      ],
      'icpc',
      ['A', 'B', 'C', 'D', 'E'],
    );
    expect(timeline).not.toBeNull();
    expect(timeline!.participants).toHaveLength(2);
    expect(timeline!.milestones.length).toBe(6);
    const finalSample = timeline!.samples[timeline!.samples.length - 1]!;
    expect(finalSample.standings[0]?.agent_id).toBe('my-self-run');
    expect(finalSample.standings[0]?.rank).toBe(1);
    expect(finalSample.standings[1]?.agent_id).toBe('gpt-high-std');
    expect(finalSample.standings[1]?.rank).toBe(2);
  });
});
