import { useEffect, useMemo, useReducer, useState } from 'react';
import { Flag, Pause, Play, SkipBack, Users } from 'lucide-react';
import type { GhostRaceContract } from '@studio-api';
import { cn, formatDuration, formatNumber } from '@/lib/utils';
import { createPlaybackState, playbackReducer } from '@/state/playback.machine';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/empty-state';
import { Select, SelectItem } from '@/components/ui/select';

export interface SeriesStyle {
  index: number;
  token: string;
  name: string;
  dash: string | undefined;
  marker: 'circle' | 'square' | 'diamond' | 'ring';
}

export const GHOST_RACE_SERIES: readonly SeriesStyle[] = [
  { index: 0, token: 'var(--series-1)', name: 'slate-ink', dash: undefined, marker: 'circle' },
  { index: 1, token: 'var(--series-2)', name: 'deep-teal', dash: '8 3', marker: 'square' },
  { index: 2, token: 'var(--series-3)', name: 'warm-ochre', dash: '4 3', marker: 'diamond' },
  { index: 3, token: 'var(--series-4)', name: 'muted-cobalt', dash: '10 3 2 3', marker: 'ring' },
  { index: 4, token: 'var(--series-5)', name: 'terracotta-clay', dash: '2 2.5', marker: 'circle' },
  { index: 5, token: 'var(--series-6)', name: 'sage-olive', dash: '6 2 2 2', marker: 'square' },
] as const;

export function getSeriesStyle(index: number): SeriesStyle {
  return GHOST_RACE_SERIES[index % GHOST_RACE_SERIES.length]!;
}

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

