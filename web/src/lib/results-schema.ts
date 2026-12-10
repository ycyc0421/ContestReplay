import { z } from 'zod';

export const MAX_IMPORT_BYTES = 16 * 1024 * 1024; // 16 MB browser-local import cap

export const SPEED_TIERS = ['standard', 'fast', 'ultrafast'] as const;
export type SpeedTier = (typeof SPEED_TIERS)[number];

export const SCORING_MODES = ['icpc', 'cf', 'ioi', 'last_ac'] as const;
export type ScoringMode = (typeof SCORING_MODES)[number];

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/, '必须是 64 位小写十六进制 SHA-256 摘要');
const nonNegativeInt = z.number().int().nonnegative();
const speedTierSchema = z.enum(SPEED_TIERS);
const scoringModeSchema = z.enum(SCORING_MODES);

const legacySubmissionSchema = z.strictObject({
  id: z.string().min(1),
  problem_id: z.string().min(1),
  elapsed_ms: nonNegativeInt,
  verdict: z.string().min(1),
});

const submissionSchema = legacySubmissionSchema.extend({
  language: z.string().optional(),
  score: z.number().nonnegative().optional(),
  max_points: nonNegativeInt.optional(),
  remote_submission_id: z.union([z.string(), z.number().int()]).optional(),
});

export const telemetrySchema = z.strictObject({
  model_turns: nonNegativeInt,
  model_wait_ms: nonNegativeInt,
  total_input_tokens: nonNegativeInt.optional(),
  total_output_tokens: nonNegativeInt.optional(),
  wall_ms: nonNegativeInt.optional(),
});

const v2ModelSchema = z.strictObject({
  requested: z.string().min(1),
  observed: z.array(z.string()),
  family: z.string().optional(),
  vendor: z.string().optional(),
  reasoning_effort: z.string().optional(),
});

const v3ModelSchema = v2ModelSchema.extend({
  speed_tier: speedTierSchema.optional(),
  service_tier: z.string().optional(),
});

const v2ResultSchema = z.strictObject({
  run_id: z.uuid(),
  contest_id: z.string().min(1),
  contest_title: z.string().optional(),
  data_version: nonNegativeInt,
  contest_revision: digestSchema,
  protocol_id: z.string().min(1),
  protocol_version: nonNegativeInt,
  protocol_sha256: digestSchema,
  agent_id: z.string().min(1),
  agent_revision: digestSchema,
  harness: z.strictObject({ kind: z.string().min(1), version: z.string().min(1) }),
  model: v2ModelSchema,
  score: nonNegativeInt,
  max_score: nonNegativeInt,
  submissions: z.array(legacySubmissionSchema),
});

const v1ResultSchema = v2ResultSchema.extend({
  model: v2ModelSchema.omit({ vendor: true }),
});

export const v3ResultSchema = z.strictObject({
  run_id: z.uuid(),
  contest_id: z.string().min(1),
  contest_title: z.string().optional(),
  data_version: nonNegativeInt,
  contest_revision: digestSchema,
  protocol_id: z.string().min(1),
  protocol_version: nonNegativeInt,
  protocol_sha256: digestSchema,
  protocol_preset: z.string().optional(),
  scoring_mode: scoringModeSchema.optional(),
  points_known: z.boolean().optional(),
  agent_id: z.string().min(1),
  agent_name: z.string().optional(),
  agent_revision: digestSchema,
  harness: z.strictObject({ kind: z.string().min(1), version: z.string().min(1) }),
  model: v3ModelSchema,
  score: z.number().nonnegative(),
  max_score: nonNegativeInt,
  total_problems: nonNegativeInt.optional(),
  telemetry: telemetrySchema.optional(),
  submissions: z.array(submissionSchema),
});

export const resultsBundleSchema = z.discriminatedUnion('schema_version', [
  z.strictObject({ schema_version: z.literal(1), results: z.array(v1ResultSchema) }),
  z.strictObject({ schema_version: z.literal(2), results: z.array(v2ResultSchema) }),
  z.strictObject({ schema_version: z.literal(3), results: z.array(v3ResultSchema) }),
]);

