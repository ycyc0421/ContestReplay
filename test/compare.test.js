import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compare, markdown } from '../dist/compare.js';
import { computeEnvironmentFingerprint } from '../dist/executor/types.js';

const digest = 'a'.repeat(64);
const controls = {
  cpuset: '0-7', vcpus: 8, ram_bytes: 2 ** 33, contest_id: 'fixture', data_version: '1',
  pdf_sha256: digest, tests_sha256: digest, replay_sha256: digest, protocol_fingerprint: digest,
};

function stub(cell) {
  const { group, concurrency, startup } = cell;
  const docker = group === 'A' || group === 'B';
  return {
    ...cell, host: docker ? group === 'A' ? 'linux' : 'linux-kvm' : 'vexelos-kvm',
    environment_fingerprint: computeEnvironmentFingerprint({
      backend: docker ? 'docker' : 'vexelos-vm', backend_version: '1', abi_profile: 'test',
      kernel_sha: `sha256:${digest}`, workspace_exec: !docker,
      image_or_rootfs_sha: `sha256:${digest}`, harness_version: '1', toolchain_version: null,
      topology: docker ? 'container_1to1' : group === 'C' ? 'vm_1to1' : 'shared_vm_multi_domain',
      resource_limits: { memory: '1g', cpus: '1', pids: 32, workspace: '1g' }, protocol_fingerprint: digest,
    }),
    host_cpu_ms: 7, host_cpu_steal_ms: docker ? null : 2, peak_memory_bytes: 100 + concurrency * 20,
    domains: Array.from({ length: concurrency }, (_, index) => ({
      run_id: `${group}-${concurrency}-${startup}-${index}`, vm_id: group === 'A' ? null : group === 'C' ? String(index) : 'shared',
      status: 'completed', fault_affected: false, wall_ms: index + 1, tool_ms: [3, 1],
      oncpu_cycles: docker ? null : 1 + 2 * index, runnable_wait_cycles: docker ? null : 0,
    })),
  };
}

test('balanced 32-cell rotation, host and domain metrics stay separate', async () => {
  const report = await compare(controls, stub);
  assert.equal(report.cells.length, 32);
  for (const startup of ['cold', 'hot']) {
    const rows = report.cells.filter(row => row.startup === startup);
    assert.equal(new Set(rows.filter((_, index) => index % 4 === 0).map(row => row.group)).size, 4);
  }
  assert.equal(report.cells[0].metrics.jain, null);
  assert.equal(report.cells[0].metrics.cpu_demand_ms, null);
  const row = report.cells.find(cell => cell.group === 'D' && cell.concurrency === 2);
  assert.equal(row.anti_mixing_key.workspace_exec, true);
  assert.deepEqual(row.metrics, {
    wall_ms: { p50: 1, p95: 2 }, tool_ms: { p50: 1, p95: 3 }, host_cpu_ms: 7,
    host_cpu_steal_ms: 2, cpu_demand_ms: 9, oncpu_cycles: 4, runnable_wait_cycles: 0,
    jain: .8, peak_memory_bytes: 140, marginal_bytes: 20, completion_rate: 1, void_rate: 0, completed_domains: 2, void_domains: 0, affected_domains: 0,
  });
  assert.match(markdown(report), /D\|2\|cold\|1\/2\|1\/3/);
});

test('rejects control drift, forged fingerprints, duplicate runs and incorrect VM sharing', async () => {
  for (const mutate of [
    sample => sample.controls.vcpus++,
    sample => sample.environment_fingerprint.workspace_exec = true,
    sample => sample.domains[0].run_id = 'duplicate',
    sample => { if (sample.group === 'C') sample.domains.forEach(domain => domain.vm_id = 'shared'); },
    sample => sample.guest_elapsed_tsc_cycles = 999,
  ]) {
    await assert.rejects(compare(controls, cell => {
      const sample = structuredClone(stub(cell));
      mutate(sample);
      return sample;
    }), /comparison/i);
  }
});

test('only valid domains contribute, contaminated batch peaks never become baselines', async () => {
  const report = await compare(controls, cell => {
    const sample = stub(cell);
    if (cell.concurrency <= 2) Object.assign(sample.domains[0], {
      status: 'void', fault_affected: true, wall_ms: 999, tool_ms: [999], oncpu_cycles: null,
    });
    if (cell.concurrency === 8) {
      sample.domains[0].runnable_wait_cycles = null;
      if (cell.group === 'C') sample.domains[1].status = 'void';
    }
    return sample;
  });
  const row = n => report.cells.find(c => c.group === 'D' && c.concurrency === n).metrics;
  for (const key of ['jain', 'oncpu_cycles', 'runnable_wait_cycles']) assert.equal(row(1)[key], null);
  assert.equal(row(1).wall_ms.p50, null);
  assert.equal(row(1).tool_ms.p95, null);
  assert.deepEqual(row(2), {
    wall_ms: { p50: 2, p95: 2 }, tool_ms: { p50: 1, p95: 3 }, host_cpu_ms: null,
    host_cpu_steal_ms: null, cpu_demand_ms: null, oncpu_cycles: 3, runnable_wait_cycles: 0,
    jain: 1, peak_memory_bytes: null, marginal_bytes: null, completion_rate: .5, void_rate: .5,
    completed_domains: 1, void_domains: 1, affected_domains: 1,
  });
  assert.equal(row(4).marginal_bytes, null);
  assert.equal(row(8).runnable_wait_cycles, null);
  assert.equal(row(8).marginal_bytes, 20);
  const partial = report.cells.find(c => c.group === 'C' && c.concurrency === 8).metrics;
  assert.equal(partial.void_domains, 1);
  assert.equal(partial.affected_domains, 0);
});

