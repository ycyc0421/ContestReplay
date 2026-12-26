import { useEffect, useMemo, useState } from 'react';
import { Flag, Moon, Search, Sun, Trophy, Upload } from 'lucide-react';
import {
  datasetMetaSchema,
  parseResultsBundle,
  type DatasetMeta,
  type NormalizedResult,
} from '@web/lib/results-schema';
import { extractContestBaselines } from '@web/lib/scoring';
import {
  buildLeaderboard,
  inspectImportedResults,
  type LeaderboardViewMode,
  type ScoringFilter,
  type SpeedTrackFilter,
} from '@web/lib/leaderboard';
import { buildGhostRaceTimeline } from '@web/lib/ghost-race';
import { cn, shortId } from '@web/lib/utils';
import { Button, Card, SegmentedTabs } from '@web/components/ui';
import { StandingsView } from '@web/components/standings-table';
import { GhostRaceView } from '@web/components/ghost-race-view';
import { ImportDialog } from '@web/components/import-dialog';

type ActiveTab = 'standings' | 'race';

export interface AppProps {
  initialOfficialResults?: NormalizedResult[];
  initialDatasetMeta?: DatasetMeta;
  initialSampleResults?: NormalizedResult[];
}

function shortContestLabel(title: string): string {
  return title
    .replace(/\s+Archive$/i, '')
    .replace(/\s+Selection$/i, '')
    .replace(/^Codeforces Round\s+/i, 'CF #')
    .replace(/^Codeforces\s+(\d+)\s+\(Div\.\s*2\)/i, 'CF #$1 Div.2');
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
      if (meta) meta.setAttribute('content', next ? '#0f1012' : '#f5f5f2');
      return next;
    });
  };

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={dark ? '切换浅色主题' : '切换深色主题'}
      title={dark ? '切换浅色主题' : '切换深色主题'}
      className="inline-grid size-[28px] shrink-0 place-items-center rounded-[3px] border border-border bg-surface text-ink-secondary transition-colors hover:border-muted-foreground/60 hover:text-foreground"
    >
      {dark ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
    </button>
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
  const [importOpen, setImportOpen] = useState(false);
  const [sampleLoading, setSampleLoading] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importErrorDetails, setImportErrorDetails] = useState<string[] | undefined>(undefined);

  const [activeTab, setActiveTab] = useState<ActiveTab>('standings');
  const [contestId, setContestId] = useState<string>(() => initialOfficialResults?.[0]?.contest_id ?? '');
  const [viewMode, setViewMode] = useState<LeaderboardViewMode>('grouped');
  const [speedTrack, setSpeedTrack] = useState<SpeedTrackFilter>('all');
  const [scoringFilter, setScoringFilter] = useState<ScoringFilter>('auto');
  const [search, setSearch] = useState('');
  const [includeInconsistentImports, setIncludeInconsistentImports] = useState(false);
  const [selectedRaceIds, setSelectedRaceIds] = useState<Set<string>>(new Set());
  const [auditOpen, setAuditOpen] = useState(false);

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
          // Optional metadata sidecar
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

  const inspectedImports = useMemo(
    () => inspectImportedResults(importedResults, officialResults, baselines),
    [importedResults, officialResults, baselines],
  );
  const auditedImports = inspectedImports.items;
  const duplicateConflicts = inspectedImports.conflicts;

  const knownProblemIds = datasetMeta?.contests?.[activeContestId]?.problem_ids;

  const leaderboard = useMemo(
    () =>
      buildLeaderboard(officialResults, importedResults, baselines, {
        contestId: activeContestId,
        viewMode,
        speedTrack,
        scoringMode: scoringFilter,
        vendor: 'all',
        harness: 'all',
        search,
        includeInconsistentImports,
        knownProblemIds,
      }),
    [
      officialResults,
      importedResults,
      baselines,
      activeContestId,
      viewMode,
      speedTrack,
      scoringFilter,
      search,
      includeInconsistentImports,
      knownProblemIds,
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
    return buildGhostRaceTimeline(activeSelectedRaceEntries, leaderboard.effectiveScoringMode, knownProblemIds);
  }, [activeSelectedRaceEntries, leaderboard.effectiveScoringMode, knownProblemIds]);

  const handleSwitchContest = (nextId: string) => {
    setContestId(nextId);
    setScoringFilter('auto');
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

  const handleImportResults = (results: NormalizedResult[], _sourceLabel: string) => {
    setImportedResults(results);
    setImportError(null);
    setImportErrorDetails(undefined);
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

  return (
    <div className="min-h-screen bg-surface-canvas text-foreground">
      {/* Compressed 44–46px Arena Topbar */}
      <header className="sticky top-0 z-30 border-b border-border bg-surface">
        <div className="mx-auto flex min-h-[44px] max-w-[1440px] flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 px-4 py-1.5 sm:px-5">
          {/* Left: Brand Mark + Title + Inline Contest Switcher */}
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div className="flex shrink-0 items-center gap-2">
              <span
                className="inline-grid size-[24px] shrink-0 place-items-center rounded-[3px] bg-primary font-mono text-[11px] font-bold text-primary-foreground"
                aria-hidden="true"
              >
                {'{ }'}
              </span>
              <span className="text-[14px] font-bold tracking-[-0.015em] text-foreground whitespace-nowrap">
                ContestReplay 公开榜单
              </span>
            </div>

            {baselines.length > 0 && (
              <>
                <span className="hidden text-border sm:inline" aria-hidden="true">/</span>
                <nav className="flex flex-wrap items-center gap-1" aria-label="场次切换">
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
                          'inline-flex h-[28px] items-center gap-1.5 whitespace-nowrap rounded-[3px] border px-2 text-[12px] transition-colors',
                          active
                            ? 'border-primary bg-primary font-semibold text-primary-foreground'
                            : 'border-transparent bg-transparent font-medium text-ink-secondary hover:bg-surface-subtle hover:text-foreground',
                        )}
                      >
                        <span>{shortContestLabel(item.contest_title)}</span>
                        <span
                          className={cn(
                            'rounded-[2px] px-1 py-[1px] font-mono text-[9.5px] uppercase leading-tight',
                            active
                              ? 'bg-primary-foreground/15 text-primary-foreground'
                              : 'bg-surface-head text-ink-secondary',
                          )}
                        >
                          {item.default_scoring_mode}
                        </span>
                      </button>
                    );
                  })}
                </nav>
              </>
            )}
          </div>

          {/* Right: Trust Note + Ghost Race Toggle + Import Button + Theme Toggle */}
          <div className="flex shrink-0 items-center gap-1.5">
            <span className="hidden px-1 text-[12px] text-ink-secondary 2xl:inline xl:inline whitespace-nowrap">
              纯静态 · 本机导入不上传
            </span>

            <button
              type="button"
              data-testid="toggle-ghost-race"
              aria-pressed={activeTab === 'race'}
              onClick={() => setActiveTab(curr => (curr === 'race' ? 'standings' : 'race'))}
              className={cn(
                'inline-flex h-[28px] items-center gap-1.5 whitespace-nowrap rounded-[3px] border px-2.5 text-[12px] font-medium transition-colors',
                activeTab === 'race'
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-surface text-foreground hover:border-muted-foreground/60 hover:bg-surface-subtle',
              )}
            >
              {activeTab === 'race' ? <Trophy className="size-3.5" /> : <Flag className="size-3.5" />}
              <span>
                {activeTab === 'race'
                  ? '返回排行榜'
                  : `赛时竞速${activeSelectedRaceEntries.length > 0 ? ` (${activeSelectedRaceEntries.length})` : ''}`}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setImportOpen(true)}
              className="inline-flex h-[28px] items-center gap-1.5 whitespace-nowrap rounded-[3px] border border-primary bg-primary px-2.5 text-[12px] font-medium text-primary-foreground transition-opacity hover:opacity-90"
            >
              <Upload className="size-3.5" />
              <span>导入自跑 results.json</span>
              {auditedImports.length > 0 && (
                <span className="rounded-[2px] bg-primary-foreground/20 px-1 font-mono text-[10px] font-semibold tabular-nums">
                  {auditedImports.length}
                </span>
              )}
            </button>

            <ThemeToggle />
          </div>
        </div>
      </header>

      {/* Compact Single-Strip Control Bar (Standings Mode) */}
      {activeTab === 'standings' && !loading && !loadError && (
        <section
          aria-label="榜单筛选与口径控制栏"
          className="border-b border-border bg-surface-subtle"
        >
          <div className="mx-auto flex min-h-[44px] max-w-[1440px] flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-1.5 sm:px-5">
            {/* Left: School/Team Rank + Speed Track + Scoring Mode */}
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedTabs
                id="leaderboard-view-mode"
                ariaLabel="榜单排名视角"
                size="sm"
                value={viewMode}
                onValueChange={setViewMode}
                items={[
                  { value: 'grouped', label: '按模型合并（校排）' },
                  { value: 'flat', label: '全部配置（队排）' },
                ]}
              />

              <SegmentedTabs
                id="leaderboard-speed-track"
                ariaLabel="速度赛道筛选"
                size="sm"
                value={speedTrack}
                onValueChange={setSpeedTrack}
                items={[
                  { value: 'all', label: '全部赛道' },
                  { value: 'standard', label: '仅 Standard' },
                  { value: 'accelerated', label: 'Fast / Ultrafast' },
                ]}
              />

              <SegmentedTabs
                id="leaderboard-scoring-mode"
                ariaLabel="计分模式切换"
                size="sm"
                value={scoringFilter}
                onValueChange={setScoringFilter}
                items={[
                  { value: 'auto', label: '赛制默认' },
                  { value: 'icpc', label: 'ICPC' },
                  { value: 'ioi', label: 'IOI' },
                  { value: 'cf', label: 'CF' },
                ]}
              />
            </div>

            {/* Right: Compact Metadata Summary + Search Box */}
            <div className="flex items-center gap-2">
              {activeBaseline && (
                <button
                  type="button"
                  onClick={() => setAuditOpen(v => !v)}
                  title="点击展开协议摘要与一致性校验基线"
                  className="hidden items-center gap-2 font-mono text-[11.5px] tabular-nums text-ink-secondary hover:text-foreground xl:inline-flex"
                >
                  <span>
                    协议 {shortId(activeBaseline.protocol_sha256)} · v{activeBaseline.data_version}
                  </span>
                  <span className="h-3.5 w-px bg-border" aria-hidden="true" />
                  <span>
                    {leaderboard.summaryStats.distinct_models} 模型 · {leaderboard.summaryStats.total_configs} 配置
                  </span>
                </button>
              )}

              <div className="relative w-40 xl:w-48">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="search"
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  aria-label="搜索模型、厂商或档位"
                  placeholder="搜索模型 / 厂商 / 档位…"
                  className="h-[28px] w-full rounded-[3px] border border-border bg-surface pl-7 pr-2 text-[12px] text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
                />
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Main Arena Content (75%+ viewport dedicated directly to the XCPC Board) */}
      <main className="mx-auto max-w-[1440px] px-4 py-3 sm:px-5">
        {loading ? (
          <Card className="px-6 py-16 text-center font-mono text-xs text-muted-foreground">
            正在加载静态榜单数据…
          </Card>
        ) : loadError ? (
          <Card className="px-6 py-14 text-center">
            <p className="text-sm font-medium text-danger">无法读取静态榜单数据</p>
            <p className="mt-1 font-mono text-xs text-muted-foreground">{loadError}</p>
          </Card>
        ) : activeTab === 'standings' ? (
          <StandingsView
            output={leaderboard}
            datasetMeta={datasetMeta}
            viewMode={viewMode}
            includeInconsistentImports={includeInconsistentImports}
            onIncludeInconsistentChange={setIncludeInconsistentImports}
            selectedRaceIds={selectedRaceIds}
            onToggleRaceRun={handleToggleRaceRun}
            onOpenImport={() => setImportOpen(true)}
            onClearImports={handleClearImports}
            onSwitchContest={handleSwitchContest}
            auditOpen={auditOpen}
            onAuditOpenChange={setAuditOpen}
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

        {/* Quiet Single-Line Archival Footer */}
        <footer className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-3 pb-4 text-[11.5px] text-muted-foreground">
          <span>
            ContestReplay 公开静态榜单 · 零 Runner 依赖 · 兼容 <code className="font-mono">results.json</code> v1–v4
          </span>
          <span className="font-mono text-[11px]">
            官方结果与本机自跑结果共用同一公开格式与前端
          </span>
        </footer>
      </main>

      {/* Browser-local Import Dialog */}
      <ImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        auditedImports={auditedImports}
        duplicateConflicts={duplicateConflicts}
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
