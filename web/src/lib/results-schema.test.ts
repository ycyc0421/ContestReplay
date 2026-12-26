import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  deriveModelFamily,
  formatMetricSample,
  LEGACY_DOCKER_ENVIRONMENT_KEY,
  MAX_IMPORT_BYTES,
  parseResultsBundle,
  parseResultsBundleText,
  telemetryProjectionV1Schema,
} from './results-schema';
import { makeVmFingerprint } from '../test/vm-fingerprint';

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const DIGEST_C = 'c'.repeat(64);
const RUN_UUID_1 = '11111111-1111-4111-8111-111111111111';
const RUN_UUID_2 = '22222222-2222-4222-8222-222222222222';
const RUN_UUID_3 = '33333333-3333-4333-8333-333333333333';

const v4Run = {
  run_id: RUN_UUID_2,
  contest_id: 'demo-icpc',
  data_version: 1,
  contest_revision: DIGEST_A,
  protocol_id: 'broker-fd-v1',
  protocol_version: 2,
  protocol_sha256: DIGEST_B,
  agent_id: 'vexel-agent',
  agent_revision: DIGEST_C,
  harness: { kind: 'codex', version: '0.170.0' },
  model: { requested: 'gpt-5.3-codex', observed: ['gpt-5.3-codex'] },
  score: 2,
  max_score: 5,
  environment_fingerprint: { ...makeVmFingerprint(DIGEST_B), kernel_sha: `sha256:${DIGEST_A}` },
  submissions: [],
};

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === 'test') continue;
      out.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

