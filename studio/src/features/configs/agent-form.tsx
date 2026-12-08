import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from '@tanstack/react-router';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import type { AgentItemResponse } from '@studio-api';
import { Braces, KeyRound, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, studioApi } from '@/lib/api';
import { queryKeys } from '@/state/query-keys';
import { Button } from '@/components/ui/button';
import { Field, Input, Textarea } from '@/components/ui/fields';
import { Select, SelectItem } from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Note } from '@/components/ui/dialog';
import { CollapsibleSection } from '@/design-system/collapsible-section';
import { SavedPath } from './saved-path';
import { formatLabel, useCapabilities, type ConfigFormat, type HarnessField, type StudioCapabilities } from './capabilities';

const schema = z.object({
  id: z.string().trim().min(1, '请输入 Agent ID').regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/, 'ID 仅支持字母、数字、点、下划线与连字符'),
  name: z.string().trim().max(120),
  speedTier: z.enum(['standard', 'fast', 'ultrafast']),
  vendor: z.string(),
  connection: z.string(),
  harness: z.string().min(1),
  model: z.string().trim().min(1, '请输入模型标识'),
  baseUrl: z.string(),
  keyEnv: z.string(),
  nativeConfig: z.string(),
  harnessOptions: z.record(z.string(), z.string()),
});
type Values = z.infer<typeof schema>;
const vendors = [['openai', 'OpenAI'], ['anthropic', 'Anthropic'], ['google', 'Google'], ['other', '其他 / 自定义']] as const;

function visibleHarnessFields(fields: HarnessField[]) {
  // speed_tier is the single user-facing speed control; never render a duplicate service_tier selector.
  return fields.filter(field => field.id !== 'service_tier');
}

function defaultsFor(fields: HarnessField[]) {
  return Object.fromEntries(visibleHarnessFields(fields).map(field => [field.id, field.default ?? '']));
}

function ConnectionField({ capabilities, value, onChange, register, error }: {
  capabilities: StudioCapabilities;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  register: ReturnType<typeof useForm<Values>>['register'];
}) {
  const providers = useQuery({ queryKey: queryKeys.providers, queryFn: studioApi.providers, enabled: capabilities.features.connections });
  if (capabilities.features.connections) {
    return (
      <div className="space-y-2.5">
        <Field label="Provider" error={error}>
          <Select value={value} onValueChange={onChange}>
            <SelectItem value="default">选择已保存的 Provider</SelectItem>
            {providers.data?.providers.map(provider => (
              <SelectItem key={provider.id} value={provider.id}>
                {provider.label} · {provider.protocol}
              </SelectItem>
            ))}
          </Select>
        </Field>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          {providers.data && !providers.data.providers.length
            ? <span className="text-warning">尚未登记 Provider，请先创建。</span>
            : <span>API 密钥在「连接与凭据」中统一管理。</span>}
          <div className="flex shrink-0 gap-1">
            <Button type="button" variant="ghost" size="sm" asChild>
              <Link to="/connections" search={{ tab: 'providers' }}><KeyRound className="size-3.5" />管理 Provider</Link>
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => void providers.refetch()}>
              <RefreshCw className={providers.isFetching ? 'size-3.5 animate-spin' : 'size-3.5'} />刷新
            </Button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="grid gap-4 sm:grid-cols-[1fr_200px]">
      <Field label="API Base URL"><Input className="font-mono text-xs" {...register('baseUrl')} /></Field>
      <Field label="凭据环境变量名"><Input className="font-mono text-xs" {...register('keyEnv')} /></Field>
    </div>
  );
}

type NativeConfig = { content?: string; path?: string; sha256?: string; format?: 'toml' | 'yaml' | 'json'; schema?: string };
type HarnessDocument = { kind?: string; options?: Record<string, unknown>; env?: Record<string, string>; native_config?: NativeConfig };
type AgentDocument = {
  kind?: string; schema_version?: number; id?: string; agent_id?: string; name?: string; vendor?: string; provider?: string; connection?: string; model?: string; speed_tier?: 'standard' | 'fast' | 'ultrafast';
  harness?: string | HarnessDocument; api?: string; base_url?: string; api_key_env?: string; reasoning_effort?: string; service_tier?: string; temperature?: number; config?: string;
};

