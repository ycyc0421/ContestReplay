import { useEffect, useMemo, useState } from 'react';
import {
  Braces,
  Flag,
  Moon,
  ShieldCheck,
  Sun,
  Trophy,
  Upload,
  Users,
  X,
} from 'lucide-react';
import {
  datasetMetaSchema,
  parseResultsBundle,
  type DatasetMeta,
  type NormalizedResult,
} from '@web/lib/results-schema';
import { extractContestBaselines } from '@web/lib/scoring';
import {
  auditImportedResults,
  buildLeaderboard,
  type LeaderboardViewMode,
  type ScoringFilter,
  type SpeedTrackFilter,
} from '@web/lib/leaderboard';
import { buildGhostRaceTimeline } from '@web/lib/ghost-race';
import { cn, shortId } from '@web/lib/utils';
import { Badge, Button, Card, SegmentedTabs } from '@web/components/ui';
import { StandingsView } from '@web/components/standings-table';
import { GhostRaceView } from '@web/components/ghost-race-view';
import { ImportDialog } from '@web/components/import-dialog';

type ActiveTab = 'standings' | 'race';

export interface AppProps {
  initialOfficialResults?: NormalizedResult[];
  initialDatasetMeta?: DatasetMeta;
  initialSampleResults?: NormalizedResult[];
}

function ThemeToggle() {
  const [dark, setDark] = useState(() => {
    if (typeof document === 'undefined') return false;
    return document.documentElement.classList.contains('dark');
  });

  const toggle = () => {
    setDark(prev => {
      const next = !prev;
      document.documentElement.classList.toggle('dark', next);
      try {
        localStorage.setItem('cr.web.theme', next ? 'dark' : 'light');
      } catch {
        // Ignore restricted storage
      }
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', next ? '#121314' : '#f3f3f1');
      return next;
    });
  };

  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={toggle}
      aria-label={dark ? '切换浅色主题' : '切换深色主题'}
      title={dark ? '切换浅色主题' : '切换深色主题'}
    >
      {dark ? <Sun className="size-4" /> : <Moon className="size-4" />}
    </Button>
  );
}