describe('results-schema v1/v2/v3 parsing & normalization', () => {
  it('parses schema_version 1, 2, and 3 bundles into unified NormalizedResult shape', () => {
    const v1 = {
      schema_version: 1,
      results: [
        {
          run_id: RUN_UUID_1,
          contest_id: 'demo-icpc',
          data_version: 1,
          contest_revision: DIGEST_A,
          protocol_id: 'responses-pdf-mcp',
          protocol_version: 1,
          protocol_sha256: DIGEST_B,
          agent_id: 'legacy-agent',
          agent_revision: DIGEST_C,
          harness: { kind: 'builtin-responses', version: '0.1.0' },
          model: { requested: 'openai/gpt-4.1-2025-04-14', observed: ['gpt-4.1-2025-04-14'] },
          score: 2,
          max_score: 5,
          submissions: [{ id: 's1', problem_id: 'A', elapsed_ms: 600_000, verdict: 'AC' }],
        },
      ],
    };

    const p1 = parseResultsBundle(v1, 'imported');
    expect(p1.ok).toBe(true);
    if (p1.ok) {
      expect(p1.schema_version).toBe(1);
      expect(p1.results[0]?.model.speed_tier).toBe('standard');
      expect(p1.results[0]?.agent_name).toBe('legacy-agent');
      expect(p1.results[0]?.modelFamily).toEqual({ key: 'gpt-4.1', label: 'gpt-4.1' });
    }

    const v2 = {
      schema_version: 2,
      results: [
        {
          run_id: RUN_UUID_2,
          contest_id: 'demo-icpc',
          contest_title: 'Demo ICPC',
          data_version: 1,
          contest_revision: DIGEST_A,
          protocol_id: 'codex-pdf-pages-mcp',
          protocol_version: 1,
          protocol_sha256: DIGEST_B,
          agent_id: 'codex-v2',
          agent_revision: DIGEST_C,
          harness: { kind: 'codex', version: '0.170.0' },
          model: {
            requested: 'anthropic/claude-sonnet-4-5-20250929',
            observed: ['claude-sonnet-4-5-20250929'],
            vendor: 'anthropic',
            reasoning_effort: 'high',
          },
          score: 3,
          max_score: 5,
          submissions: [{ id: 's1', problem_id: 'A', elapsed_ms: 480_000, verdict: 'OK' }],
        },
      ],
    };

    const p2 = parseResultsBundle(v2, 'official');
    expect(p2.ok).toBe(true);
    if (p2.ok) {
      expect(p2.results[0]?.model.vendor).toBe('anthropic');
      expect(p2.results[0]?.model.speed_tier).toBe('standard');
      expect(p2.results[0]?.modelFamily).toEqual({ key: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5' });
    }

    const v3 = {
      schema_version: 3,
      results: [
        {
          run_id: RUN_UUID_3,
          contest_id: 'demo-icpc',
          contest_title: 'Demo ICPC',
          data_version: 2,
          contest_revision: DIGEST_A,
          protocol_id: 'codex-pdf-pages-mcp',
          protocol_version: 1,
          protocol_sha256: DIGEST_B,
          protocol_preset: 'icpc-5h',
          scoring_mode: 'icpc',
          agent_id: 'codex-v3-fast',
          agent_name: 'GPT-5.3 Codex · High (Fast)',
          agent_revision: DIGEST_C,
          harness: { kind: 'codex', version: '0.170.0' },
          model: {
            requested: 'gpt-5.3-codex',
            observed: ['gpt-5.3-codex-2026-02'],
            vendor: 'openai',
            reasoning_effort: 'high',
            speed_tier: 'fast',
            service_tier: 'fast',
          },
          score: 4,
          max_score: 5,
          total_problems: 5,
          telemetry: { model_turns: 42, model_wait_ms: 120_000, wall_ms: 900_000 },
          submissions: [{ id: 's1', problem_id: 'A', elapsed_ms: 300_000, verdict: 'AC', language: 'cpp20', score: 1, max_points: 1 }],
        },
      ],
    };

    const p3 = parseResultsBundle(v3, 'official');
    expect(p3.ok).toBe(true);
    if (p3.ok) {
      expect(p3.results[0]?.agent_name).toBe('GPT-5.3 Codex · High (Fast)');
      expect(p3.results[0]?.model.speed_tier).toBe('fast');
      expect(p3.results[0]?.telemetry?.model_turns).toBe(42);
    }
  });

  it('normalizes model family strings consistently with Studio conventions', () => {
    expect(deriveModelFamily('gpt-5.3-codex')).toEqual({ key: 'gpt-5.3-codex', label: 'gpt-5.3-codex' });
    expect(deriveModelFamily('openai/gpt-5.3-codex:fast')).toEqual({ key: 'gpt-5.3-codex', label: 'gpt-5.3-codex' });
    expect(deriveModelFamily('anthropic/claude-sonnet-4-5-20250929')).toEqual({
      key: 'claude-sonnet-4-5',
      label: 'claude-sonnet-4-5',
    });
    expect(deriveModelFamily('google/gemini-2.5-pro-preview-06-05')).toEqual({
      key: 'gemini-2.5-pro',
      label: 'gemini-2.5-pro',
    });
  });

  it('rejects oversized, malformed, unsupported schema versions, and extra private fields with Chinese errors', () => {
    const oversized = parseResultsBundleText('{}', 'imported', MAX_IMPORT_BYTES + 1);
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.error).toContain('16 MB');

    const badJson = parseResultsBundleText('{not-json', 'imported');
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) expect(badJson.error).toContain('JSON');

    const wrongVersion = parseResultsBundle({ schema_version: 99, results: [] }, 'imported');
    expect(wrongVersion.ok).toBe(false);
    if (!wrongVersion.ok) expect(wrongVersion.error).toContain('schema_version 1 / 2 / 3 / 4');

    const privateField = parseResultsBundle(
      {
        schema_version: 3,
        api_key: 'sk-should-never-pass',
        results: [],
      },
      'imported',
    );
    expect(privateField.ok).toBe(false);
  });

  it('validates bundled official-results.json and sample-import.json fixtures', () => {
    const officialPath = resolve(import.meta.dirname, '../../public/data/official-results.json');
    const samplePath = resolve(import.meta.dirname, '../../public/data/sample-import.json');

    const official = parseResultsBundleText(readFileSync(officialPath, 'utf8'), 'official');
    expect(official.ok).toBe(true);
    if (official.ok) {
      expect(official.schema_version).toBe(3);
      expect(official.results.length).toBeGreaterThanOrEqual(20);
      const contests = new Set(official.results.map(r => r.contest_id));
      expect(contests).toEqual(new Set(['icpc-asia-regional-2025', 'cf-round-2050-div2', 'ioi-practice-2025']));
    }

    const sample = parseResultsBundleText(readFileSync(samplePath, 'utf8'), 'imported');
    expect(sample.ok).toBe(true);
    if (sample.ok) {
      expect(sample.results.length).toBe(2);
      expect(sample.duplicateConflicts).toEqual([]);
    }
  });

  it('detects within-bundle identical and conflicting duplicate run_ids explicitly', () => {
    const baseRun = {
      run_id: RUN_UUID_1,
      contest_id: 'demo-icpc',
      contest_title: 'Demo ICPC',
      data_version: 2,
      contest_revision: DIGEST_A,
      protocol_id: 'codex-pdf-pages-mcp',
      protocol_version: 1,
      protocol_sha256: DIGEST_B,
      agent_id: 'agent-a',
      agent_name: 'Agent A',
      agent_revision: DIGEST_C,
      harness: { kind: 'codex', version: '0.170.0' },
      model: { requested: 'gpt-5.3-codex', observed: ['gpt-5.3-codex'], vendor: 'openai', speed_tier: 'standard' as const },
      score: 1,
      max_score: 5,
      submissions: [{ id: 's1', problem_id: 'A', elapsed_ms: 600_000, verdict: 'AC' }],
    };

    const identicalParsed = parseResultsBundle({ schema_version: 3, results: [baseRun, { ...baseRun }] }, 'imported');
    expect(identicalParsed.ok).toBe(true);
    if (identicalParsed.ok) {
      expect(identicalParsed.duplicateConflicts).toHaveLength(1);
      expect(identicalParsed.duplicateConflicts[0]?.kind).toBe('within_import_identical');
    }

    const conflictingParsed = parseResultsBundle(
      { schema_version: 3, results: [baseRun, { ...baseRun, agent_name: 'Agent A Modified', score: 3 }] },
      'imported',
    );
    expect(conflictingParsed.ok).toBe(true);
    if (conflictingParsed.ok) {
      expect(conflictingParsed.duplicateConflicts).toHaveLength(1);
      expect(conflictingParsed.duplicateConflicts[0]?.kind).toBe('within_import_conflict');
    }
  });

  it('flags a repeated v4 run_id with a different kernel as a conflict', () => {
    const otherKernel = {
      ...v4Run,
      environment_fingerprint: { ...v4Run.environment_fingerprint, kernel_sha: `sha256:${DIGEST_C}` },
    };
    const parsed = parseResultsBundle({ schema_version: 4, results: [v4Run, otherKernel] }, 'imported');
    expect(parsed).toMatchObject({ ok: true, duplicateConflicts: [{ kind: 'within_import_conflict' }] });
  });

  it('flags a changed full fingerprint even with the same normalized environment', () => {
    const changed = {
      ...v4Run,
      environment_fingerprint: { ...v4Run.environment_fingerprint, fingerprint_sha256: DIGEST_B },
    };
    const parsed = parseResultsBundle({ schema_version: 4, results: [v4Run, changed] }, 'imported');
    expect(parsed).toMatchObject({ ok: true, duplicateConflicts: [{ kind: 'within_import_conflict' }] });
  });

  it('rejects fake zeros and missing ok values when parsing v4 telemetry', () => {
    const absent = { status: 'absent', value: null, unit: 'ms', trust_level: 'host_measured' };
    const fields = telemetryProjectionV1Schema.shape;
    const absentMetrics = (shape: object) => Object.fromEntries(Object.keys(shape).map(key => [key, absent]));
    const telemetry = {
      schema_version: 1,
      identity: {
        run_id: v4Run.run_id, backend: 'vexelos-vm', sandbox_instance_id: 'vm', session_id: 's', domain_id: 'd',
      },
      wall_clock: absentMetrics(fields.wall_clock.shape),
      model: absentMetrics(fields.model.shape),
      cpu: absentMetrics(fields.cpu.shape),
      resources: absentMetrics(fields.resources.shape),
      security: absentMetrics(fields.security.shape),
      tools: absentMetrics(fields.tools.shape),
      receipt: { ...absentMetrics(fields.receipt.shape), present: false },
      guest_diag: absentMetrics(fields.guest_diag.shape),
    };
    const parseWall = (status: string, value: number | null) => {
      const wall_clock = { ...telemetry.wall_clock, wall_ms: { ...absent, status, value } };
      const run = { ...v4Run, execution_telemetry: { ...telemetry, wall_clock } };
      return parseResultsBundle({ schema_version: 4, results: [run] }, 'imported');
    };
    expect(parseWall('absent', null).ok).toBe(true);
    expect(parseWall('ok', 0).ok).toBe(true);
    for (const parsed of [parseWall('absent', 0), parseWall('ok', null)]) {
      expect(parsed).toMatchObject({
        ok: false,
        details: [expect.stringContaining('execution_telemetry.wall_clock.wall_ms.value')],
      });
    }
  });

  it('parses schema_version 4 with environment_fingerprint, enforces no-fake-zero metrics, and normalizes legacy v1-v3 environments', () => {
    const v3 = parseResultsBundle(
      {
        schema_version: 3,
        results: [
          {
            run_id: RUN_UUID_1,
            contest_id: 'demo-icpc',
            data_version: 1,
            contest_revision: DIGEST_A,
            protocol_id: 'codex-pdf-pages-mcp',
            protocol_version: 1,
            protocol_sha256: DIGEST_B,
            agent_id: 'legacy-v3',
            agent_revision: DIGEST_C,
            harness: { kind: 'codex', version: '0.170.0' },
            model: { requested: 'gpt-5.3-codex', observed: ['gpt-5.3-codex'] },
            score: 1,
            max_score: 5,
            submissions: [],
          },
        ],
      },
      'official',
    );
    expect(v3.ok).toBe(true);
    if (v3.ok) {
      expect(v3.results[0]?.environment).toEqual(LEGACY_DOCKER_ENVIRONMENT_KEY);
    }

    const v4 = parseResultsBundle({ schema_version: 4, results: [v4Run] }, 'imported');
    expect(v4.ok).toBe(true);
    if (v4.ok) {
      expect(v4.schema_version).toBe(4);
      expect(v4.results[0]?.environment).toEqual({
        backend: 'vexelos-vm',
        abi_profile: 'vexelos-x86_64-musl-abi-v1',
        topology: 'vm_1to1',
        kernel_sha: `sha256:${DIGEST_A}`,
      });
    }

    expect(formatMetricSample({ status: 'absent', value: null, unit: 'ns', trust_level: 'kernel_receipt' })).toBe('— (absent)');
    expect(formatMetricSample({ status: 'unknown', value: null, unit: 'ms', trust_level: 'host_measured' })).toBe('— (unknown)');
    expect(formatMetricSample({ status: 'unavailable_crash', value: null, unit: 'ms', trust_level: 'kernel_receipt' })).toBe('— (unavailable_crash)');
    expect(formatMetricSample({ status: 'ok', value: 42, unit: 'ms', trust_level: 'host_measured' })).toBe('42 ms');
  });
});

describe('Zero-Runner / Zero-Secret Static Isolation Boundary', () => {
  it('ensures ZERO non-test source files under web/src import runner, studio, node builtins, or secret modules', () => {
    const srcDir = resolve(import.meta.dirname, '..');
    const files = collectSourceFiles(srcDir);
    expect(files.length).toBeGreaterThan(5);

    const forbiddenPatterns = [
      /from\s+['"][^'"]*runner\//,
      /from\s+['"][^'"]*studio\//,
      /from\s+['"]@studio-api['"]/,
      /from\s+['"]node:/,
      /['"][^'"]*(?:connections|oj-accounts|credential-redaction|\/push)['"]/,
      /\bprocess\.env\b/,
      /https?:\/\/[^\s'"]+\.(?:svg|png|jpg|jpeg|webp|woff2?|css|js)/i,
    ];

    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const pattern of forbiddenPatterns) {
        if (pattern.test(content)) {
          violations.push(`${file} matched forbidden pattern ${pattern}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
