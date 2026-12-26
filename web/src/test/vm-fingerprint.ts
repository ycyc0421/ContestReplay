import type { EnvironmentFingerprintV1 } from '../lib/results-schema';

export function makeVmFingerprint(protocolSha: string): EnvironmentFingerprintV1 {
  return {
    schema_version: 1,
    backend: 'vexelos-vm',
    backend_version: '0.1.0',
    kernel_sha: `sha256:${'1'.repeat(64)}`,
    image_or_rootfs_sha: `sha256:${'2'.repeat(64)}`,
    abi_profile: 'vexelos-x86_64-musl-abi-v1',
    topology: 'vm_1to1',
    harness_version: '0.170.0',
    toolchain_version: 'musl-1.2.5',
    resource_limits: { memory: '4g', cpus: '2', pids: 256, workspace: '512m' },
    protocol_fingerprint: protocolSha,
    fingerprint_sha256: '6'.repeat(64),
  };
}