export function App({
  initialOfficialResults,
  initialDatasetMeta,
  initialSampleResults,
}: AppProps) {
  const [officialResults, setOfficialResults] = useState<NormalizedResult[]>(initialOfficialResults ?? []);
  const [datasetMeta, setDatasetMeta] = useState<DatasetMeta | undefined>(initialDatasetMeta);
  const [loading, setLoading] = useState(!initialOfficialResults);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [importedResults, setImportedResults] = useState<NormalizedResult[]>([]);
  const [importSourceLabel, setImportSourceLabel] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [sampleLoading, setSampleLoading] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importErrorDetails, setImportErrorDetails] = useState<string[] | undefined>(undefined);

  const [activeTab, setActiveTab] = useState<ActiveTab>('standings');
  const [contestId, setContestId] = useState<string>(() => initialOfficialResults?.[0]?.contest_id ?? '');
  const [viewMode, setViewMode] = useState<LeaderboardViewMode>('grouped');
  const [speedTrack, setSpeedTrack] = useState<SpeedTrackFilter>('all');
  const [scoringFilter, setScoringFilter] = useState<ScoringFilter>('auto');
  const [vendor, setVendor] = useState('all');
  const [harness, setHarness] = useState('all');
  const [search, setSearch] = useState('');
  const [includeInconsistentImports, setIncludeInconsistentImports] = useState(false);
  const [selectedRaceIds, setSelectedRaceIds] = useState<Set<string>>(new Set());

  // Fetch static official-results.json (+ optional dataset-meta.json) when not injected by tests
  useEffect(() => {
    if (initialOfficialResults) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      setLoadError(null);
      try {
        const res = await fetch('./data/official-results.json');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json: unknown = await res.json();
        const parsed = parseResultsBundle(json, 'official');
        if (!parsed.ok) throw new Error(parsed.error);
        if (cancelled) return;
        setOfficialResults(parsed.results);
        if (parsed.results.length > 0) {
          setContestId(curr => curr || parsed.results[0]!.contest_id);
        }
        try {
          const metaRes = await fetch('./data/dataset-meta.json');
          if (metaRes.ok) {
            const metaParsed = datasetMetaSchema.safeParse(await metaRes.json());
            if (!cancelled && metaParsed.success) setDatasetMeta(metaParsed.data);
          }
        } catch {
          // Optional metadata sidecar; ignore if user replaced official-results.json standalone
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : '无法加载静态榜单数据');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialOfficialResults]);

  const baselines = useMemo(() => extractContestBaselines(officialResults), [officialResults]);

  const activeContestId = useMemo(() => {
    if (contestId && baselines.some(b => b.contest_id === contestId)) return contestId;
    return baselines[0]?.contest_id ?? '';
  }, [contestId, baselines]);

  const auditedImports = useMemo(
    () => auditImportedResults(importedResults, baselines),
    [importedResults, baselines],
  );

  const leaderboard = useMemo(
    () =>
      buildLeaderboard(officialResults, importedResults, baselines, {
        contestId: activeContestId,
        viewMode,
        speedTrack,
        scoringMode: scoringFilter,
        vendor,
        harness,
        search,
        includeInconsistentImports,
      }),
    [
      officialResults,
      importedResults,
      baselines,
      activeContestId,
      viewMode,
      speedTrack,
      scoringFilter,
      vendor,
      harness,
      search,
      includeInconsistentImports,
    ],
  );

  // Pool of eligible (official + consistent imported) runs in active contest for Ghost Racing
  const contestRacePool = useMemo(() => {
    const map = new Map<string, { result: NormalizedResult; unranked: boolean }>();
    for (const run of officialResults) {
      if (run.contest_id === activeContestId) map.set(run.run_id, { result: run, unranked: false });
    }
    for (const item of auditedImports) {
      if (item.result.contest_id === activeContestId && item.consistency.status === 'consistent') {
        if (!map.has(item.result.run_id)) {
          map.set(item.result.run_id, { result: item.result, unranked: false });
        }
      }
    }
    return map;
  }, [officialResults, auditedImports, activeContestId]);

  const activeSelectedRaceEntries = useMemo(() => {
    const list: { result: NormalizedResult; unranked: boolean }[] = [];
    for (const id of selectedRaceIds) {
      const entry = contestRacePool.get(id);
      if (entry) list.push(entry);
    }
    return list;
  }, [selectedRaceIds, contestRacePool]);

  const ghostTimeline = useMemo(() => {
    if (activeSelectedRaceEntries.length === 0) return null;
    const knownProblems = datasetMeta?.contests?.[activeContestId]?.problem_ids;
    return buildGhostRaceTimeline(activeSelectedRaceEntries, leaderboard.effectiveScoringMode, knownProblems);
  }, [activeSelectedRaceEntries, leaderboard.effectiveScoringMode, datasetMeta, activeContestId]);

  const handleSwitchContest = (nextId: string) => {
    setContestId(nextId);
    setScoringFilter('auto');
    setVendor('all');
    setHarness('all');
    setSearch('');
    setSelectedRaceIds(new Set());
  };

  const handleToggleRaceRun = (runId: string) => {
    setSelectedRaceIds(prev => {
      const next = new Set(prev);
      if (next.has(runId)) {
        next.delete(runId);
        return next;
      }
      if (next.size >= 6) return prev;
      next.add(runId);
      return next;
    });
  };

  const handleQuickSelectTop = (includeImport: boolean) => {
    const picks: string[] = [];
    if (includeImport) {
      for (const item of auditedImports) {
        if (item.result.contest_id === activeContestId && item.consistency.status === 'consistent') {
          picks.push(item.result.run_id);
          break;
        }
      }
    }
    for (const row of leaderboard.rows) {
      if (row.isUnranked) continue;
      if (picks.includes(row.result.run_id)) continue;
      picks.push(row.result.run_id);
      if (picks.length >= 4) break;
    }
    setSelectedRaceIds(new Set(picks));
  };

  const handleImportResults = (results: NormalizedResult[], sourceLabel: string) => {
    setImportedResults(results);
    setImportSourceLabel(sourceLabel);
    setImportError(null);
    setImportErrorDetails(undefined);
    // If none of the imported runs match the current contest, jump to the first consistent imported run's contest
    const matchesCurrent = results.some(r => r.contest_id === activeContestId);
    if (!matchesCurrent) {
      const firstMatchingBaseline = results.find(r => baselines.some(b => b.contest_id === r.contest_id));
      if (firstMatchingBaseline) {
        handleSwitchContest(firstMatchingBaseline.contest_id);
      }
    }
  };

  const handleLoadSampleImport = async () => {
    if (initialSampleResults) {
      handleImportResults(initialSampleResults, 'sample-import.json');
      return;
    }
    setSampleLoading(true);
    setImportError(null);
    setImportErrorDetails(undefined);
    try {
      const res = await fetch('./data/sample-import.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json: unknown = await res.json();
      const parsed = parseResultsBundle(json, 'imported');
      if (!parsed.ok) {
        setImportError(parsed.error);
        setImportErrorDetails(parsed.details);
        return;
      }
      handleImportResults(parsed.results, 'sample-import.json');
    } catch (err) {
      setImportError('加载示例自跑包失败，请改用本地文件导入。');
      setImportErrorDetails([err instanceof Error ? err.message : String(err)]);
    } finally {
      setSampleLoading(false);
    }
  };

  const handleClearImports = () => {
    setImportedResults([]);
    setImportSourceLabel(null);
    setIncludeInconsistentImports(false);
    setSelectedRaceIds(prev => {
      const next = new Set<string>();
      for (const id of prev) {
        if (officialResults.some(r => r.run_id === id)) next.add(id);
      }
      return next;
    });
  };

  const activeBaseline = leaderboard.baseline;
  const distinctModelCount = useMemo(() => {
    const set = new Set<string>();
    for (const r of officialResults) {
      if (r.contest_id === activeContestId) set.add(r.modelFamily.key);
    }
    return set.size;
  }, [officialResults, activeContestId]);

  return (
    <div className="min-h-screen bg-surface-canvas text-foreground">
      {/* 2px Charcoal Top Archive Rule */}
      <div className="h-[2px] w-full bg-primary" aria-hidden="true" />

      {/* Sticky 48px Top Header */}
      <header className="sticky top-0 z-30 border-b border-border bg-surface/95 backdrop-blur-sm">
        <div className="mx-auto flex h-12 max-w-[1380px] items-center justify-between gap-3 px-4 sm:px-6 lg:px-8">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex items-center gap-2.5">
              <span className="flex size-7 shrink-0 items-center justify-center rounded-[3px] bg-primary text-primary-foreground">
                <Braces className="size-4" strokeWidth={2.2} />
              </span>
              <div className="leading-none">
                <span className="block text-sm font-semibold tracking-[-0.025em]">ContestReplay</span>
                <span className="mt-0.5 block font-mono text-[9px] uppercase tracking-[0.18em] text-muted-foreground">
                  PUBLIC ARCHIVE
                </span>
              </div>
            </div>

            <span className="hidden h-4 w-px bg-border-subtle md:block" aria-hidden="true" />

            <div className="hidden items-center gap-1.5 rounded-[2px] border border-border-subtle bg-surface-subtle px-2 py-1 text-[11px] text-ink-secondary md:flex">
              <ShieldCheck className="size-3.5 text-primary" />
              <span>纯静态 · 零后端 · 本机导入不上传</span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Button
              variant={importedResults.length > 0 ? 'secondary' : 'primary'}
              size="sm"
              onClick={() => setImportOpen(true)}
            >
              <Upload className="size-3.5" />
              <span>导入自跑 results.json</span>
              {importedResults.length > 0 && (
                <Badge tone="teal" className="ml-0.5">
                  {importedResults.length}
                </Badge>
              )}
            </Button>
            <ThemeToggle />
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="archive-grid mx-auto max-w-[1380px] px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
        {/* Archive Title + Contest Switcher */}
        <div className="mb-5 flex flex-col gap-4 border-b border-border pb-5 xl:flex-row xl:items-end xl:justify-between">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
                CONTEST LEADERBOARD · SCHEMA V3
              </span>
              {datasetMeta?.is_fixture && (
                <Badge tone="neutral">{datasetMeta.label}</Badge>
              )}
              {importSourceLabel && (
                <Badge tone="teal">已载入 {importSourceLabel}</Badge>
              )}
            </div>
            <h1 className="mt-1.5 text-2xl font-semibold tracking-[-0.035em] text-foreground sm:text-[28px]">
              公开算法竞赛评测榜单
            </h1>
            <p className="mt-1 max-w-xl text-xs leading-5 text-muted-foreground sm:text-[13px]">
              完整披露模型、推理强度、速度档位与 Harness 配置，按统一口径排名并支持本机导入自跑结果同轴竞速。
            </p>
          </div>

          {/* Contest Switcher */}
          {baselines.length > 0 && (
            <div className="flex shrink-0 flex-wrap items-center gap-1.5" role="group" aria-label="选择场次">
              {baselines.map(item => {
                const active = item.contest_id === activeContestId;
                return (
                  <button
                    key={item.contest_id}
                    type="button"
                    data-testid={`contest-switch-${item.contest_id}`}
                    aria-pressed={active}
                    onClick={() => handleSwitchContest(item.contest_id)}
                    className={cn(
                      'flex items-center gap-1.5 whitespace-nowrap rounded-[3px] border px-2.5 py-2 text-left transition-colors',
                      active
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border bg-surface text-foreground hover:border-muted-foreground/50 hover:bg-surface-subtle',
                    )}
                  >
                    <span className="text-xs font-medium">{item.contest_title}</span>
                    <span
                      className={cn(
                        'rounded-[2px] px-1.5 py-0.5 font-mono text-[9px] uppercase',
                        active
                          ? 'bg-primary-foreground/15 text-primary-foreground'
                          : 'bg-surface-subtle text-muted-foreground',
                      )}
                    >
                      {item.default_scoring_mode}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Single Horizontal Measurement Strip (Charcoal Archive: no flashy KPI slabs) */}
        {activeBaseline && (
          <Card className="mb-5 grid grid-cols-2 divide-y divide-border-subtle sm:grid-cols-4 sm:divide-x sm:divide-y-0">
            <div className="px-4 py-3">
              <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">当前赛制 / 题数</div>
              <div className="mt-1 flex items-baseline gap-2 font-mono text-sm font-semibold tabular-nums">
                <span>{leaderboard.effectiveScoringMode.toUpperCase()}</span>
                <span className="text-xs font-normal text-muted-foreground">
                  {activeBaseline.total_problems ? `${activeBaseline.total_problems} 题` : '—'}
                </span>
              </div>
            </div>

            <div className="px-4 py-3">
              <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">官方模型 / 配置</div>
              <div className="mt-1 flex items-baseline gap-2 font-mono text-sm font-semibold tabular-nums">
                <span>{distinctModelCount} 家族</span>
                <span className="text-xs font-normal text-muted-foreground">
                  {activeBaseline.official_run_count} 组配置
                </span>
              </div>
            </div>

            <div className="px-4 py-3">
              <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">协议摘要 / 数据版</div>
              <div className="mt-1 flex items-baseline gap-2 font-mono text-sm font-semibold tabular-nums">
                <span>{shortId(activeBaseline.protocol_sha256)}</span>
                <span className="text-xs font-normal text-muted-foreground">v{activeBaseline.data_version}</span>
              </div>
            </div>

            <div className="px-4 py-3">
              <div className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">已选竞速 / 自跑</div>
              <div className="mt-1 flex items-baseline gap-2 font-mono text-sm font-semibold tabular-nums">
                <span>{activeSelectedRaceEntries.length} / 6 条</span>
                <span className="text-xs font-normal text-muted-foreground">
                  {leaderboard.consistentImportCount > 0 ? `+${leaderboard.consistentImportCount} 一致自跑` : '未导入自跑'}
                </span>
              </div>
            </div>
          </Card>
        )}

        {/* Primary View Tabs + Selected Ghost Race Launch Bar */}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <SegmentedTabs
            id="web-main-tab"
            panelIdPrefix="web-panel"
            ariaLabel="主功能视图"
            value={activeTab}
            onValueChange={setActiveTab}
            items={[
              { value: 'standings', label: '排行榜', icon: Trophy },
              {
                value: 'race',
                label: '赛时竞速对比',
                icon: Users,
                count: activeSelectedRaceEntries.length > 0 ? activeSelectedRaceEntries.length : undefined,
              },
            ]}
          />

          {activeSelectedRaceEntries.length > 0 && activeTab === 'standings' && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[11px] text-muted-foreground">
                已选 {activeSelectedRaceEntries.length} 条轨迹
              </span>
              <Button variant="ghost" size="sm" onClick={() => setSelectedRaceIds(new Set())}>
                <X className="size-3.5" />
                清空
              </Button>
              <Button size="sm" onClick={() => setActiveTab('race')}>
                <Flag className="size-3.5" />
                进入赛时竞速对比
              </Button>
            </div>
          )}
        </div>

        {/* Loading / Error / Content */}
        {loading ? (
          <Card className="px-6 py-16 text-center font-mono text-xs text-muted-foreground">
            正在加载静态榜单档案…
          </Card>
        ) : loadError ? (
          <Card className="px-6 py-14 text-center">
            <p className="text-sm font-medium text-danger">无法读取静态榜单数据</p>
            <p className="mt-1 font-mono text-xs text-muted-foreground">{loadError}</p>
          </Card>
        ) : (
          <div
            role="tabpanel"
            id={`web-panel-${activeTab}`}
            aria-labelledby={`web-main-tab-tab-${activeTab}`}
          >
            {activeTab === 'standings' ? (
              <StandingsView
                output={leaderboard}
                datasetMeta={datasetMeta}
                viewMode={viewMode}
                onViewModeChange={setViewMode}
                speedTrack={speedTrack}
                onSpeedTrackChange={setSpeedTrack}
                scoringFilter={scoringFilter}
                onScoringFilterChange={setScoringFilter}
                vendor={vendor}
                onVendorChange={setVendor}
                harness={harness}
                onHarnessChange={setHarness}
                search={search}
                onSearchChange={setSearch}
                includeInconsistentImports={includeInconsistentImports}
                onIncludeInconsistentChange={setIncludeInconsistentImports}
                selectedRaceIds={selectedRaceIds}
                onToggleRaceRun={handleToggleRaceRun}
                onOpenImport={() => setImportOpen(true)}
                onClearImports={handleClearImports}
                onSwitchContest={handleSwitchContest}
              />
            ) : (
              <GhostRaceView
                timeline={ghostTimeline}
                hasConsistentImport={leaderboard.consistentImportCount > 0}
                onQuickSelectTop={handleQuickSelectTop}
                onBackToStandings={() => setActiveTab('standings')}
                onClearSelection={() => setSelectedRaceIds(new Set())}
              />
            )}
          </div>
        )}

        {/* Quiet Archival Footer */}
        <footer className="mt-10 flex flex-col gap-2 border-t border-border-subtle pt-5 text-[11px] text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
          <div>
            ContestReplay Public Leaderboard · 纯静态构建（零 Runner 依赖 · 零服务端密钥 · 兼容 <code className="font-mono">results.json</code> v1–v3）
          </div>
          <div className="font-mono text-[10px]">
            官方结果与本机自跑结果共用同一公开格式与前端
          </div>
        </footer>
      </main>

      {/* Browser-local Import Dialog */}
      <ImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        auditedImports={auditedImports}
        onImportResults={handleImportResults}
        onClearImports={handleClearImports}
        onLoadSampleImport={handleLoadSampleImport}
        sampleLoading={sampleLoading}
        importError={importError}
        importErrorDetails={importErrorDetails}
        onClearError={() => {
          setImportError(null);
          setImportErrorDetails(undefined);
        }}
      />
    </div>
  );
}
