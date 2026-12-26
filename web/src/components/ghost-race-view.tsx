import { useEffect, useMemo, useReducer, useState } from 'react';
import { Flag, Pause, Play, SkipBack, Sparkles, Users, X } from 'lucide-react';
import {
  createPlaybackState,
  GHOST_RACE_SERIES,
  getSeriesStyle,
  playbackReducer,
  type GhostRaceTimeline,
  type SeriesStyle,
} from '@web/lib/ghost-race';
import { cn, formatDuration, formatNumber } from '@web/lib/utils';
import { Badge, Button, Card, Select, SelectItem } from './ui';
import { VendorIcon } from './vendor-icon';

function SeriesMarker({
  series,
  size = 7,
  className,
}: {
  series: SeriesStyle;
  size?: number;
  className?: string;
}) {
  if (series.marker === 'square') {
    return (
      <span
        aria-hidden="true"
        className={cn('inline-block shrink-0 rounded-[1px]', className)}
        style={{ width: size, height: size, backgroundColor: series.token }}
      />
    );
  }
  if (series.marker === 'diamond') {
    return (
      <span
        aria-hidden="true"
        className={cn('inline-block shrink-0 rotate-45 rounded-[1px]', className)}
        style={{ width: size - 1, height: size - 1, backgroundColor: series.token }}
      />
    );
  }
  if (series.marker === 'ring') {
    return (
      <span
        aria-hidden="true"
        className={cn('inline-block shrink-0 rounded-full border-2 bg-surface', className)}
        style={{ width: size + 1, height: size + 1, borderColor: series.token }}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn('inline-block shrink-0 rounded-full', className)}
      style={{ width: size, height: size, backgroundColor: series.token }}
    />
  );
}

export interface GhostRaceViewProps {
  timeline: GhostRaceTimeline | null;
  hasConsistentImport: boolean;
  onQuickSelectTop: (includeImport: boolean) => void;
  onBackToStandings: () => void;
  onClearSelection: () => void;
}

