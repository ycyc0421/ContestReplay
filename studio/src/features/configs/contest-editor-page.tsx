import { useCallback, useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { AlertTriangle, ArrowLeft, Copy } from 'lucide-react';
import { studioApi } from '@/lib/api';
import { invalidateConfigGraph, queryKeys } from '@/state/query-keys';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { ConfirmDialog } from '@/components/ui/dialog';
import { EmptyState } from '@/components/empty-state';
import { ContestForm, type ContestSummary } from './contest-form';

export type ContestEditorSearch = {
  path?: string;
  id?: string;
  cloneFrom?: string;
  returnTab?: 'agents' | 'contests';
  returnQ?: string;
  returnView?: 'grouped' | 'flat';
  returnSpeed?: 'standard' | 'fast' | 'ultrafast';
  returnHarness?: string;
  returnPlatform?: string;
  returnScoring?: 'icpc' | 'ioi' | 'cf' | 'last_ac';
  returnStatus?: 'ready' | 'attention' | 'invalid';
};

export function ContestEditorPage({ mode }: { mode: 'new' | 'edit' }) {
  const search = useSearch({ strict: false }) as ContestEditorSearch;
  const navigate = useNavigate();
  const client = useQueryClient();
  const [headerActionsEl, setHeaderActionsEl] = useState<HTMLDivElement | null>(null);
  const [summary, setSummary] = useState<ContestSummary>();
  const [isDirty, setIsDirty] = useState(false);
  const [confirmLeaveOpen, setConfirmLeaveOpen] = useState(false);

  const searchId = search.id != null ? String(search.id) : undefined;
  const returnTab: 'agents' | 'contests' = search.returnTab === 'agents' ? 'agents' : 'contests';
  const returnQ = search.returnQ != null ? String(search.returnQ) : undefined;
  const returnView = search.returnView === 'grouped' || search.returnView === 'flat' ? search.returnView : undefined;
  const returnSpeed =
    search.returnSpeed === 'standard' || search.returnSpeed === 'fast' || search.returnSpeed === 'ultrafast'
      ? search.returnSpeed
      : undefined;
  const returnHarness = search.returnHarness != null && String(search.returnHarness) ? String(search.returnHarness) : undefined;
  const returnPlatform = search.returnPlatform != null && String(search.returnPlatform) ? String(search.returnPlatform) : undefined;
  const returnScoring =
    search.returnScoring === 'icpc' || search.returnScoring === 'ioi' || search.returnScoring === 'cf' || search.returnScoring === 'last_ac'
      ? search.returnScoring
      : undefined;
  const returnStatus =
    search.returnStatus === 'ready' || search.returnStatus === 'attention' || search.returnStatus === 'invalid'
      ? search.returnStatus
      : undefined;

  useEffect(() => {
    if (!isDirty) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  const catalogQuery = useQuery({
    queryKey: queryKeys.catalogContests,
    queryFn: studioApi.catalogContests,
    enabled: mode === 'edit' && !search.path && Boolean(searchId),
  });

  const resolvedEditPath = mode === 'edit'
    ? search.path || catalogQuery.data?.contests.find(item => item.id === searchId)?.path
    : undefined;

  const editItemQuery = useQuery({
    queryKey: queryKeys.contestItem(resolvedEditPath ?? ''),
    queryFn: () => studioApi.contestItem(resolvedEditPath!),
    enabled: mode === 'edit' && Boolean(resolvedEditPath),
    refetchOnMount: 'always',
  });

  const cloneItemQuery = useQuery({
    queryKey: queryKeys.contestItem(search.cloneFrom ?? ''),
    queryFn: () => studioApi.contestItem(search.cloneFrom!),
    enabled: mode === 'new' && Boolean(search.cloneFrom),
    refetchOnMount: 'always',
  });

  const navigateToLibrary = useCallback((reason: 'back' | 'saved' = 'back') => {
    setConfirmLeaveOpen(false);
    setIsDirty(false);
    if (reason === 'saved' && returnTab === 'agents') {
      void navigate({
        to: '/configs',
        search: {
          tab: 'contests',
          ...(returnView ? { view: returnView } : {}),
        },
      });
      return;
    }
    if (returnTab === 'agents') {
      const agentStatus = returnStatus === 'ready' || returnStatus === 'attention' ? returnStatus : undefined;
      void navigate({
        to: '/configs',
        search: {
          tab: 'agents',
          ...(returnQ ? { q: returnQ } : {}),
          ...(returnView ? { view: returnView } : {}),
          ...(returnSpeed ? { speed: returnSpeed } : {}),
          ...(returnHarness ? { harness: returnHarness } : {}),
          ...(agentStatus ? { status: agentStatus } : {}),
        },
      });
      return;
    }
    const contestStatus = returnStatus === 'ready' || returnStatus === 'invalid' ? returnStatus : undefined;
    void navigate({
      to: '/configs',
      search: {
        tab: 'contests',
        ...(returnQ ? { q: returnQ } : {}),
        ...(returnView ? { view: returnView } : {}),
        ...(returnPlatform ? { platform: returnPlatform } : {}),
        ...(returnScoring ? { scoring: returnScoring } : {}),
        ...(contestStatus ? { status: contestStatus } : {}),
      },
    });
  }, [navigate, returnTab, returnQ, returnView, returnSpeed, returnHarness, returnPlatform, returnScoring, returnStatus]);

  const requestBackToLibrary = useCallback(() => {
    if (isDirty) {
      setConfirmLeaveOpen(true);
      return;
    }
    navigateToLibrary('back');
  }, [isDirty, navigateToLibrary]);

  const handleSaved = useCallback(
    async (intent: 'save' | 'batch' = 'save') => {
      setIsDirty(false);
      await invalidateConfigGraph(client);
      if (intent === 'save') {
        navigateToLibrary('saved');
      }
    },
    [client, navigateToLibrary],
  );

  const isLoading =
    (mode === 'edit' && ((!search.path && Boolean(searchId) && catalogQuery.isPending) || (Boolean(resolvedEditPath) && editItemQuery.isPending))) ||
    (mode === 'new' && Boolean(search.cloneFrom) && cloneItemQuery.isPending);

  const missingEditTarget =
    mode === 'edit' &&
    !search.path &&
    (!searchId || (!catalogQuery.isPending && !resolvedEditPath));

  const loadError =
    mode === 'edit'
      ? (editItemQuery.error as Error | null) ?? (catalogQuery.error as Error | null)
      : (cloneItemQuery.error as Error | null);

  const headerEyebrow = mode === 'edit'
    ? '04 · 配置库 / 编辑 CONTEST'
    : search.cloneFrom
      ? '04 · 配置库 / 克隆 CONTEST'
      : '04 · 配置库 / 新建 CONTEST';

  const fallbackTitle = mode === 'edit'
    ? ((editItemQuery.data?.document as { title?: string } | undefined)?.title ??
      editItemQuery.data?.contest_id ??
      resolvedEditPath ??
      search.id ??
      '编辑 Contest')
    : search.cloneFrom
      ? '克隆 Contest'
      : '新建 Contest';

  const displayTitle = summary?.title || fallbackTitle;
  const displayId = summary?.id || editItemQuery.data?.contest_id || '';

  return (
    <div className="space-y-6">
      {/* Sticky full-width editor header bar */}
      <header className="sticky top-15 z-10 -mx-4 -mt-7 border-b bg-background/95 px-4 py-3.5 backdrop-blur-sm sm:-mx-7 sm:-mt-9 sm:px-7 lg:-mx-9 lg:px-9">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <Button type="button" variant="ghost" size="sm" onClick={requestBackToLibrary} className="shrink-0">
              <ArrowLeft className="size-4" />返回配置库
            </Button>
            <span className="hidden h-6 w-px bg-border sm:block" aria-hidden="true" />
            <div className="min-w-0">
              <div className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                {headerEyebrow}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-2">
                <h1 className="truncate text-lg font-semibold tracking-[-0.025em] text-foreground sm:text-xl">
                  {displayTitle}
                </h1>
                {displayId && (
                  <Badge className="font-mono text-[10px]">{displayId}</Badge>
                )}
                {summary?.judgeLabel && (
                  <Badge>{summary.judgeLabel}</Badge>
                )}
                {summary && summary.scoringMode !== 'auto' && (
                  <Badge className="font-mono uppercase">{summary.scoringMode}</Badge>
                )}
                {mode === 'new' && search.cloneFrom && (
                  <Badge className="inline-flex items-center gap-1">
                    <Copy className="size-3" />克隆副本
                  </Badge>
                )}
                {isDirty && (
                  <Badge className="border-warning/35 bg-warning/10 text-warning">未保存</Badge>
                )}
              </div>
            </div>
          </div>

          <div ref={setHeaderActionsEl} className="flex shrink-0 flex-wrap items-center gap-2" />
        </div>
      </header>

      {isLoading ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="space-y-6 lg:col-span-6">
            <div className="skeleton h-72 rounded-card border bg-muted/30" />
            <div className="skeleton h-80 rounded-card border bg-muted/30" />
          </div>
          <div className="space-y-6 lg:col-span-6">
            <div className="skeleton h-64 rounded-card border bg-muted/30" />
            <div className="skeleton h-80 rounded-card border bg-muted/30" />
          </div>
        </div>
      ) : missingEditTarget ? (
        <EmptyState
          icon={AlertTriangle}
          title="未找到目标 Contest"
          description={search.id ? `工作区中不存在 ID 为「${search.id}」的 Contest 配置。` : '缺少 Contest 路径或 ID 参数，无法加载编辑器。'}
          action={<Button variant="secondary" onClick={() => navigateToLibrary('back')}>返回配置库</Button>}
        />
      ) : loadError ? (
        <EmptyState
          icon={AlertTriangle}
          title="无法读取 Contest 配置"
          description={loadError.message}
          action={
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => navigateToLibrary('back')}>返回配置库</Button>
              <Button
                variant="secondary"
                onClick={() => {
                  if (mode === 'edit') void editItemQuery.refetch();
                  else void cloneItemQuery.refetch();
                }}
              >
                重试
              </Button>
            </div>
          }
        />
      ) : mode === 'edit' ? (
        editItemQuery.data ? (
          <ContestForm
            key={`edit-${editItemQuery.data.path}`}
            initial={editItemQuery.data}
            headerActionsContainer={headerActionsEl}
            onCancel={requestBackToLibrary}
            onSaved={handleSaved}
            onSummaryChange={setSummary}
            onDirtyChange={setIsDirty}
          />
        ) : null
      ) : (
        <ContestForm
          key={search.cloneFrom ? `clone-${search.cloneFrom}` : 'new-contest'}
          cloneSource={search.cloneFrom ? cloneItemQuery.data : undefined}
          headerActionsContainer={headerActionsEl}
          onCancel={requestBackToLibrary}
          onSaved={handleSaved}
          onSummaryChange={setSummary}
          onDirtyChange={setIsDirty}
        />
      )}

      <ConfirmDialog
        open={confirmLeaveOpen}
        onOpenChange={setConfirmLeaveOpen}
        title="放弃未保存的修改？"
        description="当前 Contest 配置包含尚未保存的更改。返回配置库将丢弃这些未保存修改。"
        confirmLabel="放弃并返回"
        onConfirm={() => navigateToLibrary('back')}
      />
    </div>
  );
}

export function ContestNewPage() {
  return <ContestEditorPage mode="new" />;
}

export function ContestEditPage() {
  return <ContestEditorPage mode="edit" />;
}