export type RawResultsBundle = z.infer<typeof resultsBundleSchema>;
export type ResultSubmission = z.infer<typeof submissionSchema>;
export type ResultTelemetry = z.infer<typeof telemetrySchema>;

export type ResultSource = 'official' | 'imported';

export interface ModelFamilyIdentity {
  key: string;
  label: string;
}

export interface NormalizedResult {
  schema_version: 1 | 2 | 3;
  source: ResultSource;
  run_id: string;
  contest_id: string;
  contest_title: string;
  data_version: number;
  contest_revision: string;
  protocol_id: string;
  protocol_version: number;
  protocol_sha256: string;
  protocol_preset?: string;
  scoring_mode?: ScoringMode;
  points_known?: boolean;
  agent_id: string;
  agent_name: string;
  agent_revision: string;
  harness: {
    kind: string;
    version: string;
  };
  model: {
    requested: string;
    observed: string[];
    family?: string;
    vendor?: string;
    reasoning_effort?: string;
    speed_tier: SpeedTier;
    service_tier?: string;
  };
  modelFamily: ModelFamilyIdentity;
  score: number;
  max_score: number;
  total_problems?: number;
  telemetry?: ResultTelemetry;
  submissions: ResultSubmission[];
}

export interface DatasetMeta {
  is_fixture: boolean;
  label: string;
  notice: string;
  generated_at?: string;
  contests?: Record<
    string,
    {
      subtitle?: string;
      duration_ms?: number;
      problem_ids?: string[];
      source_note?: string;
    }
  >;
}

export const datasetMetaSchema = z.object({
  is_fixture: z.boolean(),
  label: z.string(),
  notice: z.string(),
  generated_at: z.string().optional(),
  contests: z
    .record(
      z.string(),
      z.object({
        subtitle: z.string().optional(),
        duration_ms: nonNegativeInt.optional(),
        problem_ids: z.array(z.string()).optional(),
        source_note: z.string().optional(),
      }),
    )
    .optional(),
});

/**
 * Derive a stable model-family key and display label matching Studio conventions.
 * Examples:
 * - "gpt-5.3-codex" -> { key: "gpt-5.3-codex", label: "gpt-5.3-codex" }
 * - "openai/gpt-5.3-codex:fast" -> { key: "gpt-5.3-codex", label: "gpt-5.3-codex" }
 * - "anthropic/claude-sonnet-4-5-20250929" -> { key: "claude-sonnet-4-5", label: "claude-sonnet-4-5" }
 * - "google/gemini-2.5-pro-preview-06-05" -> { key: "gemini-2.5-pro", label: "gemini-2.5-pro" }
 */
export function deriveModelFamily(model: string): ModelFamilyIdentity {
  const trimmed = model.trim();
  if (!trimmed) return { key: 'unknown-model', label: '未指定模型' };

  const slashParts = trimmed.split('/').filter(Boolean);
  let stem = slashParts.length > 0 ? slashParts[slashParts.length - 1]! : trimmed;
  stem = stem.replace(/[:@][A-Za-z0-9._-]+$/, '');
  stem = stem
    .replace(/-\d{4}-\d{2}-\d{2}$/, '')
    .replace(/-\d{8}$/, '')
    .replace(/-preview(?:-\d{2}-\d{2})?$/i, '')
    .replace(/-exp(?:-\d{2}-\d{2}|-\d{4})?$/i, '')
    .replace(/-latest$/i, '');

  const cleanLabel = stem.trim() || trimmed;
  return {
    key: cleanLabel.toLowerCase(),
    label: cleanLabel,
  };
}

