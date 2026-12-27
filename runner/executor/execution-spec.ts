import { z } from 'zod';

export function pages(size: string) {
  const parts = /^([1-9]\d*)([kmgt]?)$/i.exec(size);
  if (!parts) return NaN;
  const units: Record<string, number> = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 };
  const bytes = Number(parts[1]) * units[parts[2]!.toLowerCase()]!;
  return bytes / 4096;
}

export const memoryPages = z.string().transform(pages).pipe(z.uint32().positive());
export const sessionMemory = z.string().refine(size => {
  const count = pages(size);
  return Number.isInteger(count) && count >= 1 && count <= 0xffff_ffff;
}, 'VexelOS session_memory must be 1..4294967295 whole 4096-byte pages');

const sha = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const timeout = z.int().min(1).max(300_000).optional();
export const socketConfig = z.strictObject({
  workspace_exec: z.boolean().optional(),
  backend: z.literal('vexelos-vm'),
  socket_path: z.string().regex(/^\/[^\0]+$/).refine(path => new TextEncoder().encode(path).length <= 107),
  kernel_sha: sha,
  rootfs_sha: sha,
  backend_version: z.string().min(1).max(128),
  harness_version: z.string().min(1).max(128),
  toolchain_version: z.string().min(1).max(128).optional(),
  topology: z.enum(['vm_1to1', 'shared_vm_multi_domain']).default('vm_1to1'),
  bin_path: z.string().regex(/^\/[\w./-]+$/).max(95),
  session_memory: sessionMemory.default('128m'),
  connect_timeout_ms: timeout,
  rpc_timeout_ms: timeout,
  ack_timeout_ms: timeout,
});

const absolutePath = z.string().regex(/^\/[^\0]+$/);
const bootOptions = z.strictObject({
  rootfs_path: absolutePath,
  staging_dir: absolutePath.optional(),
  accel: z.enum(['kvm', 'tcg']).default('kvm'),
  idle_timeout_ms: timeout,
  shutdown_grace_ms: timeout,
});
const managedConfig = socketConfig.omit({ socket_path: true }).extend({
  managed: z.union([
    bootOptions.extend({
      iso_path: absolutePath,
      ovmf_code_path: absolutePath.optional(),
      com1_start_broker: z.boolean().optional(),
    }),
    bootOptions.extend({
      kernel_path: absolutePath,
      kernel_cmdline: z.string().max(2048).regex(/^[^\0]*$/).optional(),
      direct_boot_broker: z.boolean().optional(),
    }),
  ]).readonly(),
});
export const vexelConfigSchema = z.union([socketConfig.readonly(), managedConfig.readonly()]);
export type VexelConfig = Readonly<z.infer<typeof socketConfig>>;
export type ManagedVexelConfig = Readonly<z.infer<typeof managedConfig>>;

export const executionSpecSchema = z.union([
  z.strictObject({ backend: z.literal('docker') }).readonly(),
  vexelConfigSchema,
]);
export type ExecutionSpec = z.infer<typeof executionSpecSchema>;