function LegacyAgentReadOnly({ initial, footerContainer, onCancel }: { initial: AgentItemResponse; footerContainer?: HTMLElement | null; onCancel?: () => void }) {
  const source = (initial.document && typeof initial.document === 'object' && !Array.isArray(initial.document) ? initial.document : {}) as AgentDocument;
  const harnessKind = typeof source.harness === 'string' ? source.harness : source.harness?.kind ?? initial.harness ?? '—';
  const rows: [string, string | undefined][] = [
    ['文件路径', `${initial.path} (${initial.format})`],
    ['Agent ID', source.id ?? source.agent_id ?? initial.id],
    ['展示名称', source.name ?? initial.name],
    ['Harness', harnessKind],
    ['模型标识', source.model ?? initial.model],
    ['速度档位', source.speed_tier ?? initial.speed_tier ?? 'standard'],
    ['API 协议', source.api],
    ['Base URL', source.base_url],
    ['凭据环境变量', source.api_key_env],
    ['推理强度', source.reasoning_effort],
    ['Temperature', source.temperature !== undefined ? String(source.temperature) : undefined],
    ['外部配置', source.config],
  ];
  const footer = onCancel ? (
    <div className="flex justify-end">
      <Button type="button" variant="secondary" onClick={onCancel}>关闭</Button>
    </div>
  ) : null;
  return <div className="space-y-5">
    <Note>此配置使用旧版 Agent 格式（环境变量模式），以只读方式展示以避免保存时丢失旧字段。如需编辑或派生变体，请点击「新建 Agent」创建基于 Provider 的新版配置。</Note>
    <dl className="grid grid-cols-[130px_1fr] gap-x-4 gap-y-3 border-y py-5 text-xs">
      {rows.filter(([, value]) => value !== undefined && value !== '').map(([label, value]) => <div key={label} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="break-all font-mono">{value}</dd></div>)}
    </dl>
    {initial.issues.length > 0 && <p className="text-xs text-warning">{initial.issues.join('；')}</p>}
    {footer && (footerContainer ? createPortal(footer, footerContainer) : <div className="pt-2">{footer}</div>)}
  </div>;
}

