import { z } from 'zod';

export const MAX_IMPORT_BYTES = 16 * 1024 * 1024; // 16 MB browser-local import cap

export const SPEED_TIERS = ['standard', 'fast', 'ultrafast'] as const;
export type SpeedTier = (typeof SPEED_TIERS)[number];

export const SCORING_MODES = ['icpc', 'cf', 'ioi', 'last_ac'] as const;
export type ScoringMode = (typeof SCORING_MODES)[number];

export const EXECUTOR_BACKENDS = ['docker', 'vexelos-vm', 'local-mock'] as const;
export type ExecutorBackend = (typeof EXECUTOR_BACKENDS)[number];

export const EXECUTION_TOPOLOGIES = ['container_1to1', 'vm_1to1', 'shared_vm_multi_domain'] as const;
export type ExecutionTopology = (typeof EXECUTION_TOPOLOGIES)[number];

export const METRIC_STATUSES = ['ok', 'absent', 'unknown', 'unavailable_crash'] as const;
export type MetricStatus = (typeof METRIC_STATUSES)[number];

export const METRIC_TRUST_LEVELS = ['host_measured', 'kernel_receipt', 'guest_reported'] as const;
export type MetricTrustLevel = (typeof METRIC_TRUST_LEVELS)[number];

export const OOM_SCOPES = ['none', 'tool_subdomain', 'session', 'unknown'] as const;
export type OomScope = (typeof OOM_SCOPES)[number];

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/, '必须是 64 位小写十六进制 SHA-256 摘要');
const prefixedDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const nonNegativeInt = z.number().int().nonnegative();
const speedTierSchema = z.enum(SPEED_TIERS);
const scoringModeSchema = z.enum(SCORING_MODES);

function metricSampleSchema<T extends z.ZodTypeAny>(valueSchema: T) {
  return z
    .strictObject({
      status: z.enum(METRIC_STATUSES),
      value: valueSchema.nullable(),
      unit: z.string().min(1),
      trust_level: z.enum(METRIC_TRUST_LEVELS),
      source: z.string().min(1).optional(),
    })
    .superRefine((sample, ctx) => {
      const value = (sample as unknown as { value: unknown }).value;
      if (sample.status === 'ok' && value === null) {
        ctx.addIssue({ code: 'custom', path: ['value'], message: 'status 为 ok 时 value 不可为 null' });
      }
      if (sample.status !== 'ok' && value !== null) {
        ctx.addIssue({ code: 'custom', path: ['value'], message: '非 ok 指标必须为 null（禁止伪零）' });
      }
    });
}

const numberMetricSample = metricSampleSchema(z.number().finite());
const booleanMetricSample = metricSampleSchema(z.boolean());
const stringMetricSample = metricSampleSchema(z.string().min(1));
const oomScopeMetricSample = metricSampleSchema(z.enum(OOM_SCOPES));

export const resourceLimitsV1Schema = z.strictObject({
  memory: z.string().min(1),
  cpus: z.string().min(1),
  pids: z.number().int().positive(),
  workspace: z.string().min(1),
  session_memory: z.string().min(1).optional(),
  tool_subdomain_memory: z.string().min(1).optional(),
  cpu_weight: z.number().int().positive().optional(),
});

export const environmentFingerprintV1Schema = z.strictObject({
  schema_version: z.literal(1),
  backend: z.enum(EXECUTOR_BACKENDS),
  backend_version: z.string().min(1),
  kernel_sha: prefixedDigestSchema.nullable(),
  workspace_exec: z.boolean().optional(),
  image_or_rootfs_sha: prefixedDigestSchema,
  abi_profile: z.string().min(1),
  topology: z.enum(EXECUTION_TOPOLOGIES),
  harness_version: z.string().min(1),
  toolchain_version: z.string().min(1).nullable(),
  resource_limits: resourceLimitsV1Schema,
  protocol_fingerprint: digestSchema,
  fingerprint_sha256: digestSchema,
});

