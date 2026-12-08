import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Bell, Braces, KeyRound, Pencil, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import type { ConnectionProtocolContract } from '@studio-api';
import { studioApi } from '@/lib/api';
import { invalidateProviderGraph, queryKeys } from '@/state/query-keys';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, PageHeader } from '@/components/ui/card';
import { Field, Input } from '@/components/ui/fields';
import { Select, SelectItem } from '@/components/ui/select';
import { EmptyState } from '@/components/empty-state';
import { ConfirmDialog, Dialog, DialogContent, DialogHeader } from '@/components/ui/dialog';
import { Tooltip } from '@/components/ui/tooltip';
import { SecretInput } from '@/components/ui/secret-input';
import { AnimatedPanel } from '@/design-system/motion';
import { SegmentedTabs } from '@/design-system/segmented-tabs';
import { OjAccountsPanel } from './oj-accounts-panel';
import { PushTargetsPanel } from './push-targets-panel';

type Provider = Awaited<ReturnType<typeof studioApi.providers>>['providers'][number];
type Editor = { mode: 'create' | 'edit'; provider?: Provider };
export type ConnectionsTab = 'providers' | 'oj' | 'push';

const PROTOCOL_OPTIONS: { value: ConnectionProtocolContract; label: string }[] = [
  { value: 'responses', label: 'OpenAI Responses' },
  { value: 'passthrough', label: 'Passthrough（兼容透传）' },
  { value: 'chat-completions', label: 'Chat Completions' },
  { value: 'anthropic-messages', label: 'Anthropic Messages' },
];

