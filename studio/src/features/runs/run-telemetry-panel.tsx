import type { TelemetryProjectionV1 } from '@studio-api';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';

type Telemetry = Partial<TelemetryProjectionV1>;
type Sample = { status?: 'ok' | 'absent' | 'unknown' | 'unavailable_crash' | string; value?: number | string | boolean | null; unit?: string; trust_level?: string };
const statusLabel: Record<'ok' | 'absent' | 'unknown' | 'unavailable_crash', string> = { ok: '已采集', absent: '未采集', unknown: '未知', unavailable_crash: '崩溃不可用' };
function Metric({ label, sample }: { label: string; sample: Sample }) {
  const status = sample.status;
  const knownStatus = status === 'absent' || status === 'unknown' || status === 'unavailable_crash' ? status : undefined;
  const value = status === 'ok' && sample.value !== null && sample.value !== undefined ? String(sample.value) : (knownStatus ? statusLabel[knownStatus] : (sample.status ? '未知' : '未采集'));
  return <div className="border-l-2 border-border/60 pl-3"><div className="text-[10px] text-muted-foreground">{label}</div><div className={label === 'receipt_sha256' ? 'mt-1 break-all font-mono text-sm tabular-nums' : 'mt-1 font-mono text-sm tabular-nums'}>{value}</div><div className="mt-0.5 text-[9px] text-muted-foreground">{sample.unit ?? '—'} · {sample.trust_level ?? '未知'}</div></div>;
}
export function RunTelemetryPanel({ telemetry }: { telemetry?: Telemetry }) {
  if (!telemetry) return <Card className="p-4 text-xs text-muted-foreground">暂无执行域遥测（旧版运行或尚未生成回执）。</Card>;
  const wall = telemetry.wall_clock; const cpu = telemetry.cpu; const resources = telemetry.resources;
  const missing = { status: 'absent', value: null, unit: '—', trust_level: 'unknown' } as Sample;
  return <Card className="overflow-hidden"><div className="flex items-center justify-between border-b px-4 py-3"><div><h2 className="text-sm font-semibold">执行域遥测</h2><p className="mt-1 text-[11px] text-muted-foreground">按可信度展示；缺失值不以 0 代替</p></div><Badge>{telemetry.identity?.backend ?? '未知'}</Badge></div><div className="grid gap-5 p-4 md:grid-cols-3"><div><div className="mb-3 text-[10px] font-semibold uppercase tracking-wider text-primary">墙钟 / 宿主</div><div className="grid gap-3"><Metric label="wall_ms" sample={wall?.wall_ms ?? missing} /><Metric label="host_user_ms" sample={cpu?.host_user_ms ?? missing} /><Metric label="host_system_ms" sample={cpu?.host_system_ms ?? missing} /><Metric label="host_cpu_steal_ms" sample={cpu?.host_cpu_steal_ms ?? missing} /></div></div><div><div className="mb-3 text-[10px] font-semibold uppercase tracking-wider text-primary">域内 CPU</div><div className="grid gap-3"><Metric label="domain_run_ns" sample={cpu?.domain_run_ns ?? missing} /><Metric label="domain_ready_wait_ns" sample={cpu?.domain_ready_wait_ns ?? missing} /><Metric label="orphans_reaped" sample={resources?.orphans_reaped ?? missing} /></div></div><div><div className="mb-3 text-[10px] font-semibold uppercase tracking-wider text-primary">内存 / 安全 / 回执</div><div className="grid gap-3"><Metric label="session_peak_pages" sample={resources?.session_peak_pages ?? missing} /><Metric label="tool_peak_pages" sample={resources?.tool_peak_pages ?? missing} /><Metric label="oom_scope" sample={resources?.oom_scope ?? missing} /><Metric label="sec_denies" sample={telemetry.security?.security_deny_count ?? missing} /><Metric label="receipt_sha256" sample={telemetry.receipt?.receipt_sha256 ?? missing} /></div></div></div></Card>;
}