test('paired differences follow group labels through rotation and propagate missing counters', async () => {
  const report = await compare(controls, cell => ({
    ...stub(cell), host_cpu_ms: { A: 1, B: 4, C: 9, D: 6 }[cell.group],
  }));
  assert.equal(report.deltas.length, 24);
  assert.notDeepEqual(report.cells[0].anti_mixing_key, report.cells[1].anti_mixing_key);
  for (const { pair, metrics } of report.deltas) {
    assert.equal(metrics.host_cpu_ms, { 'B-A': 3, 'D-C': -3, 'D-B': 2 }[pair]);
    assert.equal(metrics.oncpu_cycles, pair === 'D-C' ? 0 : null);
  }
  assert.match(markdown(report), /D-C\|8\|hot/);
});

test('unequal completion counts suppress both cycle totals but retain other differences', async () => {
  const report = await compare(controls, cell => {
    const sample = stub(cell);
    if (cell.group === 'C' && cell.concurrency === 2) sample.domains[0].status = 'void';
    return sample;
  });
  const rows = report.deltas.filter(row => row.pair === 'D-C' && row.concurrency === 2);
  assert.equal(rows.length, 2);
  for (const { metrics } of rows) {
    assert.equal(metrics.oncpu_cycles, null);
    assert.equal(metrics.runnable_wait_cycles, null);
    assert.equal(metrics.completed_domains, 1);
    assert.equal(metrics.wall_p50_ms, -1);
  }
});

test('rejects contradictory status, missing KVM kernels and rehashed pair drift', async () => {
  for (const [group, patch] of [
    ['B', { kernel_sha: null }], ['C', { kernel_sha: null }], ['D', { kernel_sha: null }],
    ['B', { harness_version: '2' }], ['D', { kernel_sha: 'sha256:' + 'b'.repeat(64) }],
    ['C', { toolchain_version: '2' }], ['A', { workspace_exec: true }],
  ]) {
    await assert.rejects(compare(controls, cell => {
      const sample = stub(cell);
      if (group === cell.group) sample.environment_fingerprint = computeEnvironmentFingerprint({
        ...sample.environment_fingerprint, ...patch,
      });
      return sample;
    }), /mismatch/);
  }
  await assert.rejects(compare(controls, cell => {
    const sample = stub(cell);
    sample.domains[0].fault_affected = true;
    return sample;
  }), /mismatch/);
});

test('compare CLI validates, retries, cancels and preserves existing reports with a fake taskset', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'compare-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'controls.json');
  const out = join(dir, 'report');
  const driver = join(dir, 'taskset');
  const args = ['dist/cli.js', 'bench', 'compare', file, '--driver', driver, '--out', out, '--json'];
  const options = { timeout: 45000, env: { ...process.env, PATH: dir } };
  const run = (status, code) => {
    const result = spawnSync(process.execPath, args, { ...options, encoding: 'utf8' });
    assert.equal(result.stderr, '');
    assert.equal(result.status, status, result.error?.message ?? result.stderr);
    const json = JSON.parse(result.stdout);
    assert.equal(json.code, code);
    return json;
  };
  writeFileSync(driver, '#!/bin/sh\necho private-output\necho private-error >&2\nexit 1\n', { mode: 0o700 });
  writeFileSync(file, '{');
  run(3, 'validation_error');
  writeFileSync(file, JSON.stringify({ ...controls, cpuset: '7-0' }));
  run(3, 'validation_error');
  assert.equal(existsSync(out), false);
  writeFileSync(file, JSON.stringify(controls));
  assert.equal(run(2, 'run_failed').error, 'Comparison driver or sample failed: A/1/cold');
  writeFileSync(driver, `#!/bin/sh\necho '{"group":"private-output"}'\n`);
  assert.equal(run(2, 'run_failed').error, 'Comparison driver or sample failed: A/1/cold');

  const marker = driver + '.done';
  writeFileSync(driver, `#!/bin/sh
trap '/bin/sleep 0.3; echo done > "$0.done"; exit 0' TERM
kill -TERM "$PPID"
/bin/sleep 0.1
exit 1
`);
  const child = spawn(process.execPath, args, options);
  let output = '';
  let cleanedBeforeReply;
  child.stdout.on('data', chunk => {
    cleanedBeforeReply ??= existsSync(marker);
    output += chunk;
  });
  const [status] = await once(child, 'close');
  assert.equal(status, 2);
  assert.equal(JSON.parse(output).code, 'cancelled');
  assert.equal(cleanedBeforeReply, true);
  assert.equal(existsSync(out), false);
  const { cells } = await compare(controls, stub);
  const cases = cells.map(({ group, concurrency, startup, metrics, anti_mixing_key, ...rest }) => {
    const cell = { group, concurrency, startup, controls };
    return `'${JSON.stringify(cell)}') echo '${JSON.stringify({ ...cell, ...rest })}' ;;`;
  });
  writeFileSync(driver, `#!/bin/sh\ncase "$4" in\n${cases.join('\n')}\nesac\n`);
  const success = run(0);
  assert.equal(success.cells.length, 32);
  run(3, 'conflict');
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'comparison.json'))), success);
  assert.equal(readFileSync(join(out, 'comparison.md'), 'utf8'), markdown(success));
});
