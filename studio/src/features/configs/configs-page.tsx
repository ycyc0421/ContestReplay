import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { AlertTriangle, Bot, FilePlus2 } from 'lucide-react';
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
import { AgentForm } from './agent-form';
import { ContestForm } from './contest-form';
import { ConfigLibrary } from './config-library';

type ConfigsSearch = {
  tab?: 'agents' | 'contests';
  q?: string;
  drawer?: 'new-agent' | 'new-contest' | 'edit-agent' | 'edit-contest';
  path?: string;
};

export function ConfigsPage() {
  const search = useSearch({ strict: false }) as ConfigsSearch;
  const navigate = useNavigate();
  const client = useQueryClient();
  const [editor, dispatch] = useReducer(configEditorReducer, initialConfigEditorState);
  const [drawerFooterEl, setDrawerFooterEl] = useState<HTMLDivElement | null>(null);
  const requestSeq = useRef(0);
  const drawerGenRef = useRef(0);
  const lastUrlKey = useRef('');

  const activeTab: 'agents' | 'contests' = search.tab === 'contests' ? 'contests' : 'agents';

  const patchSearch = useCallback((patch: Partial<ConfigsSearch>, opts?: { clearDrawer?: boolean; replace?: boolean }) => {
    void navigate({
      search: (prev: Record<string, unknown>) => {
        const next: Record<string, unknown> = { ...prev, ...patch };
        if (opts?.clearDrawer) {
          delete next.drawer;
          delete next.path;
        }
        if (!next.q) delete next.q;
        return next;
      },
      replace: opts?.replace ?? false,
    } as never);
  }, [navigate]);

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
    const key = `${search.drawer ?? ''}:${search.path ?? ''}`;
    if (key === lastUrlKey.current) return;
    lastUrlKey.current = key;
    drawerGenRef.current += 1;
    if (!search.drawer) {
      dispatch({ type: 'CLOSE' });
    } else if (search.drawer === 'new-agent') {
      dispatch({ type: 'OPEN_NEW', kind: 'agent' });
    } else if (search.drawer === 'new-contest') {
      dispatch({ type: 'OPEN_NEW', kind: 'contest' });
    } else if (search.drawer === 'edit-agent' && search.path) {
      loadForEdit('agent', search.path);
    } else if (search.drawer === 'edit-contest' && search.path) {
      loadForEdit('contest', search.path);
    } else {
      lastUrlKey.current = ':';
      dispatch({ type: 'CLOSE' });
      patchSearch({}, { clearDrawer: true, replace: true });
    }
  }, [search.drawer, search.path, loadForEdit, patchSearch]);

  const openNew = (kind: ConfigKind) => {
    const drawer = kind === 'agent' ? 'new-agent' : 'new-contest';
    drawerGenRef.current += 1;
    lastUrlKey.current = `${drawer}:`;
    dispatch({ type: 'OPEN_NEW', kind });
    patchSearch({ drawer, path: undefined }, { replace: false });
  };

  const openEdit = (kind: ConfigKind, path: string) => {
    const drawer = kind === 'agent' ? 'edit-agent' : 'edit-contest';
    drawerGenRef.current += 1;
    lastUrlKey.current = `${drawer}:${path}`;
    loadForEdit(kind, path);
    patchSearch({ drawer, path }, { replace: false });
  };

  const closeDrawer = () => {
    drawerGenRef.current += 1;
    lastUrlKey.current = ':';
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
      (kind === 'agent' && editor.phase === 'editing_agent' && editor.item.path === path) ||
      (kind === 'contest' && editor.phase === 'editing_contest' && editor.item.path === path);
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
        return editor.kind === 'agent'
          ? { eyebrow: '新建 Agent', title: '新建 Agent', description: '选择模型、Provider 与执行参数。' }
          : { eyebrow: '新建 Contest', title: '新建 Contest', description: '上传题面、配置判题与赛时规则。' };
      case 'loading':
        return { eyebrow: '正在读取配置', title: editor.path, description: '正在从本机工作区加载配置…' };
      case 'editing_agent':
        return {
          eyebrow: '编辑 Agent',
          title: editor.item.name ?? editor.item.id ?? editor.item.path,
          description: `${editor.item.id ?? ''} · ${editor.item.format.toUpperCase()} 清单`,
        };
      case 'editing_contest':
        return {
          eyebrow: '编辑 Contest',
          title: (editor.item.document as { title?: string })?.title ?? editor.item.contest_id ?? editor.item.path,
          description: editor.item.contest_id ? `Contest ID：${editor.item.contest_id}` : '编辑本地比赛清单',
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
      description="集中管理 Agent 与 Contest 配置，点击条目即可在右侧抽屉中编辑。"
      actions={
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => openNew('agent')}><Bot className="size-4" />新建 Agent</Button>
          <Button onClick={() => openNew('contest')}><FilePlus2 className="size-4" />新建 Contest</Button>
        </div>
      }
    />

    <ConfigLibrary
      activeTab={activeTab}
      onTabChange={tab => patchSearch({ tab }, { replace: false })}
      search={search.q ?? ''}
      onSearchChange={q => patchSearch({ q }, { replace: true })}
      loadingPath={editor.phase === 'loading' ? editor.path : ''}
      onEditAgent={path => openEdit('agent', path)}
      onEditContest={path => openEdit('contest', path)}
      onDeletedAgent={path => handleDeleted('agent', path)}
      onDeletedContest={path => handleDeleted('contest', path)}
      onCreateAgent={() => openNew('agent')}
      onCreateContest={() => openNew('contest')}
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
        return <AgentForm key={`new-agent-${ownerGen}`} footerContainer={drawerFooterEl} onCancel={closeDrawer} onSaved={intent => handleSaved('agent', ownerGen, intent)} />;
      })()}
      {editor.phase === 'creating' && editor.kind === 'contest' && (() => {
        const ownerGen = drawerGenRef.current;
        return <ContestForm key={`new-contest-${ownerGen}`} footerContainer={drawerFooterEl} onCancel={closeDrawer} onSaved={intent => handleSaved('contest', ownerGen, intent)} />;
      })()}
      {editor.phase === 'editing_agent' && (() => {
        const ownerGen = drawerGenRef.current;
        return <AgentForm key={`${editor.item.path}-${ownerGen}`} initial={editor.item} footerContainer={drawerFooterEl} onCancel={closeDrawer} onSaved={intent => handleSaved('agent', ownerGen, intent)} />;
      })()}
      {editor.phase === 'editing_contest' && (() => {
        const ownerGen = drawerGenRef.current;
        return <ContestForm key={`${editor.item.path}-${ownerGen}`} initial={editor.item} footerContainer={drawerFooterEl} onCancel={closeDrawer} onSaved={intent => handleSaved('contest', ownerGen, intent)} />;
      })()}
    </SlideDrawer>
  </>;
}