export const telemetryProjectionV1Schema = z.strictObject({
  schema_version: z.literal(1),
  identity: z.strictObject({
    run_id: z.string().min(1),
    backend: z.enum(EXECUTOR_BACKENDS),
    sandbox_instance_id: z.string().min(1),
    session_id: z.string().min(1),
    domain_id: z.string().min(1),
  }),
  wall_clock: z.strictObject({
    wall_ms: numberMetricSample,
    prepare_ms: numberMetricSample,
    execution_ms: numberMetricSample,
    settle_ms: numberMetricSample,
  }),
  model: z.strictObject({
    model_turns: numberMetricSample,
    model_wait_ms: numberMetricSample,
    total_input_tokens: numberMetricSample,
    total_output_tokens: numberMetricSample,
  }),
  cpu: z.strictObject({
    host_user_ms: numberMetricSample,
    host_system_ms: numberMetricSample,
    host_cpu_steal_ms: numberMetricSample,
    guest_oncpu_cycles: numberMetricSample,
    guest_runnable_wait_cycles: numberMetricSample,
    clock_khz: numberMetricSample,
    domain_run_ns: numberMetricSample,
    domain_ready_wait_ns: numberMetricSample,
    domain_blocked_ns: numberMetricSample,
    domain_preemptions: numberMetricSample,
    context_switches: numberMetricSample,
    migrations: numberMetricSample,
    cpu_weight: numberMetricSample,
    pip_boost_events: numberMetricSample,
    active_tasks_peak: numberMetricSample,
    clock_anomaly_flags: numberMetricSample,
    guest_elapsed_tsc_cycles: numberMetricSample,
  }),
  resources: z.strictObject({
    peak_memory_bytes: numberMetricSample,
    session_peak_pages: numberMetricSample,
    tool_peak_pages: numberMetricSample,
    oom_killed: booleanMetricSample,
    oom_scope: oomScopeMetricSample,
    exit_code: numberMetricSample,
    orphans_reaped: numberMetricSample,
    files_created: numberMetricSample,
    files_modified: numberMetricSample,
    files_deleted: numberMetricSample,
  }),
  security: z.strictObject({
    security_deny_count: numberMetricSample,
  }),
  tools: z.strictObject({
    call_count: numberMetricSample,
    latency_p50_ms: numberMetricSample,
    latency_p95_ms: numberMetricSample,
  }),
  receipt: z.strictObject({
    present: z.boolean(),
    receipt_version: numberMetricSample,
    receipt_sha256: stringMetricSample,
  }),
  guest_diag: z.strictObject({
    event_count: numberMetricSample,
    dropped_count: numberMetricSample,
  }),
});

export type EnvironmentFingerprintV1 = z.infer<typeof environmentFingerprintV1Schema>;
export type TelemetryProjectionV1 = z.infer<typeof telemetryProjectionV1Schema>;
export type MetricSample<T> = {
  status: MetricStatus;
  value: T | null;
  unit: string;
  trust_level: MetricTrustLevel;
  source?: string;
};

export interface NormalizedEnvironmentKey {
  backend: ExecutorBackend;
  abi_profile: string;
  topology: ExecutionTopology;
  kernel_sha: string | null;
  workspace_exec?: boolean;
}

export const LEGACY_DOCKER_ENVIRONMENT_KEY: Readonly<NormalizedEnvironmentKey> = Object.freeze({
  backend: 'docker',
  abi_profile: 'linux-x86_64-oci-legacy',
  topology: 'container_1to1',
  kernel_sha: null,
});

export function resolveNormalizedEnvironment(
  run: Pick<NormalizedResult, 'environment' | 'environment_fingerprint'>,
): NormalizedEnvironmentKey {
  if (run.environment_fingerprint) {
    return {
      backend: run.environment_fingerprint.backend,
      abi_profile: run.environment_fingerprint.abi_profile,
      topology: run.environment_fingerprint.topology,
      kernel_sha: run.environment_fingerprint.kernel_sha,
      ...(run.environment_fingerprint.workspace_exec ? { workspace_exec: true } : {}),
    };
  }
  if (run.environment) return { ...run.environment };
  return { ...LEGACY_DOCKER_ENVIRONMENT_KEY };
}

/**
 * Display helper for MetricSample<T>: never renders a fake zero for absent/unknown/crash metrics.
 */
export function formatMetricSample<T>(
  sample: MetricSample<T> | undefined | null,
  formatOk: (value: T, unit: string) => string = (value, unit) => `${String(value)} ${unit}`.trim(),
): string {
  if (!sample) return '— (absent)';
  if (sample.status === 'ok' && sample.value !== null) return formatOk(sample.value, sample.unit);
  if (sample.status === 'absent') return '— (absent)';
  if (sample.status === 'unavailable_crash') return '— (unavailable_crash)';
  return '— (unknown)';
}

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

export const v4ResultSchema = v3ResultSchema.extend({
  environment_fingerprint: environmentFingerprintV1Schema.optional(),
  execution_telemetry: telemetryProjectionV1Schema.optional(),
});