export function normalizeBundle(
  bundle: RawResultsBundle,
  source: ResultSource,
): NormalizedResult[] {
  return bundle.results.map(raw => {
    const v3 = raw as Partial<z.infer<typeof v3ResultSchema>> & z.infer<typeof v1ResultSchema>;
    const rawModel = raw.model as {
      requested: string;
      observed: string[];
      family?: string;
      vendor?: string;
      reasoning_effort?: string;
      speed_tier?: SpeedTier;
      service_tier?: string;
    };
    const modelFamily = deriveModelFamily(rawModel.family?.trim() || rawModel.requested);
    return {
      schema_version: bundle.schema_version,
      source,
      run_id: raw.run_id,
      contest_id: raw.contest_id,
      contest_title: raw.contest_title?.trim() || raw.contest_id,
      data_version: raw.data_version,
      contest_revision: raw.contest_revision,
      protocol_id: raw.protocol_id,
      protocol_version: raw.protocol_version,
      protocol_sha256: raw.protocol_sha256,
      ...(v3.protocol_preset !== undefined ? { protocol_preset: v3.protocol_preset } : {}),
      ...(v3.scoring_mode !== undefined ? { scoring_mode: v3.scoring_mode } : {}),
      ...(v3.points_known !== undefined ? { points_known: v3.points_known } : {}),
      agent_id: raw.agent_id,
      agent_name: v3.agent_name?.trim() || raw.agent_id,
      agent_revision: raw.agent_revision,
      harness: { kind: raw.harness.kind, version: raw.harness.version },
      model: {
        requested: rawModel.requested,
        observed: [...rawModel.observed],
        ...(rawModel.family !== undefined ? { family: rawModel.family } : {}),
        ...(rawModel.vendor !== undefined ? { vendor: rawModel.vendor } : {}),
        ...(rawModel.reasoning_effort !== undefined ? { reasoning_effort: rawModel.reasoning_effort } : {}),
        speed_tier: rawModel.speed_tier ?? 'standard',
        ...(rawModel.service_tier !== undefined ? { service_tier: rawModel.service_tier } : {}),
      },
      modelFamily,
      score: raw.score,
      max_score: raw.max_score,
      ...(v3.total_problems !== undefined ? { total_problems: v3.total_problems } : {}),
      ...(v3.telemetry !== undefined ? { telemetry: v3.telemetry } : {}),
      submissions: raw.submissions.map(sub => ({ ...sub })),
    };
  });
}

export type ParseBundleResult =
  | { ok: true; schema_version: 1 | 2 | 3; results: NormalizedResult[] }
  | { ok: false; error: string; details?: string[] };

function formatZodError(err: z.ZodError): { error: string; details: string[] } {
  const details = err.issues.slice(0, 5).map(issue => {
    const path = issue.path.length > 0 ? issue.path.join('.') : 'root';
    return `${path}: ${issue.message}`;
  });
  const versionIssue = err.issues.find(i => i.path.includes('schema_version') || i.code === 'invalid_union');
  if (versionIssue && err.issues.some(i => i.path.length === 0 || i.path[0] === 'schema_version')) {
    return {
      error: 'results.json 格式不受支持：仅支持 ContestReplay 导出的 schema_version 1 / 2 / 3 结果文件。',
      details,
    };
  }
  return {
    error: 'results.json 字段校验未通过，请确认文件由 cr results export 生成且未包含私有或损坏字段。',
    details,
  };
}

export function parseResultsBundle(
  data: unknown,
  source: ResultSource,
): ParseBundleResult {
  const parsed = resultsBundleSchema.safeParse(data);
  if (!parsed.success) {
    const formatted = formatZodError(parsed.error);
    return { ok: false, error: formatted.error, details: formatted.details };
  }
  return {
    ok: true,
    schema_version: parsed.data.schema_version,
    results: normalizeBundle(parsed.data, source),
  };
}

export function parseResultsBundleText(
  rawText: string,
  source: ResultSource,
  byteLength?: number,
): ParseBundleResult {
  const size = byteLength ?? new TextEncoder().encode(rawText).byteLength;
  if (size > MAX_IMPORT_BYTES) {
    return {
      ok: false,
      error: `文件超过 16 MB 限制（当前 ${(size / (1024 * 1024)).toFixed(1)} MB），请先筛选或分场次导出后再导入。`,
    };
  }
  if (!rawText.trim()) {
    return { ok: false, error: '文件内容为空，请选择有效的 results.json 文件。' };
  }
  let json: unknown;
  try {
    json = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      error: '无法解析 JSON 文件，请检查文件是否完整或存在语法错误。',
      details: [err instanceof Error ? err.message : String(err)],
    };
  }
  return parseResultsBundle(json, source);
}