function AgentManifestForm({
  capabilities,
  initial,
  footerContainer,
  onCancel,
  onSaved,
}: {
  capabilities: StudioCapabilities;
  initial?: AgentItemResponse;
  footerContainer?: HTMLElement | null;
  onCancel?: () => void;
  onSaved?: (intent?: 'save' | 'batch') => Promise<void> | void;
}) {
  const formId = useId();
  const [saved, setSaved] = useState<string>();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const navigate = useNavigate();
  const intent = useRef<'save' | 'batch'>('save');
  const previewGenRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewGenRef.current += 1;
    };
  }, []);
  const [previewState, setPreviewState] = useState<{ signature: string; content: string; format: ConfigFormat; revision?: string }>();
  const [harnessError, setHarnessError] = useState<string>();
  const source = initial?.document as AgentDocument | undefined;
  const sourceHarness = source?.harness && typeof source.harness === 'object' ? source.harness : undefined;
  const initialHarness = capabilities.harnesses.find(item => item.id === sourceHarness?.kind) ?? capabilities.harnesses[0]!;
  const rawLegacyServiceTier = typeof sourceHarness?.options?.service_tier === 'string'
    ? sourceHarness.options.service_tier
    : undefined;
  const explicitLegacyServiceTier = rawLegacyServiceTier && rawLegacyServiceTier !== 'default'
    ? rawLegacyServiceTier
    : undefined;
  const mappedLegacySpeedTier: 'standard' | 'fast' | 'ultrafast' | undefined =
    rawLegacyServiceTier === 'fast'
      ? 'fast'
      : rawLegacyServiceTier === 'priority'
        ? 'ultrafast'
        : rawLegacyServiceTier === 'standard' || rawLegacyServiceTier === 'default'
          ? 'standard'
          : undefined;
  const initialSpeedTier: 'standard' | 'fast' | 'ultrafast' = source?.speed_tier ?? mappedLegacySpeedTier ?? 'standard';
  const derivedServiceTierForSpeed = (speed: 'standard' | 'fast' | 'ultrafast'): 'fast' | 'priority' | undefined =>
    speed === 'fast' ? 'fast' : speed === 'ultrafast' ? 'priority' : undefined;
  const initialOptions: Record<string, string> = Object.fromEntries(
    Object.entries(sourceHarness?.options ?? {})
      .filter(([key]) => key !== 'service_tier')
      .map(([key, value]) => [key, String(value)]),
  );
  const [removeNative, setRemoveNative] = useState(false);
  const { register, control, handleSubmit, watch, setValue, setError, formState: { errors, isSubmitting } } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: {
      id: source?.id ?? '',
      name: source?.name ?? '',
      speedTier: initialSpeedTier,
      vendor: source ? (source.vendor ?? 'unspecified') : (capabilities.features.agent_vendor ? 'openai' : 'unspecified'),
      connection: source?.provider ?? source?.connection ?? 'default',
      harness: initialHarness.id,
      model: source?.model ?? '',
      baseUrl: source?.base_url ?? 'https://api.openai.com/v1',
      keyEnv: source?.api_key_env ?? 'OPENAI_API_KEY',
      nativeConfig: sourceHarness?.native_config?.content ?? '',
      harnessOptions: { ...defaultsFor(initialHarness.fields), ...initialOptions },
    },
  });
  const harnessId = watch('harness');
  const harness = capabilities?.harnesses.find(item => item.id === harnessId) ?? initialHarness;
  const guidedFields = visibleHarnessFields(harness.fields);
  const values = watch();
  const sameHarness = values.harness === sourceHarness?.kind;
  const hasExternalNative = Boolean(sameHarness && sourceHarness?.native_config?.path);
  useEffect(() => { if (!hasExternalNative) setRemoveNative(false); }, [hasExternalNative]);

  const document = useMemo(() => {
    const identity = {
      id: values.id,
      ...(values.name.trim() ? { name: values.name.trim() } : {}),
      ...(values.speedTier !== 'standard' ? { speed_tier: values.speedTier } : {}),
      ...(capabilities.features.agent_vendor && values.vendor && values.vendor !== 'unspecified' ? { vendor: values.vendor } : {}),
      model: values.model,
    };
    const preserveExplicitServiceTier = Boolean(
      sameHarness &&
      explicitLegacyServiceTier &&
      values.speedTier === initialSpeedTier &&
      explicitLegacyServiceTier !== derivedServiceTierForSpeed(initialSpeedTier),
    );
    const options = {
      ...Object.fromEntries(
        Object.entries(values.harnessOptions)
          .filter(([key, value]) => key !== 'service_tier' && value && value !== 'default')
          .map(([key, value]) => {
            const field = harness?.fields.find(item => item.id === key);
            if (field?.kind === 'number') {
              const parsed = Number(value);
              return [key, Number.isFinite(parsed) ? parsed : value];
            }
            return [key, value];
          }),
      ),
      ...(preserveExplicitServiceTier ? { service_tier: explicitLegacyServiceTier } : {}),
    };
    const nativeOverride = harness?.supports_overrides && !removeNative
      ? values.nativeConfig.trim()
        ? { format: harness.native_format, ...(sameHarness && sourceHarness?.native_config?.schema ? { schema: sourceHarness.native_config.schema } : {}), content: values.nativeConfig }
        : hasExternalNative ? sourceHarness!.native_config : undefined
      : undefined;
    return {
      ...identity,
      kind: 'contestreplay.dev/agent',
      schema_version: 1,
      ...(capabilities.features.connections ? { provider: values.connection } : {}),
      harness: {
        kind: values.harness,
        version: harness?.version,
        options,
        ...(sameHarness && sourceHarness?.env ? { env: sourceHarness.env } : {}),
        ...(nativeOverride ? { native_config: nativeOverride } : {}),
      },
    };
  }, [capabilities, values, harness, sourceHarness, sameHarness, hasExternalNative, removeNative, explicitLegacyServiceTier, initialSpeedTier]);

  const documentSignature = useMemo(() => JSON.stringify(document), [document]);
  const activePreview = previewState?.signature === documentSignature ? previewState : undefined;
  if (!harness) return <Note>未找到所选 Harness 的能力描述。</Note>;

  const changeHarness = (id: string) => {
    const next = capabilities.harnesses.find(item => item.id === id);
    previewGenRef.current += 1;
    setValue('harness', id);
    setValue('harnessOptions', defaultsFor(next?.fields ?? []));
    setRemoveNative(false);
    setPreviewState(undefined);
    setHarnessError(undefined);
  };

  const submit = handleSubmit(async form => {
    setHarnessError(undefined);
    try {
      if (capabilities.features.connections && form.connection === 'default') {
        setError('connection', { message: '请选择已保存的 Provider' });
        return;
      }
      const result = initial
        ? await studioApi.updateAgent(initial.path, initial.format, document)
        : capabilities.features.agent_manifests
          ? await studioApi.saveAgentDocument(document)
          : await studioApi.saveAgent(`${form.id}.toml`, {
              id: form.id,
              harness: form.harness,
              api: 'responses',
              model: form.model,
              base_url: form.baseUrl || undefined,
              api_key_env: form.keyEnv || undefined,
              ...(form.harnessOptions.reasoning_effort && form.harnessOptions.reasoning_effort !== 'default'
                ? { reasoning_effort: form.harnessOptions.reasoning_effort }
                : {}),
            });
      if (intent.current === 'batch') {
        void onSaved?.('batch');
        toast.success('Agent 已保存，正在加入批次');
        void navigate({ to: '/batches/new', search: { addAgent: result.path } });
      } else {
        setSaved(result.path);
        toast.success(initial ? 'Agent 配置已更新' : 'Agent 配置已保存');
        await onSaved?.('save');
      }
    } catch (error) {
      if (error instanceof ApiError) {
        const fieldMap: Record<string, keyof Values> = {
          id: 'id', name: 'name', model: 'model', vendor: 'vendor', provider: 'connection', connection: 'connection', speed_tier: 'speedTier',
        };
        for (const issue of error.issues) {
          const pathStr = issue.path.join('.');
          const leaf = issue.path[0] === 'document' ? issue.path[1] : issue.path[0];
          const target = leaf ? fieldMap[leaf] : undefined;
          if (target) {
            setError(target, { message: issue.message });
            if (target === 'vendor') setAdvancedOpen(true);
          } else if (pathStr.includes('native_config')) {
            setError('nativeConfig', { message: issue.message });
            setAdvancedOpen(true);
          } else if (pathStr.includes('harness')) {
            setHarnessError(issue.message);
          }
        }
      }
      toast.error('无法保存 Agent', { description: (error as Error).message });
    }
  });

  const renderHarnessField = (field: HarnessField) => (
    <Field key={field.id} label={field.label} hint={field.required ? undefined : '可选'}>
      {field.kind === 'select' ? (
        <Controller
          control={control}
          name={`harnessOptions.${field.id}`}
          render={({ field: controlled }) => (
            <Select value={controlled.value} onValueChange={controlled.onChange}>
              {field.options?.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
            </Select>
          )}
        />
      ) : (
        <Input type={field.kind === 'number' ? 'number' : 'text'} placeholder={field.placeholder} {...register(`harnessOptions.${field.id}`)} />
      )}
    </Field>
  );

  const advancedSummary = [
    values.vendor && values.vendor !== 'unspecified' ? `厂商：${vendors.find(([v]) => v === values.vendor)?.[1] ?? values.vendor}` : '未标厂商',
    values.nativeConfig.trim() || (hasExternalNative && !removeNative) ? '含原生覆盖' : '原生覆盖与预览',
  ].join(' · ');

  const footerActions = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>{onCancel && <Button type="button" variant="ghost" onClick={onCancel}>取消</Button>}</div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" form={formId} variant="secondary" loading={isSubmitting} onClick={() => { intent.current = 'save'; }}>
          {initial ? '保存修改' : '仅保存'}
        </Button>
        <Button type="submit" form={formId} loading={isSubmitting} onClick={() => { intent.current = 'batch'; }}>
          {initial ? '保存并加入新批次' : '保存并加入批次'}
        </Button>
      </div>
    </div>
  );

  return <>
    <form id={formId} onSubmit={submit} className="space-y-6">
      <section className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Agent ID" error={errors.id?.message}>
            <Input placeholder="codex-gpt53-high" disabled={!!initial} {...register('id')} />
          </Field>
          <Field label="展示名称" hint="可选" error={errors.name?.message}>
            <Input placeholder="GPT-5.3 Codex · High" {...register('name')} />
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="模型标识" error={errors.model?.message}>
            <Input className="font-mono text-xs" placeholder="gpt-5.3-codex" {...register('model')} />
          </Field>
          <Field label="速度档位" error={errors.speedTier?.message}>
            <Controller
              control={control}
              name="speedTier"
              render={({ field }) => (
                <Select value={field.value} onValueChange={field.onChange}>
                  <SelectItem value="standard">Standard</SelectItem>
                  <SelectItem value="fast">Fast</SelectItem>
                  <SelectItem value="ultrafast">Ultrafast</SelectItem>
                </Select>
              )}
            />
          </Field>
        </div>
      </section>

      <Separator />

      <section className="space-y-4">
        <Controller
          control={control}
          name="connection"
          render={({ field }) => (
            <ConnectionField
              capabilities={capabilities}
              value={field.value}
              onChange={field.onChange}
              register={register}
              error={errors.connection?.message}
            />
          )}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Harness" error={harnessError}>
            <Controller
              control={control}
              name="harness"
              render={({ field }) => (
                <Select value={field.value} onValueChange={changeHarness}>
                  {capabilities.harnesses.map(item => (
                    <SelectItem key={item.id} value={item.id}>{item.label} · {item.version}</SelectItem>
                  ))}
                </Select>
              )}
            />
          </Field>
          {guidedFields.map(renderHarnessField)}
        </div>
      </section>

      <CollapsibleSection
        title="高级选项与配置预览"
        summary={advancedSummary}
        open={advancedOpen}
        onOpenChange={setAdvancedOpen}
      >
        <div className="space-y-5">
          <Field label="模型厂商" hint="可选" error={errors.vendor?.message}>
            <Controller
              control={control}
              name="vendor"
              render={({ field }) => (
                <Select value={field.value} onValueChange={field.onChange} disabled={!capabilities.features.agent_vendor}>
                  <SelectItem value="unspecified">{capabilities.features.agent_vendor ? '未指定' : '当前后端暂不支持'}</SelectItem>
                  {vendors.map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                </Select>
              )}
            />
          </Field>

          {capabilities.features.native_overrides && harness.supports_overrides ? (
            <div className="space-y-3">
              {hasExternalNative && !values.nativeConfig.trim() && !removeNative && (
                <div className="border-l-2 border-primary/35 bg-card px-3 py-2 text-xs text-muted-foreground">
                  已保留外部原生覆盖文件：<span className="font-mono">{sourceHarness?.native_config?.path}</span>
                  {sourceHarness?.native_config?.sha256 ? <span className="ml-2 font-mono text-[10px]">sha256:{sourceHarness.native_config.sha256.slice(0, 12)}…</span> : null}
                </div>
              )}
              <Field label={`${formatLabel(harness.native_format)} 原生覆盖`} hint="可选" error={errors.nativeConfig?.message}>
                <Textarea
                  className="min-h-28"
                  value={values.nativeConfig}
                  onChange={event => { setValue('nativeConfig', event.target.value); setRemoveNative(false); setPreviewState(undefined); }}
                  placeholder='model_verbosity = "high"'
                />
              </Field>
              {hasExternalNative && (
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={removeNative}
                    onChange={event => { setRemoveNative(event.target.checked); setPreviewState(undefined); }}
                  />
                  移除已绑定的外部原生覆盖文件
                </label>
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">当前 Harness 不支持原生覆盖参数。</p>
          )}

          {capabilities.features.native_overrides && (
            <div className="space-y-3 border-t pt-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium">最终配置预览</span>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={async () => {
                    const gen = ++previewGenRef.current;
                    const sig = documentSignature;
                    try {
                      const res = await studioApi.previewAgent(document, initial?.path);
                      if (mountedRef.current && previewGenRef.current === gen) {
                        setPreviewState({ signature: sig, ...res });
                      }
                    } catch (error) {
                      if (mountedRef.current && previewGenRef.current === gen) {
                        toast.error('预览失败', { description: (error as Error).message });
                      }
                    }
                  }}
                >
                  <Braces className="size-3.5" />生成脱敏预览
                </Button>
              </div>
              {activePreview ? (
                <pre className="max-h-72 overflow-auto rounded-[2px] border bg-[#141516] p-3.5 font-mono text-xs leading-6 text-[#e7e7e3]">
                  {activePreview.content}
                </pre>
              ) : previewState ? (
                <p className="text-xs text-muted-foreground">表单已修改，请重新生成脱敏预览。</p>
              ) : null}
            </div>
          )}
        </div>
      </CollapsibleSection>

      {saved && <SavedPath path={saved} />}
    </form>
    {footerContainer ? createPortal(footerActions, footerContainer) : <div className="mt-6 border-t pt-4">{footerActions}</div>}
  </>;
}

export function AgentForm({
  initial,
  footerContainer,
  onCancel,
  onSaved,
}: {
  initial?: AgentItemResponse;
  footerContainer?: HTMLElement | null;
  onCancel?: () => void;
  onSaved?: (intent?: 'save' | 'batch') => Promise<void> | void;
}) {
  const capabilities = useCapabilities();
  if (capabilities.isLoading) return <div className="skeleton h-[460px] border bg-muted/30" />;
  if (capabilities.isError || !capabilities.data) return <Note>无法读取 Harness 能力描述：{(capabilities.error as Error)?.message ?? '未知错误'}</Note>;
  const source = initial?.document as AgentDocument | undefined;
  if (initial && source?.kind !== 'contestreplay.dev/agent') {
    return <LegacyAgentReadOnly initial={initial} footerContainer={footerContainer} onCancel={onCancel} />;
  }
  return <AgentManifestForm capabilities={capabilities.data} initial={initial} footerContainer={footerContainer} onCancel={onCancel} onSaved={onSaved} />;
}
