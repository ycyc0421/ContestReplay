import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { AlertTriangle, Bot, FilePlus2 } from 'lucide-react';
import type { AgentMigratePreviewResponse } from '@studio-api';
import { studioApi } from '@/lib/api';
import { invalidateConfigGraph } from '@/state/query-keys';
import {
  configEditorReducer,
  initialConfigEditorState,
  type ConfigKind,
} from '@/state/config-editor.machine';
import { PageHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/empty-state';
import { SlideDrawer } from '@/design-system/motion';
import type {
  AgentReadinessFilter,
  AgentSpeedFilter,
  CatalogViewMode,
  ContestReadinessFilter,
  ContestScoringFilter,
} from './catalog-grouping';
import { AgentForm } from './agent-form';
import { ConfigLibrary } from './config-library';

type ConfigsSearch = {
  tab?: 'agents' | 'contests';
  q?: string;
  view?: CatalogViewMode;
  speed?: 'standard' | 'fast' | 'ultrafast';
  harness?: string;
  platform?: string;
  scoring?: 'icpc' | 'ioi' | 'cf' | 'last_ac';
  status?: 'ready' | 'attention' | 'invalid';
  drawer?: 'new-agent' | 'new-contest' | 'edit-agent' | 'edit-contest';
  path?: string;
  action?: 'new';
  edit?: string;
};

export function ConfigsPage() {
  const search = useSearch({ strict: false }) as ConfigsSearch;
  const navigate = useNavigate();
  const client = useQueryClient();
  const [editor, dispatch] = useReducer(configEditorReducer, initialConfigEditorState);
  const [drawerFooterEl, setDrawerFooterEl] = useState<HTMLDivElement | null>(null);
  const [migrationDraft, setMigrationDraft] = useState<AgentMigratePreviewResponse | undefined>(undefined);
  const [openMigrationPreviewOnEdit, setOpenMigrationPreviewOnEdit] = useState(false);
  const requestSeq = useRef(0);
  const drawerGenRef = useRef(0);
  const lastUrlKey = useRef('');

  const activeTab: 'agents' | 'contests' = search.tab === 'contests' ? 'contests' : 'agents';
  const searchQuery = search.q != null ? String(search.q) : '';
  const viewMode: CatalogViewMode | undefined = search.view === 'grouped' || search.view === 'flat' ? search.view : undefined;
  const speedFilter: AgentSpeedFilter =
    search.speed === 'standard' || search.speed === 'fast' || search.speed === 'ultrafast' ? search.speed : 'all';
  const harnessFilter = search.harness != null && String(search.harness) ? String(search.harness) : 'all';
  const platformFilter = search.platform != null && String(search.platform) ? String(search.platform) : 'all';
  const scoringFilter: ContestScoringFilter =
    search.scoring === 'icpc' || search.scoring === 'ioi' || search.scoring === 'cf' || search.scoring === 'last_ac'
      ? search.scoring
      : 'all';
  const agentStatusFilter: AgentReadinessFilter =
    search.status === 'ready' || search.status === 'attention' ? search.status : 'all';
  const contestStatusFilter: ContestReadinessFilter =
    search.status === 'ready' || search.status === 'invalid' ? search.status : 'all';

  const patchSearch = useCallback((patch: Partial<ConfigsSearch>, opts?: { clearDrawer?: boolean; replace?: boolean }) => {
    void navigate({
      search: (prev: Record<string, unknown>) => {
        const next: Record<string, unknown> = { ...prev, ...patch };
        if (opts?.clearDrawer) {
          delete next.drawer;
          delete next.path;
          delete next.action;
          delete next.edit;
        }
        if (!next.q) delete next.q;
        if (!next.view) delete next.view;
        if (!next.speed) delete next.speed;
        if (!next.harness) delete next.harness;
        if (!next.platform) delete next.platform;
        if (!next.scoring) delete next.scoring;
        if (!next.status) delete next.status;
        return next;
      },
      replace: opts?.replace ?? false,
    } as never);
  }, [navigate]);

  const contestReturnSearch = useCallback((targetTab: 'agents' | 'contests') => {
    if (targetTab === 'agents') {
      return {
        returnTab: 'agents' as const,
        ...(searchQuery ? { returnQ: searchQuery } : {}),
        ...(viewMode ? { returnView: viewMode } : {}),
        ...(speedFilter !== 'all' ? { returnSpeed: speedFilter } : {}),
        ...(harnessFilter !== 'all' ? { returnHarness: harnessFilter } : {}),
        ...(agentStatusFilter !== 'all' ? { returnStatus: agentStatusFilter } : {}),
      };
    }
    return {
      returnTab: 'contests' as const,
      ...(searchQuery ? { returnQ: searchQuery } : {}),
      ...(viewMode ? { returnView: viewMode } : {}),
      ...(platformFilter !== 'all' ? { returnPlatform: platformFilter } : {}),
      ...(scoringFilter !== 'all' ? { returnScoring: scoringFilter } : {}),
      ...(contestStatusFilter !== 'all' ? { returnStatus: contestStatusFilter } : {}),
    };
  }, [searchQuery, viewMode, speedFilter, harnessFilter, agentStatusFilter, platformFilter, scoringFilter, contestStatusFilter]);

  const openNewContestPage = useCallback((replace = false, returnTab: 'agents' | 'contests' = 'contests') => {
    void navigate({
      to: '/configs/contests/new',
      search: contestReturnSearch(returnTab),
      replace,
    });
  }, [navigate, contestReturnSearch]);

  const openEditContestPage = useCallback((targetPath: string, replace = false) => {
    void navigate({
      to: '/configs/contests/edit',
      search: {
        path: targetPath,
        ...contestReturnSearch('contests'),
      },
      replace,
    });
  }, [navigate, contestReturnSearch]);

  const loadForEdit = useCallback((kind: ConfigKind, path: string) => {
    const requestId = ++requestSeq.current;
    dispatch({ type: 'OPEN_EDIT_START', kind, path, requestId });
    const fetchPromise = kind === 'agent'
      ? studioApi.agentItem(path).then(item => dispatch({ type: 'LOAD_AGENT_OK', requestId, item }))
      : studioApi.contestItem(path).then(item => dispatch({ type: 'LOAD_CONTEST_OK', requestId, item }));
    fetchPromise.catch((error: Error) => {
      dispatch({ type: 'LOAD_ERROR', requestId, message: error.message });
    });
  }, []);

  useEffect(() => {
    // Backward-compatible redirects for deep links pointing to the legacy Contest drawer or action/edit query params.
    if (search.drawer === 'new-contest' || (search.tab === 'contests' && search.action === 'new')) {
      openNewContestPage(true);
      return;
    }
    if (search.drawer === 'edit-contest' && search.path) {
      openEditContestPage(search.path, true);
      return;
    }
    if (search.tab === 'contests' && search.edit) {
      openEditContestPage(search.edit, true);
      return;
    }

    const key = `${search.drawer ?? ''}:${search.path ?? ''}`;
    if (key === lastUrlKey.current) return;
    lastUrlKey.current = key;
    drawerGenRef.current += 1;
    if (!search.drawer) {
      setMigrationDraft(undefined);
      setOpenMigrationPreviewOnEdit(false);
      dispatch({ type: 'CLOSE' });
    } else if (search.drawer === 'new-agent') {
      dispatch({ type: 'OPEN_NEW', kind: 'agent' });
    } else if (search.drawer === 'edit-agent' && search.path) {
      setMigrationDraft(undefined);
      loadForEdit('agent', search.path);
    } else {
      lastUrlKey.current = ':';
      setMigrationDraft(undefined);
      setOpenMigrationPreviewOnEdit(false);
      dispatch({ type: 'CLOSE' });
      patchSearch({}, { clearDrawer: true, replace: true });
    }
  }, [search.drawer, search.path, search.tab, search.action, search.edit, loadForEdit, patchSearch, openNewContestPage, openEditContestPage]);

  const openNewAgent = () => {
    drawerGenRef.current += 1;
    lastUrlKey.current = 'new-agent:';
    setMigrationDraft(undefined);
    setOpenMigrationPreviewOnEdit(false);
    dispatch({ type: 'OPEN_NEW', kind: 'agent' });
    patchSearch({ drawer: 'new-agent', path: undefined }, { replace: false });
  };

  const openEditAgent = (path: string, withMigrationPreview = false) => {
    drawerGenRef.current += 1;
    lastUrlKey.current = `edit-agent:${path}`;
    setMigrationDraft(undefined);
    setOpenMigrationPreviewOnEdit(withMigrationPreview);
    loadForEdit('agent', path);
    patchSearch({ drawer: 'edit-agent', path }, { replace: false });
  };

  const adoptMigrationDraft = (preview: AgentMigratePreviewResponse) => {
    drawerGenRef.current += 1;
    lastUrlKey.current = 'new-agent:';
    setOpenMigrationPreviewOnEdit(false);
    setMigrationDraft(preview);
    dispatch({ type: 'OPEN_NEW', kind: 'agent' });
    patchSearch({ drawer: 'new-agent', path: undefined }, { replace: false });
  };

  const closeDrawer = () => {
    drawerGenRef.current += 1;
    lastUrlKey.current = ':';
    setMigrationDraft(undefined);
    setOpenMigrationPreviewOnEdit(false);
    dispatch({ type: 'CLOSE' });
    patchSearch({}, { clearDrawer: true, replace: false });
  };

  const handleSaved = async (kind: ConfigKind, ownerGen: number, intent: 'save' | 'batch' = 'save') => {
    await invalidateConfigGraph(client);
    if (intent !== 'save') return;
    if (drawerGenRef.current !== ownerGen) return;
    drawerGenRef.current += 1;
    lastUrlKey.current = ':';
    dispatch({ type: 'CLOSE' });
    patchSearch({ tab: kind === 'agent' ? 'agents' : 'contests' }, { clearDrawer: true, replace: true });
  };

  const handleDeleted = (kind: ConfigKind, path: string) => {
    const matchingOpen =
      (editor.phase === 'loading' && editor.kind === kind && editor.path === path) ||
      (editor.phase === 'load_error' && editor.kind === kind && editor.path === path) ||
      (kind === 'agent' && editor.phase === 'editing_agent' && editor.item.path === path);
    dispatch({ type: 'ITEM_DELETED', kind, path });
    if (matchingOpen) {
      drawerGenRef.current += 1;
      lastUrlKey.current = ':';
      patchSearch({}, { clearDrawer: true, replace: true });
    }
    void invalidateConfigGraph(client);
  };

  const drawerOpen = editor.phase !== 'closed';
  const drawerMeta = (() => {
    switch (editor.phase) {
      case 'creating':
        return migrationDraft
          ? { eyebrow: '从旧版迁移新建', title: '新建新版 Agent', description: '已预填规范化 v1 草稿，请确认 Provider 与参数后保存。' }
          : { eyebrow: '新建 Agent', title: '新建 Agent', description: '选择模型、Provider 与执行参数。' };
      case 'loading':
        return { eyebrow: '正在读取配置', title: editor.path, description: '正在从本机工作区加载配置…' };
      case 'editing_agent':
        return {
          eyebrow: '编辑 Agent',
          title: editor.item.name ?? editor.item.id ?? editor.item.path,
          description: `${editor.item.id ?? ''} · ${editor.item.format.toUpperCase()} 清单`,
        };
      case 'load_error':
        return { eyebrow: '无法加载配置', title: editor.path, description: '读取目标清单失败。' };
      default:
        return { eyebrow: '', title: '', description: '' };
    }
  })();

  return <>
    <PageHeader
      eyebrow="04 · 配置库"
      title="配置库"
      description="集中管理 Agent 与 Contest 配置：Agent 在右侧抽屉快速编辑，Contest 在全宽工作台精细配置。"
      actions={
        <div className="flex gap-2">
          <Button variant="secondary" onClick={openNewAgent}><Bot className="size-4" />新建 Agent</Button>
          <Button onClick={() => openNewContestPage(false, activeTab)}><FilePlus2 className="size-4" />新建 Contest</Button>
        </div>
      }
    />

    <ConfigLibrary
      activeTab={activeTab}
      onTabChange={tab => patchSearch({ tab, status: undefined }, { replace: false })}
      search={searchQuery}
      onSearchChange={q => patchSearch({ q }, { replace: true })}
      viewMode={viewMode}
      onViewModeChange={view => patchSearch({ view }, { replace: true })}
      agentSpeedFilter={speedFilter}
      onAgentSpeedFilterChange={speed => patchSearch({ speed: speed === 'all' ? undefined : speed }, { replace: true })}
      agentHarnessFilter={harnessFilter}
      onAgentHarnessFilterChange={harness => patchSearch({ harness: harness === 'all' ? undefined : harness }, { replace: true })}
      agentStatusFilter={agentStatusFilter}
      onAgentStatusFilterChange={status => patchSearch({ status: status === 'all' ? undefined : status }, { replace: true })}
      contestPlatformFilter={platformFilter}
      onContestPlatformFilterChange={platform => patchSearch({ platform: platform === 'all' ? undefined : platform }, { replace: true })}
      contestScoringFilter={scoringFilter}
      onContestScoringFilterChange={scoring => patchSearch({ scoring: scoring === 'all' ? undefined : scoring }, { replace: true })}
      contestStatusFilter={contestStatusFilter}
      onContestStatusFilterChange={status => patchSearch({ status: status === 'all' ? undefined : status }, { replace: true })}
      onResetAgentFilters={() => patchSearch({ q: undefined, speed: undefined, harness: undefined, status: undefined }, { replace: true })}
      onResetContestFilters={() => patchSearch({ q: undefined, platform: undefined, scoring: undefined, status: undefined }, { replace: true })}
      loadingPath={editor.phase === 'loading' ? editor.path : ''}
      onEditAgent={path => openEditAgent(path, false)}
      onMigratePreviewAgent={path => openEditAgent(path, true)}
      onEditContest={path => openEditContestPage(path, false)}
      onDeletedAgent={path => handleDeleted('agent', path)}
      onDeletedContest={path => handleDeleted('contest', path)}
      onCreateAgent={openNewAgent}
      onCreateContest={() => openNewContestPage(false)}
    />

    <SlideDrawer
      open={drawerOpen}
      onOpenChange={open => { if (!open) closeDrawer(); }}
      eyebrow={drawerMeta.eyebrow}
      title={drawerMeta.title}
      description={drawerMeta.description}
      footer={<div ref={setDrawerFooterEl} className="w-full" />}
    >
      {editor.phase === 'loading' && (
        <div className="space-y-4">
          <div className="skeleton h-12 rounded-[3px] border bg-muted/40" />
          <div className="skeleton h-36 rounded-[3px] border bg-muted/40" />
          <div className="skeleton h-48 rounded-[3px] border bg-muted/40" />
        </div>
      )}
      {editor.phase === 'load_error' && (
        <EmptyState
          icon={AlertTriangle}
          title="无法读取配置"
          description={editor.message}
          action={<Button variant="secondary" onClick={() => loadForEdit(editor.kind, editor.path)}>重试</Button>}
        />
      )}
      {editor.phase === 'creating' && editor.kind === 'agent' && (() => {
        const ownerGen = drawerGenRef.current;
        return (
          <AgentForm
            key={`new-agent-${ownerGen}`}
            migrationDraft={migrationDraft}
            footerContainer={drawerFooterEl}
            onCancel={closeDrawer}
            onSaved={intent => handleSaved('agent', ownerGen, intent)}
          />
        );
      })()}
      {editor.phase === 'editing_agent' && (() => {
        const ownerGen = drawerGenRef.current;
        return (
          <AgentForm
            key={`${editor.item.path}-${ownerGen}`}
            initial={editor.item}
            defaultOpenMigrationPreview={openMigrationPreviewOnEdit}
            onAdoptMigrationDraft={adoptMigrationDraft}
            footerContainer={drawerFooterEl}
            onCancel={closeDrawer}
            onSaved={intent => handleSaved('agent', ownerGen, intent)}
          />
        );
      })()}
    </SlideDrawer>
  </>;
}