function ProviderEditor({ editor, onClose }: { editor: Editor; onClose: () => void }) {
  const provider = editor.provider;
  const [id, setId] = useState('');
  const [label, setLabel] = useState(provider?.label ?? '');
  const [protocol, setProtocol] = useState<ConnectionProtocolContract>(provider?.protocol ?? 'responses');
  const [baseUrl, setBaseUrl] = useState(provider?.base_url ?? 'https://api.openai.com/v1');
  const [secret, setSecret] = useState('');
  const [supportsFast, setSupportsFast] = useState(provider?.supports_fast !== false);
  const [supportsUltrafast, setSupportsUltrafast] = useState(provider?.supports_ultrafast !== false);
  const [fastTouched, setFastTouched] = useState(false);
  const [ultrafastTouched, setUltrafastTouched] = useState(false);
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: () => editor.mode === 'create'
      ? studioApi.createProvider({
          ...(id.trim() ? { id: id.trim() } : {}),
          label: label.trim(),
          protocol,
          base_url: baseUrl.trim(),
          secret,
          supports_fast: supportsFast,
          supports_ultrafast: supportsUltrafast,
        })
      : studioApi.updateProvider(provider!.id, {
          label: label.trim(),
          protocol,
          base_url: baseUrl.trim(),
          ...(fastTouched || provider?.supports_fast !== undefined ? { supports_fast: supportsFast } : {}),
          ...(ultrafastTouched || provider?.supports_ultrafast !== undefined ? { supports_ultrafast: supportsUltrafast } : {}),
        }),
    onSuccess: async () => {
      await invalidateProviderGraph(client);
      toast.success(editor.mode === 'create' ? '模型 API 接入已创建' : '模型 API 接入已更新');
      onClose();
    },
    onError: (error: Error) => toast.error('无法保存模型 API 接入', { description: error.message }),
  });
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader
          title={editor.mode === 'create' ? '新建模型 API 接入' : '编辑模型 API 接入'}
          description="配置上游协议、接口地址与速度档位能力。密钥仅写入本机凭据库，绝不回读。"
        />
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); save.mutate(); }}>
          {editor.mode === 'create' && (
            <Field label="接入 ID" hint="可选"><Input className="font-mono text-xs" placeholder="留空则自动生成" value={id} onChange={event => setId(event.target.value)} /></Field>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="显示名称"><Input placeholder="OpenAI 生产环境" value={label} onChange={event => setLabel(event.target.value)} /></Field>
            <Field label="API 协议">
              <Select value={protocol} onValueChange={value => setProtocol(value as ConnectionProtocolContract)}>
                {PROTOCOL_OPTIONS.map(option => (
                  <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
                ))}
              </Select>
            </Field>
          </div>
          <Field label="接口地址（Base URL）" hint={editor.mode === 'edit' ? '跨 origin 修改需新建接入' : 'HTTPS 或回环 HTTP'}>
            <Input className="font-mono text-xs" value={baseUrl} onChange={event => setBaseUrl(event.target.value)} />
          </Field>
          {editor.mode === 'create' && <SecretInput label="API Key" value={secret} onChange={setSecret} />}

          <div className="space-y-2.5 rounded-[3px] border bg-muted/20 p-3.5">
            <div className="text-xs font-medium text-foreground">速度档位能力</div>
            <label className="flex items-start gap-2.5 text-xs">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={supportsFast}
                onChange={event => {
                  setSupportsFast(event.target.checked);
                  setFastTouched(true);
                }}
              />
              <span>
                <span className="font-medium text-foreground">支持 Fast 档位</span>
                <span className="mt-0.5 block text-[11px] text-muted-foreground">允许绑定此 Provider 的 Agent 启用 Fast 速度档位</span>
              </span>
            </label>
            <label className="flex items-start gap-2.5 text-xs">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={supportsUltrafast}
                onChange={event => {
                  setSupportsUltrafast(event.target.checked);
                  setUltrafastTouched(true);
                }}
              />
              <span>
                <span className="font-medium text-foreground">支持 Ultrafast 档位</span>
                <span className="mt-0.5 block text-[11px] text-muted-foreground">允许绑定此 Provider 的 Agent 启用 Ultrafast 速度档位</span>
              </span>
            </label>
          </div>

          <div className="flex gap-3 border-l-2 border-primary/25 bg-muted/25 px-3 py-2.5 text-xs leading-5 text-muted-foreground">
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" />密钥仅写入本机凭据库。Studio 不提供回读，沙盒内只访问受限中继。
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
            <Button type="submit" loading={save.isPending} disabled={!label.trim() || !baseUrl.trim() || (editor.mode === 'create' && !secret.trim())}>
              {editor.mode === 'create' ? '创建 Provider' : '保存修改'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RotateDialog({ provider, onClose }: { provider: Provider; onClose: () => void }) {
  const [secret, setSecret] = useState('');
  const client = useQueryClient();
  const rotate = useMutation({
    mutationFn: () => studioApi.rotateProvider(provider.id, secret),
    onSuccess: async () => {
      await invalidateProviderGraph(client);
      toast.success('凭据已轮换');
      onClose();
    },
    onError: (error: Error) => toast.error('轮换失败', { description: error.message }),
  });
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader title="轮换 API Key" description={`为 ${provider.label} 写入新密钥。现有接入 ID 和接口地址保持不变。`} />
        <form className="space-y-5" onSubmit={event => { event.preventDefault(); rotate.mutate(); }}>
          <SecretInput label="新 API Key" value={secret} onChange={setSecret} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
            <Button type="submit" loading={rotate.isPending} disabled={!secret.trim()}>确认轮换</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const connectionTabItems = [
  { value: 'providers' as const, label: '模型 API', icon: Braces },
  { value: 'oj' as const, label: 'OJ 账号池', icon: KeyRound },
  { value: 'push' as const, label: '事件推送', icon: Bell },
];

export function ProvidersPage() {
  const search = useSearch({ strict: false }) as { tab?: ConnectionsTab };
  const navigate = useNavigate();
  const tab: ConnectionsTab = search.tab === 'oj' || search.tab === 'push' ? search.tab : 'providers';
  const setTab = (next: ConnectionsTab) => {
    setOjCreateOpen(false);
    setPushCreateOpen(false);
    void navigate({ search: (prev: Record<string, unknown>) => ({ ...prev, tab: next }), replace: false } as never);
  };
  const query = useQuery({ queryKey: queryKeys.providers, queryFn: studioApi.providers });
  const [editor, setEditor] = useState<Editor>();
  const [rotating, setRotating] = useState<Provider>();
  const [deleting, setDeleting] = useState<Provider>();
  const [ojCreateOpen, setOjCreateOpen] = useState(false);
  const [pushCreateOpen, setPushCreateOpen] = useState(false);
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: (id: string) => studioApi.deleteProvider(id),
    onSuccess: async () => {
      await invalidateProviderGraph(client);
      toast.success('Provider 已删除');
      setDeleting(undefined);
    },
    onError: (error: Error) => {
      toast.error('无法删除 Provider', { description: error.message });
      setDeleting(undefined);
    },
  });
  const providers = query.data?.providers ?? [];

  const headerAction = tab === 'providers'
    ? <Button onClick={() => setEditor({ mode: 'create' })}><Plus className="size-4" />新建 Provider</Button>
    : tab === 'oj'
      ? <Button onClick={() => setOjCreateOpen(true)}><Plus className="size-4" />新增 OJ 账号</Button>
      : <Button onClick={() => setPushCreateOpen(true)}><Plus className="size-4" />新增推送目标</Button>;

  return <>
    <PageHeader
      eyebrow="05 · 连接与凭据"
      title="连接与凭据"
      description="集中管理模型 API、OJ 评测账号池与脱敏事件推送；所有密钥均只写不读。"
      actions={headerAction}
    />
    <div className="mb-5 border-b pb-4">
      <SegmentedTabs
        id="connections"
        panelIdPrefix="connections-panel"
        ariaLabel="连接与凭据分类"
        value={tab}
        onValueChange={setTab}
        items={connectionTabItems}
      />
    </div>

    <AnimatedPanel panelKey={tab} role="tabpanel" id={`connections-panel-${tab}`} ariaLabelledBy={`connections-tab-${tab}`}>
      {tab === 'providers' && <>
        <div className="mb-5 flex gap-3 border-y py-4 text-xs leading-5 text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" />
          <p>密钥仅通过只写接口写入本机凭据库。此处仅显示可公开元数据，修改接入信息不会改写已有 Agent 配置。</p>
        </div>
        {query.isLoading ? <div className="skeleton h-56 rounded-card border bg-card" />
          : query.isError ? <Card><EmptyState icon={KeyRound} title="无法读取模型 API 接入" description={(query.error as Error).message} action={<Button variant="secondary" onClick={() => void query.refetch()}>重试</Button>} /></Card>
          : providers.length === 0 ? <Card><EmptyState icon={KeyRound} title="尚未登记模型 API 接入" description="创建可复用的 API 接入配置，之后在 Agent 中直接选择，无需理解环境变量。" action={<Button onClick={() => setEditor({ mode: 'create' })}><Plus className="size-4" />创建第一个 Provider</Button>} /></Card>
          : <Card className="overflow-hidden">
              <div className="hidden grid-cols-[minmax(190px,1.15fr)_minmax(230px,1.4fr)_110px_136px] gap-4 border-b bg-muted/35 px-5 py-3 text-xs font-medium text-muted-foreground md:grid">
                <span>接入名称 / 能力</span><span>接口地址</span><span>凭据状态</span><span className="text-right">操作</span>
              </div>
              <div className="divide-y">{providers.map(provider => (
                <div key={provider.id} className="grid gap-4 px-5 py-4 md:grid-cols-[minmax(190px,1.15fr)_minmax(230px,1.4fr)_110px_136px] md:items-center">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">{provider.label}</div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[10px] text-muted-foreground">{provider.id}</span>
                      <Badge className="px-1.5 py-0.5 text-[9px]">{provider.protocol}</Badge>
                      {provider.supports_fast && <Badge className="px-1.5 py-0.5 text-[9px]">Fast</Badge>}
                      {provider.supports_ultrafast && <Badge className="px-1.5 py-0.5 text-[9px]">Ultrafast</Badge>}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="truncate font-mono text-[11px]">{provider.base_url}</div>
                    <div className="mt-1 truncate text-[10px] text-muted-foreground">允许域 · {provider.approved_origin}</div>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {provider.credential_available === false
                      ? <span className="text-warning">凭据不可用</span>
                      : <span className="inline-flex items-center gap-1.5 text-foreground"><ShieldCheck className="size-3.5 text-primary" />已保管</span>}
                  </div>
                  <div className="flex gap-0.5 md:justify-end">
                    <Tooltip content="编辑信息"><Button variant="ghost" size="icon" aria-label={`编辑 ${provider.label}`} onClick={() => setEditor({ mode: 'edit', provider })}><Pencil className="size-4" /></Button></Tooltip>
                    <Tooltip content="轮换 API Key"><Button variant="ghost" size="icon" aria-label={`轮换 ${provider.label} 凭据`} onClick={() => setRotating(provider)}><KeyRound className="size-4" /></Button></Tooltip>
                    <Tooltip content="删除接入"><Button variant="ghost" size="icon" aria-label={`删除 ${provider.label}`} onClick={() => setDeleting(provider)}><Trash2 className="size-4" /></Button></Tooltip>
                  </div>
                </div>
              ))}</div>
            </Card>}
      </>}
      {tab === 'oj' && <OjAccountsPanel createOpen={ojCreateOpen} onCreateOpenChange={setOjCreateOpen} hideHeaderAction />}
      {tab === 'push' && <PushTargetsPanel createOpen={pushCreateOpen} onCreateOpenChange={setPushCreateOpen} hideHeaderAction />}
    </AnimatedPanel>

    {editor && <ProviderEditor key={`${editor.mode}-${editor.provider?.id ?? 'new'}`} editor={editor} onClose={() => setEditor(undefined)} />}
    {rotating && <RotateDialog key={rotating.id} provider={rotating} onClose={() => setRotating(undefined)} />}
    {deleting && <ConfirmDialog open onOpenChange={open => { if (!open) setDeleting(undefined); }} title={`删除 ${deleting.label}？`} description="如果仍有 Agent 引用此 Provider，后端会拒绝删除。删除不会影响已经锁定的历史运行记录。" confirmLabel="删除 Provider" loading={remove.isPending} onConfirm={() => remove.mutate(deleting.id)} />}
  </>;
}
