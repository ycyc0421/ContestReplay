import type { TelemetryMetric, TelemetryProjectionV1 } from '@studio-api';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';

const statusLabel = { absent: '未采集', unknown: '未知', unavailable_crash: '崩溃不可用' };

export function RunTelemetryPanel({ telemetry }: { telemetry?: TelemetryProjectionV1 }) {
  if (!telemetry) return <Card className="p-4 text-xs text-muted-foreground">暂无执行域遥测（旧版运行或尚未生成回执）。</Card>;
  const { wall_clock, cpu, resources, security, receipt, guest_diag } = telemetry;
  const metrics: Record<string, TelemetryMetric> = {
    wall_ms: wall_clock.wall_ms,
    host_user_ms: cpu.host_user_ms,
    host_system_ms: cpu.host_system_ms,
    host_cpu_steal_ms: cpu.host_cpu_steal_ms,
    domain_run_ns: cpu.domain_run_ns,
    domain_ready_wait_ns: cpu.domain_ready_wait_ns,
    orphans_reaped: resources.orphans_reaped,
    session_peak_pages: resources.session_peak_pages,
    tool_peak_pages: resources.tool_peak_pages,
    oom_scope: resources.oom_scope,
    sec_denies: security.security_deny_count,
    receipt_sha256: receipt.receipt_sha256,
    guest_diag_events: guest_diag.event_count,
    guest_diag_dropped: guest_diag.dropped_count,
  };
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center justify-between border-b px-4 py-3">
        <h2 className="text-sm font-semibold">执行域遥测</h2>
        <Badge>{telemetry.identity.backend} · {receipt.present ? '有回执' : '无回执'}</Badge>
      </div>
      <div className="grid gap-5 p-4 md:grid-cols-3">
        {(['host_measured', 'kernel_receipt', 'guest_reported'] as const).map(trust => (
          <section key={trust}>
            <h3 className="mb-3 text-xs font-semibold text-primary">{trust}</h3>
            <dl className="grid gap-3">
              {Object.entries(metrics).filter(([, sample]) => sample.trust_level === trust).map(([label, sample]) => (
                <div key={label} className="border-l-2 border-border/60 pl-3">
                  <dt className="text-[10px] text-muted-foreground">{label}</dt>
                  <dd className="mt-1 break-all font-mono text-sm tabular-nums">
                    {sample.status === 'ok' ? String(sample.value) + ' ' + sample.unit : statusLabel[sample.status]}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Card>
  );
}