export function GhostRaceView({
  timeline,
  hasConsistentImport,
  onQuickSelectTop,
  onBackToStandings,
  onClearSelection,
}: GhostRaceViewProps) {
  const initialEnd = timeline?.timeline_end_ms ?? 0;
  const [playback, dispatch] = useReducer(
    playbackReducer,
    { cursor: initialEnd, speed: '16' },
    init => createPlaybackState(init.cursor, init.speed),
  );
  const [hoveredRunId, setHoveredRunId] = useState<string | null>(null);
  const [pinnedRunId, setPinnedRunId] = useState<string | null>(null);
  const activeRunId = hoveredRunId ?? pinnedRunId;

  const duration = timeline?.timeline_end_ms ?? 0;
  const samples = useMemo(() => timeline?.samples ?? [], [timeline?.samples]);

  // Default cursor to final moment (or 65% mark if user wants live trajectory) — let's default to timeline_end_ms so full curves and final state are immediately legible, and clicking Play starts smoothly from 0!
  useEffect(() => {
    dispatch({ type: 'RESET', cursor: duration });
    setHoveredRunId(null);
    setPinnedRunId(null);
  }, [timeline, duration]);

  useEffect(() => {
    if (!playback.playing || !duration) return;
    const timer = window.setInterval(() => dispatch({ type: 'TICK', duration, intervalMs: 200 }), 200);
    return () => window.clearInterval(timer);
  }, [playback.playing, duration]);

  const seriesByRunId = useMemo(() => {
    const map = new Map<string, SeriesStyle>();
    timeline?.participants.forEach((p, idx) => map.set(p.run_id, getSeriesStyle(idx)));
    return map;
  }, [timeline]);

  const snapshotIndex = useMemo(() => {
    let idx = 0;
    for (let i = 0; i < samples.length; i++) {
      if (samples[i]!.at_elapsed_ms <= playback.cursor) idx = i;
      else break;
    }
    return idx;
  }, [samples, playback.cursor]);

  const snapshot = samples[snapshotIndex];
  const displayTime = snapshot?.at_elapsed_ms ?? playback.cursor;
  const standings = snapshot?.standings ?? [];
  const milestones = useMemo(
    () => (timeline?.milestones ?? []).filter(m => m.elapsed_ms <= displayTime).slice(-10).reverse(),
    [timeline?.milestones, displayTime],
  );

  const maxScore = useMemo(() => {
    if (!timeline) return 1;
    return Math.max(
      1,
      ...timeline.participants.map(p => p.final_max_score),
      ...timeline.participants.map(p => p.final_primary),
    );
  }, [timeline]);

  const chart = useMemo(() => {
    if (!timeline) return [];
    const width = 1000;
    const height = 200;
    const padY = 10;
    const plotHeight = height - padY * 2;
    const clampX = (ms: number) => (duration > 0 ? Math.min(width, Math.max(0, (ms / duration) * width)) : 0);
    const clampY = (val: number) => {
      const ratio = maxScore > 0 ? Math.min(1, Math.max(0, val / maxScore)) : 0;
      return height - padY - ratio * plotHeight;
    };

    return timeline.participants.map((participant, idx) => {
      const series = getSeriesStyle(idx);
      // Build crisp horizontal step polyline (true contest step function: holds previous score until next submission)
      const coords: string[] = [];
      let prevY = clampY(0);
      for (let i = 0; i < samples.length; i++) {
        const sample = samples[i]!;
        const st = sample.standings.find(s => s.run_id === participant.run_id);
        const x = clampX(sample.at_elapsed_ms);
        const y = clampY(st?.primary ?? 0);
        if (i > 0) {
          coords.push(`${x.toFixed(2)},${prevY.toFixed(2)}`);
        }
        coords.push(`${x.toFixed(2)},${y.toFixed(2)}`);
        prevY = y;
      }
      const currentStanding = snapshot?.standings.find(s => s.run_id === participant.run_id);
      const currentY = clampY(currentStanding?.primary ?? 0);
      return {
        participant,
        series,
        points: coords.join(' '),
        currentY,
        currentScore: currentStanding?.primary ?? 0,
      };
    });
  }, [timeline, samples, duration, maxScore, snapshot]);

  // Paint hovered or pinned curve LAST so SVG z-order always renders active curve cleanly on top
  const orderedChart = useMemo(() => {
    if (!activeRunId) return chart;
    return [
      ...chart.filter(item => item.participant.run_id !== activeRunId),
      ...chart.filter(item => item.participant.run_id === activeRunId),
    ];
  }, [chart, activeRunId]);

  const chartMilestones = useMemo(() => {
    if (!timeline || duration <= 0) return [];
    return timeline.milestones.map(item => ({
      ...item,
      x: Math.min(1000, Math.max(0, (item.elapsed_ms / duration) * 1000)),
      series: seriesByRunId.get(item.run_id) ?? GHOST_RACE_SERIES[0]!,
    }));
  }, [timeline, duration, seriesByRunId]);

  if (!timeline) {
    return (
      <Card className="px-6 py-14 text-center">
        <div className="mx-auto flex size-10 items-center justify-center rounded-[3px] border border-border-subtle bg-surface-subtle text-muted-foreground">
          <Users className="size-5" />
        </div>
        <h2 className="mt-4 text-sm font-semibold text-foreground">选择同场次运行开启 Ghost Racing</h2>
        <p className="mx-auto mt-1.5 max-w-md text-xs leading-5 text-muted-foreground">
          在排行榜中点击每行的「+ 竞速」勾选 1–6 个同场次运行，或使用下方快捷预设直接载入对比。支持将官方配置与您本机导入的协议一致自跑结果放在同一赛时轴上同步回放。
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          {hasConsistentImport && (
            <Button onClick={() => onQuickSelectTop(true)}>
              <Sparkles className="size-3.5" />
              载入官方前 3 + 自跑导入对比
            </Button>
          )}
          <Button variant={hasConsistentImport ? 'secondary' : 'primary'} onClick={() => onQuickSelectTop(false)}>
            <Flag className="size-3.5" />
            载入当前场次前 4 名对比
          </Button>
          <Button variant="ghost" onClick={onBackToStandings}>
            返回排行榜自选
          </Button>
        </div>
      </Card>
    );
  }

  const yTicks = [maxScore, Number((maxScore / 2).toFixed(1)), 0];
  const xTicks = [0, 0.25, 0.5, 0.75, 1].map(ratio => Math.round(duration * ratio));
  const cursorX = duration > 0 ? Math.min(1000, Math.max(0, (displayTime / duration) * 1000)) : 0;

  return (
    <div className="space-y-4" data-testid="ghost-race-view">
      {/* Synchronized Timeline & Chart Card */}
      <Card className="overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-border-subtle bg-surface-subtle/60 px-4 py-3.5 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[15px] font-bold tracking-[-0.015em] text-foreground">
                赛时竞速 · {timeline.contest_title}
              </h2>
              <Badge tone="solid">{timeline.scoring_mode.toUpperCase()}</Badge>
              <span className="font-mono text-[11px] text-muted-foreground">
                {timeline.participants.length} 条轨迹 · 数据 v{timeline.data_version}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="icon"
              aria-label="回到赛时起点"
              onClick={() => dispatch({ type: 'SEEK', cursor: 0 })}
            >
              <SkipBack className="size-3.5" />
            </Button>
            <Button
              size="sm"
              aria-label={playback.playing ? '暂停竞速' : '播放竞速'}
              onClick={() => dispatch({ type: 'TOGGLE_PLAY', duration })}
            >
              {playback.playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
              <span>{playback.playing ? '暂停' : '播放'}</span>
            </Button>
            <span className="mx-1 font-mono text-xs tabular-nums text-foreground">
              {formatDuration(displayTime)} <span className="text-muted-foreground">/ {formatDuration(duration)}</span>
            </span>
            <Select
              value={playback.speed}
              onValueChange={speed => dispatch({ type: 'SET_SPEED', speed })}
              ariaLabel="播放倍速"
              triggerClassName="w-20"
            >
              <SelectItem value="1">1×</SelectItem>
              <SelectItem value="4">4×</SelectItem>
              <SelectItem value="16">16×</SelectItem>
              <SelectItem value="64">64×</SelectItem>
            </Select>
            <Button variant="ghost" size="sm" onClick={onClearSelection}>
              <X className="size-3.5" />
              清空
            </Button>
          </div>
        </div>

        {/* Scrubbable Slider */}
        <div className="border-b border-border-subtle px-5 py-3">
          <input
            type="range"
            aria-label="竞速时间轴"
            aria-valuetext={formatDuration(displayTime)}
            min={0}
            max={Math.max(0, samples.length - 1)}
            step={1}
            value={Math.min(Math.max(0, samples.length - 1), snapshotIndex)}
            onChange={e => {
              const target = samples[Number(e.target.value)];
              if (target) dispatch({ type: 'SEEK', cursor: target.at_elapsed_ms });
            }}
            className="h-1.5 w-full cursor-pointer accent-[var(--primary)]"
          />
        </div>

        {/* Interactive Legend + Step Score SVG */}
        <div className="p-4 sm:px-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {timeline.scoring_mode === 'icpc' ? '累计过题曲线' : '累计得分曲线'}（悬停或点击图例置顶聚焦）
            </span>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="竞速轨迹图例">
              {timeline.participants.map((p, idx) => {
                const series = getSeriesStyle(idx);
                const isActive = activeRunId === p.run_id;
                const isDimmed = activeRunId !== null && !isActive;
                const isPinned = pinnedRunId === p.run_id;
                return (
                  <button
                    key={p.run_id}
                    type="button"
                    data-testid={`ghost-legend-${p.agent_id}`}
                    data-series-index={series.index}
                    data-highlighted={isActive ? 'true' : 'false'}
                    aria-pressed={isPinned}
                    onMouseEnter={() => setHoveredRunId(p.run_id)}
                    onMouseLeave={() => setHoveredRunId(curr => (curr === p.run_id ? null : curr))}
                    onFocus={() => setHoveredRunId(p.run_id)}
                    onBlur={() => setHoveredRunId(curr => (curr === p.run_id ? null : curr))}
                    onClick={() => setPinnedRunId(curr => (curr === p.run_id ? null : p.run_id))}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-[2px] border px-2 py-1 text-[11px] transition-all',
                      isActive
                        ? 'border-primary bg-surface-selected font-medium text-foreground'
                        : 'border-border-subtle bg-surface-subtle text-ink-secondary hover:border-border hover:text-foreground',
                      isDimmed && 'opacity-45',
                    )}
                  >
                    <svg width="16" height="8" viewBox="0 0 16 8" aria-hidden="true" className="shrink-0">
                      <line
                        x1="0"
                        y1="4"
                        x2="16"
                        y2="4"
                        stroke={series.token}
                        strokeWidth="2.2"
                        strokeDasharray={series.dash}
                      />
                    </svg>
                    <SeriesMarker series={series} size={6} />
                    <VendorIcon
                      vendor={p.model_vendor}
                      requested={p.model_requested}
                      familyKey={p.model_family_key}
                      size="xs"
                      framed={false}
                    />
                    <span>{p.agent_name}</span>
                    {p.source === 'imported' && (
                      <span className="rounded-[2px] bg-[var(--series-2)]/15 px-1 font-mono text-[9px] text-[var(--series-2)]">
                        自跑
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-[44px_1fr] gap-x-2">
            <div className="flex h-52 flex-col justify-between py-1 text-right font-mono text-[10px] tabular-nums text-muted-foreground">
              {yTicks.map((tick, i) => (
                <span key={i}>{formatNumber(tick)}</span>
              ))}
            </div>
            <div className="min-w-0">
              <div className="relative h-52 w-full">
                <svg
                  viewBox="0 0 1000 200"
                  preserveAspectRatio="none"
                  className="block h-full w-full text-muted-foreground"
                  role="img"
                  aria-label="赛时得分同步对比折线图"
                >
                  <line x1="0" y1="190" x2="1000" y2="190" stroke="currentColor" strokeOpacity=".26" vectorEffect="non-scaling-stroke" />
                  <line x1="0" y1="100" x2="1000" y2="100" stroke="currentColor" strokeOpacity=".15" strokeDasharray="3 5" vectorEffect="non-scaling-stroke" />
                  <line x1="0" y1="10" x2="1000" y2="10" stroke="currentColor" strokeOpacity=".15" strokeDasharray="3 5" vectorEffect="non-scaling-stroke" />
                  {[250, 500, 750].map(x => (
                    <line key={x} x1={x} y1="10" x2={x} y2="190" stroke="currentColor" strokeOpacity=".1" strokeDasharray="2 4" vectorEffect="non-scaling-stroke" />
                  ))}

                  {/* Milestone ticks along baseline */}
                  {chartMilestones.map(m => {
                    const dimmed = activeRunId !== null && activeRunId !== m.run_id;
                    const reached = m.elapsed_ms <= displayTime;
                    return (
                      <line
                        key={`tick-${m.seq}`}
                        x1={m.x}
                        x2={m.x}
                        y1={reached ? 182 : 185}
                        y2={190}
                        stroke={m.series.token}
                        strokeWidth={reached ? 2 : 1.4}
                        strokeOpacity={dimmed ? 0.16 : reached ? 0.85 : 0.28}
                        vectorEffect="non-scaling-stroke"
                      />
                    );
                  })}

                  {/* Curves (active curve rendered LAST for SVG z-order top) */}
                  {orderedChart.map(({ participant, series, points }) => {
                    const isActive = activeRunId === participant.run_id;
                    const isDimmed = activeRunId !== null && !isActive;
                    return (
                      <g key={participant.run_id} data-curve-group={participant.agent_id}>
                        <polyline
                          data-testid={`ghost-curve-${participant.agent_id}`}
                          data-highlighted={isActive ? 'true' : 'false'}
                          points={points}
                          fill="none"
                          stroke={series.token}
                          strokeOpacity={isDimmed ? 0.2 : isActive ? 1 : 0.9}
                          strokeWidth={isActive ? 2.8 : isDimmed ? 1.4 : 2.1}
                          strokeDasharray={series.dash}
                          strokeLinejoin="round"
                          strokeLinecap="round"
                          vectorEffect="non-scaling-stroke"
                          style={{ transition: 'stroke-opacity 150ms ease, stroke-width 150ms ease' }}
                        />
                        <polyline
                          points={points}
                          fill="none"
                          stroke="transparent"
                          strokeWidth={14}
                          vectorEffect="non-scaling-stroke"
                          className="cursor-pointer"
                          onMouseEnter={() => setHoveredRunId(participant.run_id)}
                          onMouseLeave={() => setHoveredRunId(curr => (curr === participant.run_id ? null : curr))}
                          onClick={() => setPinnedRunId(curr => (curr === participant.run_id ? null : participant.run_id))}
                        />
                      </g>
                    );
                  })}

                  {/* Playback cursor */}
                  <line
                    x1={cursorX}
                    x2={cursorX}
                    y1="10"
                    y2="190"
                    stroke="var(--foreground)"
                    strokeOpacity=".48"
                    strokeWidth="1.25"
                    vectorEffect="non-scaling-stroke"
                  />
                </svg>

                {/* Live cursor dots */}
                <div className="pointer-events-none absolute inset-0 overflow-visible" aria-hidden="true">
                  {orderedChart.map(({ participant, series, currentY }) => {
                    const isActive = activeRunId === participant.run_id;
                    const isDimmed = activeRunId !== null && !isActive;
                    return (
                      <span
                        key={`dot-${participant.run_id}`}
                        className="absolute flex -translate-x-1/2 -translate-y-1/2 items-center justify-center transition-opacity duration-150"
                        style={{
                          left: `${Math.min(100, Math.max(0, (cursorX / 1000) * 100))}%`,
                          top: `${Math.min(100, Math.max(0, (currentY / 200) * 100))}%`,
                          opacity: isDimmed ? 0.2 : 1,
                        }}
                      >
                        <SeriesMarker series={series} size={isActive ? 9 : 7} className="ring-2 ring-surface" />
                      </span>
                    );
                  })}
                </div>
              </div>

              <div className="mt-2 flex items-center justify-between font-mono text-[10px] tabular-nums text-muted-foreground">
                {xTicks.map((ms, i) => (
                  <span key={i}>{formatDuration(ms, true)}</span>
                ))}
              </div>
            </div>
          </div>
        </div>
      </Card>

      {/* Live Standings at Cursor t */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-surface-subtle/60 px-4 py-3">
          <div>
            <h3 className="text-xs font-semibold text-foreground">
              当前时刻实时排名 · {formatDuration(displayTime)}
            </h3>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              各题状态格同步反映截至当前赛时指针的 AC / 部分分 / 已尝试进展。
            </p>
          </div>
        </div>

        <div className="divide-y divide-border-subtle">
          {standings.map(row => {
            const series = seriesByRunId.get(row.run_id) ?? GHOST_RACE_SERIES[0]!;
            const isActive = activeRunId === row.run_id;
            const isDimmed = activeRunId !== null && !isActive;
            const progressPct = row.max_score > 0 ? Math.min(100, (row.primary / row.max_score) * 100) : 0;

            return (
              <div
                key={row.run_id}
                data-testid={`ghost-standing-${row.agent_id}`}
                onMouseEnter={() => setHoveredRunId(row.run_id)}
                onMouseLeave={() => setHoveredRunId(curr => (curr === row.run_id ? null : curr))}
                className={cn(
                  'grid gap-3 px-4 py-3.5 transition-colors md:grid-cols-[44px_minmax(220px,1fr)_110px_90px_110px] md:items-center',
                  isActive && 'bg-surface-selected/55',
                  isDimmed && 'opacity-50',
                )}
              >
                <div className="font-mono text-base font-semibold tabular-nums text-muted-foreground">
                  {row.rank !== null ? `#${row.rank}` : '—'}
                </div>

                <div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <SeriesMarker series={series} size={8} />
                    <VendorIcon
                      vendor={row.model_vendor}
                      requested={row.model_requested}
                      familyKey={row.model_family_key}
                      size="sm"
                    />
                    <span className="text-xs font-semibold text-foreground">{row.agent_name}</span>
                    {row.source === 'imported' && <Badge tone="teal">自跑导入</Badge>}
                    {row.unranked && <Badge tone="warning">未计名次</Badge>}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1 pl-3.5 font-mono text-[10px] text-muted-foreground">
                    <span>effort:{row.reasoning_effort ?? 'default'}</span>
                    <span>·</span>
                    <span>{row.speed_tier}</span>
                  </div>
                </div>

                <div>
                  <div className="text-[10px] text-muted-foreground">
                    {timeline.scoring_mode === 'icpc' ? '通过' : '当前得分'}
                  </div>
                  <div className="mt-0.5 font-mono text-xs font-semibold tabular-nums">
                    {formatNumber(row.primary)} / {formatNumber(row.max_score)}
                  </div>
                </div>

                <div>
                  <div className="text-[10px] text-muted-foreground">AC 题数</div>
                  <div className="mt-0.5 font-mono text-xs tabular-nums">{row.solved_count}</div>
                </div>

                <div>
                  <div className="text-[10px] text-muted-foreground">
                    {timeline.scoring_mode === 'icpc' ? '罚时' : '最近提分'}
                  </div>
                  <div className="mt-0.5 font-mono text-xs tabular-nums">{row.secondary_label}</div>
                </div>

                <div className="md:col-span-5">
                  <div className="h-1.5 overflow-hidden rounded-[1px] bg-surface-subtle">
                    <div
                      className="h-full transition-[width] duration-200"
                      style={{
                        width: `${progressPct}%`,
                        backgroundColor: row.unranked ? 'var(--warning)' : series.token,
                      }}
                    />
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {row.problems.map(prob => (
                      <span
                        key={prob.id}
                        title={`${prob.id}: ${prob.status}${prob.score > 0 ? ` (${prob.score})` : ''}`}
                        style={
                          prob.status === 'accepted'
                            ? { backgroundColor: series.token, borderColor: series.token, color: 'var(--surface)' }
                            : undefined
                        }
                        className={cn(
                          'flex h-6 min-w-6 items-center justify-center rounded-[2px] border px-1 font-mono text-[10px]',
                          prob.status === 'accepted'
                            ? 'font-semibold'
                            : prob.status === 'partial'
                              ? 'border-warning bg-warning/10 font-medium text-warning'
                              : prob.status === 'attempted'
                                ? 'border-border bg-muted text-ink-secondary'
                                : 'border-border-subtle bg-surface-subtle text-muted-foreground',
                        )}
                      >
                        {prob.id}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </Card>

      {/* Milestones Feed */}
      <Card className="overflow-hidden">
        <div className="flex items-center gap-2 border-b border-border-subtle bg-surface-subtle/60 px-4 py-3">
          <Flag className="size-3.5 text-muted-foreground" />
          <h3 className="text-xs font-semibold text-foreground">关键里程碑</h3>
        </div>
        {milestones.length === 0 ? (
          <p className="px-4 py-6 text-xs text-muted-foreground">当前时刻尚无过题或提分里程碑。</p>
        ) : (
          <div className="grid md:grid-cols-2">
            {milestones.map(m => {
              const series = seriesByRunId.get(m.run_id) ?? GHOST_RACE_SERIES[0]!;
              const dimmed = activeRunId !== null && activeRunId !== m.run_id;
              return (
                <div
                  key={m.seq}
                  className={cn(
                    'grid grid-cols-[64px_1fr] gap-3 border-b border-border-subtle px-4 py-2.5 transition-opacity md:odd:border-r',
                    dimmed && 'opacity-45',
                  )}
                >
                  <span className="flex items-center gap-1.5 self-start pt-0.5 font-mono text-[10px] tabular-nums text-muted-foreground">
                    <SeriesMarker series={series} size={6} />
                    <span>{formatDuration(m.elapsed_ms, true)}</span>
                  </span>
                  <div>
                    <div className="text-xs text-foreground">{m.summary}</div>
                    <div className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                      {m.source === 'imported' ? '自跑导入 · ' : ''}
                      {m.kind === 'accepted' ? 'AC' : '部分分更新'}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}