export function GhostRace({ race }: { race: GhostRaceContract }) {
  const [playback, dispatch] = useReducer(playbackReducer, '16', createPlaybackState);
  const [hoveredRunId, setHoveredRunId] = useState<string | null>(null);
  const [pinnedRunId, setPinnedRunId] = useState<string | null>(null);
  const activeRunId = hoveredRunId ?? pinnedRunId;

  const duration = Number.isFinite(race.timeline_end_ms) && race.timeline_end_ms > 0 ? race.timeline_end_ms : 0;
  const samples = useMemo(() => race.samples ?? [], [race.samples]);

  useEffect(() => {
    dispatch({ type: 'RESET' });
    setHoveredRunId(null);
    setPinnedRunId(null);
  }, [race]);

  useEffect(() => {
    if (!playback.playing || !duration) return;
    const timer = window.setInterval(() => dispatch({ type: 'TICK', duration, intervalMs: 250 }), 250);
    return () => window.clearInterval(timer);
  }, [playback.playing, duration]);

  const seriesByRunId = useMemo(() => {
    const map = new Map<string, SeriesStyle>();
    race.participants.forEach((participant, index) => {
      map.set(participant.run_id, getSeriesStyle(index));
    });
    return map;
  }, [race.participants]);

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
  const milestones = race.milestones.filter(item => item.elapsed_ms <= displayTime).slice(-8).reverse();

  const maxScore = useMemo(
    () => Math.max(1, ...standings.map(row => row.max_score), ...race.participants.map(row => row.final_score)),
    [standings, race.participants],
  );

  const chart = useMemo(() => {
    const width = 1000;
    const height = 200;
    const padY = 8;
    const plotHeight = height - padY * 2;
    const clampX = (ms: number) => {
      if (duration <= 0 || !Number.isFinite(ms)) return 0;
      return Math.min(width, Math.max(0, (ms / duration) * width));
    };
    const clampY = (score: number) => {
      if (!Number.isFinite(score) || maxScore <= 0) return height - padY;
      const ratio = Math.min(1, Math.max(0, score / maxScore));
      return height - padY - ratio * plotHeight;
    };
    return race.participants.map((participant, participantIndex) => {
      const series = getSeriesStyle(participantIndex);
      const points = samples.map(sample => {
        const standing = sample.standings.find(row => row.run_id === participant.run_id);
        const x = clampX(sample.at_elapsed_ms);
        const y = clampY(standing?.score ?? 0);
        return `${x.toFixed(2)},${y.toFixed(2)}`;
      }).join(' ');
      const currentStanding = snapshot?.standings.find(row => row.run_id === participant.run_id);
      const currentY = clampY(currentStanding?.score ?? 0);
      return { participant, participantIndex, series, points, currentY, currentScore: currentStanding?.score ?? 0 };
    });
  }, [race.participants, samples, duration, maxScore, snapshot]);

  // Paint hovered or pinned/active Agent curve LAST so SVG z-order always places it cleanly on top.
  const orderedChart = useMemo(() => {
    if (!activeRunId) return chart;
    const inactive = chart.filter(item => item.participant.run_id !== activeRunId);
    const active = chart.filter(item => item.participant.run_id === activeRunId);
    return [...inactive, ...active];
  }, [chart, activeRunId]);

  const chartMilestones = useMemo(() => {
    if (duration <= 0) return [];
    return race.milestones
      .filter(item => item.verdict === 'AC' || (typeof item.score === 'number' && item.score > 0))
      .map(item => ({
        ...item,
        x: Number.isFinite(item.elapsed_ms) ? Math.min(1000, Math.max(0, (item.elapsed_ms / duration) * 1000)) : 0,
        series: seriesByRunId.get(item.run_id) ?? GHOST_RACE_SERIES[0]!,
      }));
  }, [race.milestones, duration, seriesByRunId]);

  const yTicks = [maxScore, Number((maxScore / 2).toFixed(1)), 0];
  const xTicks = [0, 0.25, 0.5, 0.75, 1].map(ratio => Math.round(duration * ratio));
  const safeDisplayTime = Number.isFinite(displayTime) && displayTime >= 0 ? displayTime : 0;
  const cursorX = duration > 0 ? Math.min(1000, Math.max(0, (safeDisplayTime / duration) * 1000)) : 0;
  const singleSliderMax = duration;
  const singleSliderStep = singleSliderMax > 0 ? Math.min(1000, singleSliderMax) : 1;
  const singleSliderValue = singleSliderMax > 0 ? Math.min(singleSliderMax, safeDisplayTime) : 0;

  return (
    <div className="space-y-5">
      <Card className="overflow-hidden bg-surface">
        <div className="flex flex-col gap-4 border-b border-border-subtle bg-surface-subtle/60 p-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="text-[11px] font-medium text-primary">同步赛时轴</div>
            <h2 className="mt-0.5 text-sm font-semibold">{race.contest_title ?? race.contest_id}</h2>
            <p className="mt-1 text-[11px] text-muted-foreground">{race.participants.length} 个 Agent · {race.scoring_mode.toUpperCase()} · 数据 v{race.data_version}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" size="icon" aria-label="竞速回到起点" onClick={() => dispatch({ type: 'SEEK', cursor: 0 })}>
              <SkipBack className="size-4" />
            </Button>
            <Button
              size="icon"
              aria-label={playback.playing ? '暂停竞速' : '开始竞速'}
              onClick={() => dispatch({ type: 'TOGGLE_PLAY', duration, displayTime })}
            >
              {playback.playing ? <Pause className="size-4" /> : <Play className="size-4" />}
            </Button>
            <span className="mx-2 font-mono text-sm tabular-nums">
              <span className="mr-2 text-[10px] text-muted-foreground">采样时刻</span>
              {formatDuration(displayTime)} / {formatDuration(duration)}
            </span>
            <Select value={playback.speed} onValueChange={speed => dispatch({ type: 'SET_SPEED', speed })} ariaLabel="播放倍速" triggerClassName="w-24">
              <SelectItem value="1">1×</SelectItem>
              <SelectItem value="16">16×</SelectItem>
              <SelectItem value="60">60×</SelectItem>
            </Select>
          </div>
        </div>
        <div className="px-5 py-4">
          {samples.length > 1 ? (
            <input
              aria-label="竞速时间轴"
              aria-valuetext={formatDuration(safeDisplayTime)}
              type="range"
              min={0}
              max={samples.length - 1}
              step={1}
              value={Math.min(samples.length - 1, Math.max(0, snapshotIndex))}
              onChange={event => dispatch({ type: 'SEEK', cursor: samples[Number(event.target.value)]?.at_elapsed_ms ?? 0 })}
              className="h-2 w-full cursor-pointer accent-[var(--primary)]"
            />
          ) : (
            <input
              aria-label="竞速时间轴"
              aria-valuetext={formatDuration(safeDisplayTime)}
              type="range"
              min={0}
              max={singleSliderMax}
              step={singleSliderStep}
              value={singleSliderValue}
              disabled={singleSliderMax === 0}
              onChange={event => dispatch({ type: 'SEEK', cursor: Number(event.target.value) })}
              className="h-2 w-full cursor-pointer accent-[var(--primary)] disabled:cursor-not-allowed disabled:opacity-45"
            />
          )}
        </div>
        {samples.length > 0 && (
          <div className="border-t border-border-subtle p-4 sm:px-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">得分曲线</span>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Agent 曲线图例">
                {race.participants.map((participant, index) => {
                  const series = getSeriesStyle(index);
                  const isActive = activeRunId === participant.run_id;
                  const isDimmed = activeRunId !== null && !isActive;
                  const isPinned = pinnedRunId === participant.run_id;
                  return (
                    <button
                      key={participant.run_id}
                      type="button"
                      data-testid={`ghost-legend-${participant.agent_id}`}
                      data-series-index={series.index}
                      data-series-token={series.token}
                      data-highlighted={isActive ? 'true' : 'false'}
                      data-dimmed={isDimmed ? 'true' : 'false'}
                      aria-pressed={isPinned}
                      onMouseEnter={() => setHoveredRunId(participant.run_id)}
                      onMouseLeave={() => setHoveredRunId(curr => (curr === participant.run_id ? null : curr))}
                      onFocus={() => setHoveredRunId(participant.run_id)}
                      onBlur={() => setHoveredRunId(curr => (curr === participant.run_id ? null : curr))}
                      onClick={() => setPinnedRunId(curr => (curr === participant.run_id ? null : participant.run_id))}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-[3px] px-2 py-1 text-[11px] transition-all',
                        isActive
                          ? 'bg-surface-selected text-foreground font-medium'
                          : 'bg-surface-subtle/80 text-ink-secondary hover:bg-surface-selected/70 hover:text-foreground',
                        isDimmed && 'opacity-45',
                      )}
                    >
                      <svg width="18" height="8" viewBox="0 0 18 8" aria-hidden="true" className="shrink-0">
                        <line
                          x1="0"
                          y1="4"
                          x2="18"
                          y2="4"
                          stroke={series.token}
                          strokeWidth="2.2"
                          strokeDasharray={series.dash}
                        />
                      </svg>
                      <SeriesMarker series={series} size={6} />
                      <span>{participant.agent_name ?? participant.agent_id}</span>
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="grid grid-cols-[44px_1fr] gap-x-2">
              <div className="flex h-48 flex-col justify-between py-0.5 text-right font-mono text-[10px] tabular-nums text-muted-foreground">
                {yTicks.map((tick, idx) => <span key={idx}>{formatNumber(tick)}</span>)}
              </div>
              <div className="min-w-0">
                <div className="relative h-48 w-full">
                  <svg
                    viewBox="0 0 1000 200"
                    preserveAspectRatio="none"
                    className="block h-full w-full text-muted-foreground"
                    role="img"
                    aria-label="各 Agent 得分随赛时变化折线图"
                  >
                    <line x1="0" y1="192" x2="1000" y2="192" stroke="currentColor" strokeOpacity=".26" vectorEffect="non-scaling-stroke" />
                    <line x1="0" y1="100" x2="1000" y2="100" stroke="currentColor" strokeOpacity=".15" strokeDasharray="3 5" vectorEffect="non-scaling-stroke" />
                    <line x1="0" y1="8" x2="1000" y2="8" stroke="currentColor" strokeOpacity=".15" strokeDasharray="3 5" vectorEffect="non-scaling-stroke" />
                    {[250, 500, 750].map(x => (
                      <line key={x} x1={x} y1="8" x2={x} y2="192" stroke="currentColor" strokeOpacity=".1" strokeDasharray="2 4" vectorEffect="non-scaling-stroke" />
                    ))}
                    {chartMilestones.map(item => {
                      const isDimmed = activeRunId !== null && activeRunId !== item.run_id;
                      const reached = item.elapsed_ms <= displayTime;
                      return (
                        <line
                          key={`tick-${item.run_id}-${item.seq}`}
                          x1={item.x}
                          x2={item.x}
                          y1={reached ? 184 : 187}
                          y2={192}
                          stroke={item.series.token}
                          strokeWidth={reached ? 2 : 1.5}
                          strokeOpacity={isDimmed ? 0.18 : reached ? 0.85 : 0.3}
                          vectorEffect="non-scaling-stroke"
                        />
                      );
                    })}
                    {orderedChart.map(({ participant, series, points }) => {
                      const isActive = activeRunId === participant.run_id;
                      const isDimmed = activeRunId !== null && !isActive;
                      return (
                        <g key={participant.run_id} data-curve-group={participant.agent_id}>
                          <polyline
                            data-testid={`ghost-curve-${participant.agent_id}`}
                            data-series-index={series.index}
                            data-series-token={series.token}
                            data-highlighted={isActive ? 'true' : 'false'}
                            data-dimmed={isDimmed ? 'true' : 'false'}
                            points={points}
                            fill="none"
                            stroke={series.token}
                            strokeOpacity={isDimmed ? 0.2 : isActive ? 1 : 0.9}
                            strokeWidth={isActive ? 2.8 : isDimmed ? 1.5 : 2.1}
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
                    <line x1={cursorX} x2={cursorX} y1="8" y2="192" stroke="var(--foreground)" strokeOpacity=".45" strokeWidth="1.25" vectorEffect="non-scaling-stroke" />
                  </svg>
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
                            opacity: isDimmed ? 0.22 : 1,
                          }}
                        >
                          <SeriesMarker
                            series={series}
                            size={isActive ? 9 : 7}
                            className="ring-2 ring-surface"
                          />
                        </span>
                      );
                    })}
                  </div>
                </div>
                <div className="mt-2 flex items-center justify-between font-mono text-[10px] tabular-nums text-muted-foreground">
                  {xTicks.map((ms, idx) => <span key={idx}>{formatDuration(ms, true)}</span>)}
                </div>
              </div>
            </div>
          </div>
        )}
      </Card>

      <Card className="overflow-hidden bg-surface">
        <div className="border-b border-border-subtle bg-surface-subtle/60 px-4 py-3">
          <h2 className="text-sm font-semibold">赛时排名</h2>
          <p className="mt-1 text-[11px] text-muted-foreground">未完成与协议不一致的运行明确标记，不混入正式名次。</p>
        </div>
        {standings.length === 0 ? (
          <EmptyState icon={Users} title="等待竞速采样" description="拖动时间轴或开始播放。" />
        ) : (
          <div className="divide-y divide-border-subtle">
            {standings.map(row => {
              const series = seriesByRunId.get(row.run_id) ?? GHOST_RACE_SERIES[0]!;
              const isActive = activeRunId === row.run_id;
              const isDimmed = activeRunId !== null && !isActive;
              return (
                <div
                  key={row.run_id}
                  data-testid={`ghost-standing-${row.agent_id}`}
                  data-series-index={series.index}
                  data-series-token={series.token}
                  onMouseEnter={() => setHoveredRunId(row.run_id)}
                  onMouseLeave={() => setHoveredRunId(curr => (curr === row.run_id ? null : curr))}
                  className={cn(
                    'grid gap-3 px-4 py-4 transition-colors md:grid-cols-[44px_minmax(160px,1fr)_110px_110px_130px] md:items-center',
                    isActive && 'bg-surface-selected/55',
                    isDimmed && 'opacity-55',
                  )}
                >
                  <div className="font-mono text-lg tabular-nums text-muted-foreground">{row.rank ?? '—'}</div>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <SeriesMarker series={series} size={8} />
                      <span className="text-sm font-medium">{row.agent_name ?? row.agent_id}</span>
                      {row.provisional && <Badge className="border-transparent bg-surface-subtle">暂定</Badge>}
                      {row.unranked && <Badge className="border-transparent bg-surface-subtle">未计名次</Badge>}
                    </div>
                    <div className="mt-1 pl-4 font-mono text-[10px] text-muted-foreground">{row.agent_id} · {row.run_id.slice(0, 8)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-muted-foreground">得分</div>
                    <div className="mt-1 font-mono text-sm tabular-nums">{formatNumber(row.score)} / {formatNumber(row.max_score)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-muted-foreground">通过题数</div>
                    <div className="mt-1 font-mono text-sm tabular-nums">{row.solved_count}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-muted-foreground">罚时</div>
                    <div className="mt-1 font-mono text-sm tabular-nums">{row.penalty}</div>
                  </div>
                  <div className="md:col-span-5">
                    <div className="h-1.5 overflow-hidden rounded-[1px] bg-surface-subtle">
                      <div
                        className="h-full transition-[width] duration-200"
                        style={{
                          width: `${row.max_score ? Math.min(100, row.score / row.max_score * 100) : 0}%`,
                          backgroundColor: row.unranked ? 'var(--warning)' : series.token,
                        }}
                      />
                    </div>
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {row.problems.map(problem => (
                        <span
                          key={problem.id}
                          title={`${problem.id}: ${problem.status}`}
                          style={
                            problem.status === 'accepted'
                              ? { backgroundColor: series.token, borderColor: series.token, color: 'var(--surface)' }
                              : undefined
                          }
                          className={cn(
                            'flex size-6 items-center justify-center rounded-[2px] border font-mono text-[10px] font-medium',
                            problem.status === 'accepted'
                              ? 'font-semibold'
                              : problem.status === 'partial'
                                ? 'border-warning bg-warning/10 text-warning'
                                : 'border-border-subtle bg-surface-subtle text-muted-foreground',
                          )}
                        >
                          {problem.id}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <Card className="overflow-hidden bg-surface">
        <div className="flex items-center gap-2 border-b border-border-subtle bg-surface-subtle/60 px-4 py-3"><Flag className="size-4" /><h2 className="text-sm font-semibold">关键里程碑</h2></div>
        <div className="grid md:grid-cols-2">
          {milestones.map(item => {
            const series = seriesByRunId.get(item.run_id) ?? GHOST_RACE_SERIES[0]!;
            const isDimmed = activeRunId !== null && activeRunId !== item.run_id;
            return (
              <div
                key={`${item.run_id}-${item.seq}`}
                className={cn(
                  'grid grid-cols-[58px_1fr] gap-3 border-b border-border-subtle px-4 py-3 transition-opacity md:odd:border-r',
                  isDimmed && 'opacity-45',
                )}
              >
                <span className="flex items-center gap-1.5 self-start pt-0.5 font-mono text-[10px] tabular-nums text-muted-foreground">
                  <SeriesMarker series={series} size={6} />
                  <span>{formatDuration(item.elapsed_ms, true)}</span>
                </span>
                <div>
                  <div className="text-xs leading-5">{item.summary}</div>
                  <div className="mt-1 font-mono text-[10px] text-muted-foreground">{item.agent_name ?? item.agent_id} · {item.kind.replaceAll('_', ' ')}</div>
                </div>
              </div>
            );
          })}
          {milestones.length === 0 && <p className="p-6 text-xs text-muted-foreground">当前时刻尚无里程碑。</p>}
        </div>
      </Card>
    </div>
  );
}
