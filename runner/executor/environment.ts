import { z } from 'zod';

export const executorBackends = ['docker', 'vexelos-vm', 'local-mock'] as const;
export type ExecutorBackend = (typeof executorBackends)[number];

export const executionTopologies = ['container_1to1', 'vm_1to1', 'shared_vm_multi_domain'] as const;
export type ExecutionTopology = (typeof executionTopologies)[number];

const sha256PrefixedSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const hexDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const resourceLimitsV1Schema = z.strictObject({
  memory: z.string().min(1),
  cpus: z.string().min(1),
  pids: z.number().int().positive(),
  workspace: z.string().min(1),
  session_memory: z.string().min(1).optional(),
  tool_subdomain_memory: z.string().min(1).optional(),
  cpu_weight: z.number().int().positive().optional(),
});
export type ResourceLimitsV1 = z.infer<typeof resourceLimitsV1Schema>;

export const environmentFingerprintV1Schema = z.strictObject({
  schema_version: z.literal(1),
  backend: z.enum(executorBackends),
  backend_version: z.string().min(1),
  kernel_sha: sha256PrefixedSchema.nullable(),
  workspace_exec: z.boolean().optional(),
  image_or_rootfs_sha: sha256PrefixedSchema,
  abi_profile: z.string().min(1),
  topology: z.enum(executionTopologies),
  harness_version: z.string().min(1),
  toolchain_version: z.string().min(1).nullable(),
  resource_limits: resourceLimitsV1Schema,
  protocol_fingerprint: hexDigestSchema,
  fingerprint_sha256: hexDigestSchema,
});
export type EnvironmentFingerprintV1 = z.infer<typeof environmentFingerprintV1Schema>;

export interface EnvironmentAntiMixingKey {
  backend: ExecutorBackend;
  abi_profile: string;
  topology: ExecutionTopology;
  kernel_sha: string | null;
  workspace_exec?: boolean;
}

export const LEGACY_DOCKER_ENVIRONMENT_KEY: Readonly<EnvironmentAntiMixingKey> = Object.freeze({
  backend: 'docker',
  abi_profile: 'linux-x86_64-oci-legacy',
  topology: 'container_1to1',
  kernel_sha: null,
});

export function environmentAntiMixingKey(
  fingerprint?: Pick<EnvironmentFingerprintV1, 'backend' | 'abi_profile' | 'topology' | 'kernel_sha' | 'workspace_exec'> | null,
): EnvironmentAntiMixingKey {
  if (!fingerprint) return { ...LEGACY_DOCKER_ENVIRONMENT_KEY };
  return {
    backend: fingerprint.backend,
    abi_profile: fingerprint.abi_profile,
    topology: fingerprint.topology,
    kernel_sha: fingerprint.kernel_sha,
    ...(fingerprint.workspace_exec ? { workspace_exec: true } : {}),
  };
}