export const resultsBundleSchema = z.discriminatedUnion('schema_version', [
  z.strictObject({ schema_version: z.literal(1), results: z.array(v1ResultSchema) }),
  z.strictObject({ schema_version: z.literal(2), results: z.array(v2ResultSchema) }),
  z.strictObject({ schema_version: z.literal(3), results: z.array(v3ResultSchema) }),
  z.strictObject({ schema_version: z.literal(4), results: z.array(v4ResultSchema) }),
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
  schema_version: 1 | 2 | 3 | 4;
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
  environment?: NormalizedEnvironmentKey;
  environment_fingerprint?: EnvironmentFingerprintV1;
  execution_telemetry?: TelemetryProjectionV1;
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
    const v4 = raw as Partial<z.infer<typeof v4ResultSchema>> & z.infer<typeof v1ResultSchema>;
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
    const environment: NormalizedEnvironmentKey = v4.environment_fingerprint
      ? {
          backend: v4.environment_fingerprint.backend,
          abi_profile: v4.environment_fingerprint.abi_profile,
          topology: v4.environment_fingerprint.topology,
          kernel_sha: v4.environment_fingerprint.kernel_sha,
          ...(v4.environment_fingerprint.workspace_exec ? { workspace_exec: true } : {}),
        }
      : { ...LEGACY_DOCKER_ENVIRONMENT_KEY };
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
      ...(v4.protocol_preset !== undefined ? { protocol_preset: v4.protocol_preset } : {}),
      ...(v4.scoring_mode !== undefined ? { scoring_mode: v4.scoring_mode } : {}),
      ...(v4.points_known !== undefined ? { points_known: v4.points_known } : {}),
      agent_id: raw.agent_id,
      agent_name: v4.agent_name?.trim() || raw.agent_id,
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
      ...(v4.total_problems !== undefined ? { total_problems: v4.total_problems } : {}),
      ...(v4.telemetry !== undefined ? { telemetry: v4.telemetry } : {}),
      environment,
      ...(v4.environment_fingerprint !== undefined ? { environment_fingerprint: v4.environment_fingerprint } : {}),
      ...(v4.execution_telemetry !== undefined ? { execution_telemetry: v4.execution_telemetry } : {}),
      submissions: raw.submissions.map(sub => ({ ...sub })),
    };
  });
}

export type DuplicateConflictKind =
  | 'within_import_identical'
  | 'within_import_conflict'
  | 'collides_with_official_identical'
  | 'collides_with_official_conflict';

export interface DuplicateRunConflict {
  run_id: string;
  kind: DuplicateConflictKind;
  kept_source: ResultSource;
  existing_agent_name: string;
  dropped_agent_name: string;
  contest_id: string;
  summary: string;
}

export function computeResultFingerprint(result: NormalizedResult): string {
  return JSON.stringify({
    contest_id: result.contest_id,
    data_version: result.data_version,
    contest_revision: result.contest_revision,
    protocol_id: result.protocol_id,
    protocol_version: result.protocol_version,
    protocol_sha256: result.protocol_sha256,
    environment: resolveNormalizedEnvironment(result),
    environment_fingerprint_sha256: result.environment_fingerprint?.fingerprint_sha256 ?? null,
    agent_id: result.agent_id,
    agent_revision: result.agent_revision,
    harness: result.harness,
    model: {
      requested: result.model.requested,
      vendor: result.model.vendor ?? null,
      reasoning_effort: result.model.reasoning_effort ?? null,
      speed_tier: result.model.speed_tier,
    },
    score: result.score,
    max_score: result.max_score,
    submissions: result.submissions.map(s => [s.id, s.problem_id, s.elapsed_ms, s.verdict, s.score ?? null, s.max_points ?? null]),
  });
}

export function detectWithinBundleDuplicates(results: readonly NormalizedResult[]): DuplicateRunConflict[] {
  const seen = new Map<string, { result: NormalizedResult; fp: string }>();
  const conflicts: DuplicateRunConflict[] = [];
  for (const run of results) {
    const fp = computeResultFingerprint(run);
    const prev = seen.get(run.run_id);
    if (!prev) {
      seen.set(run.run_id, { result: run, fp });
      continue;
    }
    const identical = prev.fp === fp;
    conflicts.push({
      run_id: run.run_id,
      kind: identical ? 'within_import_identical' : 'within_import_conflict',
      kept_source: prev.result.source,
      existing_agent_name: prev.result.agent_name,
      dropped_agent_name: run.agent_name,
      contest_id: run.contest_id,
      summary: identical
        ? `导入文件内存在内容一致的重复 run_id（${run.run_id.slice(0, 8)}），已自动去重保留首条记录。`
        : `导入文件内存在内容冲突的重复 run_id（${run.run_id.slice(0, 8)}）：「${run.agent_name}」与已加载的「${prev.result.agent_name}」数据不一致，已忽略冲突条目。`,
    });
  }
  return conflicts;
}

export type ParseBundleResult =
  | {
      ok: true;
      schema_version: 1 | 2 | 3 | 4;
      results: NormalizedResult[];
      duplicateConflicts: DuplicateRunConflict[];
    }
  | { ok: false; error: string; details?: string[] };

function formatZodError(err: z.ZodError): { error: string; details: string[] } {
  const details = err.issues.slice(0, 5).map(issue => {
    const path = issue.path.length > 0 ? issue.path.join('.') : 'root';
    return `${path}: ${issue.message}`;
  });
  const versionIssue = err.issues.find(i => i.path.includes('schema_version') || i.code === 'invalid_union');
  if (versionIssue && err.issues.some(i => i.path.length === 0 || i.path[0] === 'schema_version')) {
    return {
      error: 'results.json 格式不受支持：仅支持 ContestReplay 导出的 schema_version 1 / 2 / 3 / 4 结果文件。',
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
  const normalized = normalizeBundle(parsed.data, source);
  const duplicateConflicts = detectWithinBundleDuplicates(normalized);
  return {
    ok: true,
    schema_version: parsed.data.schema_version,
    results: normalized,
    duplicateConflicts,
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
