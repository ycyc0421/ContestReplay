import { useEffect, useId, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from '@tanstack/react-router';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { ContestItemResponse, RemoteJudgeAuth } from '@studio-api';
import { z } from 'zod';
import { motion } from 'motion/react';
import { ArrowLeft, ArrowRight, Check, CloudDownload, FileUp, KeyRound, Plus, Trash2, UploadCloud } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, studioApi } from '@/lib/api';
import { cn, formatBytes, formatDuration } from '@/lib/utils';
import { queryKeys } from '@/state/query-keys';
import {
  buildCfWeightSigFromDrafts,
  contestWizardReducer,
  mergePreviewProblemMap,
  problemMapFromDrafts,
  type MaterialArtifact,
  type ProblemDraft,
} from '@/state/contest-wizard.machine';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Field, Input, Textarea } from '@/components/ui/fields';
import { Select, SelectItem } from '@/components/ui/select';
import { Note } from '@/components/ui/dialog';
import { AnimatedPanel, SPRING_INDICATOR } from '@/design-system/motion';
import { CollapsibleSection } from '@/design-system/collapsible-section';
import { SegmentedTabs } from '@/design-system/segmented-tabs';
import { SavedPath } from './saved-path';
import { useCapabilities, type StudioCapabilities } from './capabilities';
import { computeCodeforcesPointsKnown } from './cf-points';

type AuthMode = 'account' | 'pool' | 'env';

const schema = z.object({
  file: z.string().trim(),
  id: z.string().trim().min(1, '请输入 Contest ID'),
  dataVersion: z.number().int().min(1),
  title: z.string(),
  sourceName: z.string().trim().min(1, '请输入来源名称'),
  sourceUrl: z.string(),
  protocolPreset: z.string(),
  scoringMode: z.string(),
  redistribution: z.enum(['allowed', 'restricted', 'unknown']),
  pdf: z.string().trim().min(1, '请上传或填写主 PDF'),
  judge: z.string().min(1),
  answers: z.string(),
  cfId: z.string(),
  authMode: z.enum(['account', 'pool', 'env']),
  handle: z.string(),
  languages: z.string(),
  accountId: z.string(),
  pool: z.string(),
  baseUrl: z.string(),
  domain: z.string(),
  gym: z.string(),
  problemMap: z.string(),
  timeLimitMs: z.number().int().min(1000).max(8 * 60 * 60_000),
  maxSubmissions: z.number().int().min(1).max(1000),
});
type Values = z.infer<typeof schema>;

function stringRecord(text: string): Record<string, string> {
  try {
    const value: unknown = JSON.parse(text || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, String(item)]));
  } catch { return {}; }
}
function parsePlainRecord(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}
function defaultLanguagesFor(kind: string, capabilities: StudioCapabilities): Record<string, string> {
  const backend = capabilities.judge_backends.find(item => item.kind === kind);
  const firstPreset = backend?.language_presets?.[0];
  if (firstPreset) return { [firstPreset.id]: firstPreset.remote_id };
  return kind === 'codeforces' ? { cpp17: '54' } : { cpp17: 'cpp17' };
}

const steps = [['基本信息', '身份、来源与授权'], ['比赛材料', '上传或引用完整题面'], ['判题配置', '题目、答案与提交后端'], ['赛规确认', '预算与文件摘要']] as const;

function MaterialUpload({ contestId, onUploaded }: { contestId: string; onUploaded: (material: MaterialArtifact) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const upload = useMutation({
    mutationFn: (file: File) => studioApi.uploadMaterial(file, contestId, 'entrypoint'),
    onSuccess: onUploaded,
    onError: (error: Error) => toast.error('题面上传失败', { description: error.message }),
  });
  const choose = (file?: File) => {
    if (!file) return;
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) { toast.error('主题面必须是 PDF 文件'); return; }
    if (!contestId.trim()) { toast.error('请先填写 Contest ID'); return; }
    upload.mutate(file);
  };
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => input.current?.click()}
      onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') input.current?.click(); }}
      onDragOver={event => { event.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={event => { event.preventDefault(); setDragging(false); choose(event.dataTransfer.files[0]); }}
      className={cn('flex min-h-44 cursor-pointer flex-col items-center justify-center rounded-[3px] border border-dashed bg-muted/15 px-6 text-center transition-colors hover:border-primary/50 hover:bg-muted/35', dragging && 'border-primary bg-accent')}
    >
      <input ref={input} type="file" accept="application/pdf,.pdf" className="hidden" onChange={event => choose(event.target.files?.[0])} />
      {upload.isPending
        ? <><div className="mb-4 size-7 animate-spin border-2 border-primary/20 border-t-primary" /><p className="text-sm font-medium">正在上传并校验题面…</p></>
        : <><UploadCloud className="mb-4 size-7 text-primary" strokeWidth={1.5} /><p className="text-sm font-medium">拖入完整题面 PDF，或点击选择</p><p className="mt-2 font-mono text-[10px] text-muted-foreground">PDF · 最大 40 MB · SHA-256 由服务端计算</p></>}
    </div>
  );
}

function LocalProblemEditor({ problems, setProblems }: { problems: ProblemDraft[]; setProblems: (problems: ProblemDraft[]) => void }) {
  const update = (index: number, patch: Partial<ProblemDraft>) => setProblems(problems.map((problem, i) => i === index ? { ...problem, ...patch } : problem));
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-[110px_96px_1fr_32px] gap-3 border-b pb-2 text-xs font-medium text-muted-foreground">
        <span>题号</span><span>满分</span><span>可接受答案（每行一个）</span><span />
      </div>
      {problems.map((problem, index) => (
        <div key={index} className="grid gap-3 border-b pb-3.5 sm:grid-cols-[110px_96px_1fr_32px]">
          <Input aria-label={`题目 ${index + 1} 题号`} value={problem.id} onChange={event => update(index, { id: event.target.value })} />
          <Input aria-label={`题目 ${index + 1} 满分`} type="number" min="1" value={problem.maxPoints} onChange={event => update(index, { maxPoints: Number(event.target.value) })} />
          <Textarea aria-label={`题目 ${index + 1} 可接受答案`} className="min-h-20" value={problem.answers} onChange={event => update(index, { answers: event.target.value })} placeholder="3&#10;three" />
          <Button type="button" variant="ghost" size="icon" aria-label={`删除题目 ${index + 1}`} disabled={problems.length === 1} onClick={() => setProblems(problems.filter((_, i) => i !== index))}><Trash2 className="size-4" /></Button>
        </div>
      ))}
      <Button type="button" variant="secondary" size="sm" onClick={() => setProblems([...problems, { id: String(problems.length + 1), maxPoints: 1, answers: '' }])}><Plus className="size-3.5" />添加题目</Button>
      <p className="text-[11px] leading-5 text-muted-foreground">去除提交答案首尾空白后精确匹配，命中任一答案即得分。</p>
    </div>
  );
}

function RemoteProblemTable({ problems, setProblems }: { problems: ProblemDraft[]; setProblems: (problems: ProblemDraft[]) => void }) {
  const update = (index: number, patch: Partial<ProblemDraft>) => setProblems(problems.map((problem, current) => current === index ? { ...problem, ...patch } : problem));
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-medium">题目与远端题号对照表</div>
        <Button type="button" variant="secondary" size="sm" onClick={() => setProblems([...problems, { id: String(problems.length + 1), remoteId: '', maxPoints: 100, answers: '' }])}>
          <Plus className="size-3.5" />添加题目
        </Button>
      </div>
      <div className="rounded-[3px] border bg-card">
        <div className="grid grid-cols-[minmax(88px,1fr)_minmax(110px,1.2fr)_96px_36px] gap-2.5 border-b bg-muted/35 px-3 py-2 text-xs font-medium text-muted-foreground">
          <span>PDF 题号</span>
          <span>远端题号</span>
          <span>满分</span>
          <span />
        </div>
        <div className="divide-y">
          {problems.map((problem, index) => (
            <div key={index} className="grid grid-cols-[minmax(88px,1fr)_minmax(110px,1.2fr)_96px_36px] items-center gap-2.5 px-3 py-2.5">
              <Input
                aria-label={`远程题目 ${index + 1} 题号`}
                className="h-9 font-mono text-xs"
                value={problem.id}
                onChange={event => update(index, { id: event.target.value })}
              />
              <Input
                aria-label={`远程题目 ${index + 1} 远端题号`}
                className="h-9 font-mono text-xs"
                placeholder={problem.id || '同 PDF 题号'}
                value={problem.remoteId ?? ''}
                onChange={event => update(index, { remoteId: event.target.value })}
              />
              <Input
                aria-label={`远程题目 ${index + 1} 分值`}
                className="h-9 font-mono text-xs"
                type="number"
                min="1"
                value={problem.maxPoints}
                onChange={event => update(index, { maxPoints: Number(event.target.value), pointsVerified: undefined })}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`删除远程题目 ${index + 1}`}
                disabled={problems.length === 1}
                onClick={() => setProblems(problems.filter((_, current) => current !== index))}
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          ))}
        </div>
      </div>
      <p className="text-[11px] text-muted-foreground">远端题号留空时默认与 PDF 题号一致；点击「拉取赛事信息」可自动填充建议。</p>
    </div>
  );
}

type ArtifactDocument = { path?: string; redistribution?: 'allowed' | 'restricted' | 'unknown'; name?: string; size?: number; sha256?: string };
type JudgeDocument = {
  kind?: string; path?: string; sha256?: string; redistribution?: 'allowed' | 'restricted' | 'unknown';
  answers?: { path?: string; sha256?: string; redistribution?: 'allowed' | 'restricted' | 'unknown' };
  contest_id?: number | string;
  auth?: RemoteJudgeAuth;
  handle?: string; account_id?: string; pool?: string; base_url?: string; domain?: string; gym?: boolean;
  languages?: Record<string, string | number>; problem_map?: Record<string, string>; points_known?: boolean; settlement_ms?: number; live_contest?: boolean;
};
type ContestDocument = {
  contest_id?: string; data_version?: number; title?: string; source?: { name?: string; url?: string };
  statement?: ArtifactDocument;
  materials?: { entrypoint?: ArtifactDocument; attachments?: unknown[] };
  rules?: { time_limit_ms?: number; max_submissions?: number; protocol_preset?: string; scoring_mode?: string };
  problems?: { id: string; max_points: number; remote_id?: string; points_verified?: boolean }[];
  judge?: JudgeDocument;
};
type LocalJudge = { problems?: { id: string; max_points?: number; accepted_answers?: string[] }[] };

function deriveInitialAuth(initial?: ContestItemResponse, sourceJudge?: JudgeDocument): { authMode: AuthMode; accountId: string; pool: string; handle: string } {
  const canonical = sourceJudge?.auth ?? initial?.auth;
  if (canonical) {
    if (canonical.mode === 'account') return { authMode: 'account', accountId: canonical.account_id, pool: '', handle: '' };
    if (canonical.mode === 'pool') return { authMode: 'pool', accountId: '', pool: canonical.pool, handle: '' };
    return { authMode: 'env', accountId: '', pool: '', handle: canonical.handle ?? '' };
  }
  if (sourceJudge?.account_id) return { authMode: 'account', accountId: sourceJudge.account_id, pool: '', handle: sourceJudge.handle ?? '' };
  if (sourceJudge?.pool) return { authMode: 'pool', accountId: '', pool: sourceJudge.pool, handle: sourceJudge.handle ?? '' };
  if (sourceJudge?.handle) return { authMode: 'env', accountId: '', pool: '', handle: sourceJudge.handle };
  return { authMode: 'account', accountId: '', pool: '', handle: '' };
}

function ContestManifestForm({
  capabilities,
  initial,
  footerContainer,
  onCancel,
  onSaved,
}: {
  capabilities: StudioCapabilities;
  initial?: ContestItemResponse;
  footerContainer?: HTMLElement | null;
  onCancel?: () => void;
  onSaved?: (intent?: 'save' | 'batch') => Promise<void> | void;
}) {
  const formId = useId();
  const [saved, setSaved] = useState<string>();
  const [advancedJsonOpen, setAdvancedJsonOpen] = useState(false);
  const navigate = useNavigate();
  const intent = useRef<'save' | 'batch'>('save');
  const source = initial?.document as ContestDocument | undefined;
  const sourceEntrypoint = source?.materials?.entrypoint ?? source?.statement;
  const rawJudge = source?.judge;
  const sourceJudge: JudgeDocument | undefined = rawJudge?.kind
    ? rawJudge
    : rawJudge?.path
      ? { kind: 'local', answers: { path: rawJudge.path, ...(rawJudge.sha256 ? { sha256: rawJudge.sha256 } : {}), ...(rawJudge.redistribution ? { redistribution: rawJudge.redistribution } : {}) } }
      : undefined;
  const localJudge = initial?.judge as LocalJudge | undefined;
  const initialTimeLimitMs = source?.rules?.time_limit_ms ?? 900000;
  const [timeLimitText, setTimeLimitText] = useState(() => String(Number((initialTimeLimitMs / 60000).toFixed(4))));

  const initialProblemDrafts: ProblemDraft[] = source?.problems?.length
    ? source.problems.map(problem => ({
        id: problem.id,
        remoteId: problem.remote_id ?? sourceJudge?.problem_map?.[problem.id] ?? '',
        maxPoints: problem.max_points,
        ...(problem.points_verified !== undefined ? { pointsVerified: problem.points_verified } : {}),
        answers: (localJudge?.problems?.find(item => item.id === problem.id)?.accepted_answers ?? []).join('\n'),
      }))
    : localJudge?.problems?.length
      ? localJudge.problems.map(problem => ({ id: problem.id, remoteId: '', maxPoints: problem.max_points ?? 1, answers: (problem.accepted_answers ?? []).join('\n') }))
      : [{ id: '1', remoteId: '', maxPoints: 1, answers: '' }];

  const initialJudgeKind = sourceJudge?.kind ?? 'local';
  const initialAuth = deriveInitialAuth(initial, sourceJudge);
  const initialProblemMap = problemMapFromDrafts(initialProblemDrafts);
  const sourceEffectivePointsKnown = initial?.points_known ?? sourceJudge?.points_known;
  const hasLegacyFlatAuth = Boolean(
    initial &&
    sourceJudge &&
    !sourceJudge.auth &&
    Boolean(sourceJudge.handle),
  );
  const [authTouched, setAuthTouched] = useState(false);
  const lastManualPdfPathRef = useRef(sourceEntrypoint?.path ?? 'problems.pdf');

  const [wizard, dispatch] = useReducer(contestWizardReducer, {
    step: 0,
    maxStep: initial ? 3 : 0,
    materialMode: initial ? 'path' : capabilities.features.contest_upload ? 'upload' : 'path',
    uploaded: sourceEntrypoint?.name && sourceEntrypoint.path && sourceEntrypoint.size && sourceEntrypoint.sha256
      ? { path: sourceEntrypoint.path, name: sourceEntrypoint.name, size: sourceEntrypoint.size, sha256: sourceEntrypoint.sha256, kind: 'entrypoint' }
      : undefined,
    problems: initialProblemDrafts,
    remotePreview: undefined,
    confirmedWeightsSig: undefined,
    cfNoticeSticky: initialJudgeKind === 'codeforces' && sourceEffectivePointsKnown === false,
  });

  const { register, control, handleSubmit, watch, setValue, getValues, trigger, setError, clearErrors, formState: { errors, isSubmitting } } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: {
      file: initial?.path ?? '',
      id: source?.contest_id ?? '',
      dataVersion: source?.data_version ?? 1,
      title: source?.title ?? '',
      sourceName: source?.source?.name ?? 'Local',
      sourceUrl: source?.source?.url ?? '',
      protocolPreset: source?.rules?.protocol_preset ?? 'auto',
      scoringMode: source?.rules?.scoring_mode ?? 'auto',
      redistribution: sourceEntrypoint?.redistribution ?? 'unknown',
      pdf: sourceEntrypoint?.path ?? 'problems.pdf',
      judge: initialJudgeKind,
      answers: sourceJudge?.answers?.path ?? 'judge.json',
      cfId: sourceJudge?.contest_id?.toString() ?? '',
      authMode: initialAuth.authMode,
      handle: initialAuth.handle,
      languages: JSON.stringify(sourceJudge?.languages ?? defaultLanguagesFor(initialJudgeKind, capabilities)),
      accountId: initialAuth.accountId,
      pool: initialAuth.pool,
      baseUrl: sourceJudge?.base_url ?? '',
      domain: sourceJudge?.domain ?? '',
      gym: sourceJudge?.gym ? 'gym' : 'contest',
      problemMap: JSON.stringify(initialProblemMap, null, 2),
      timeLimitMs: initialTimeLimitMs,
      maxSubmissions: source?.rules?.max_submissions ?? 100,
    },
  });

  const values = watch();
  const judgeLabel = capabilities.judge_backends.find(item => item.kind === values.judge)?.label ?? values.judge;
  const judgeBackend = capabilities.judge_backends.find(item => item.kind === values.judge);
  const accounts = useQuery({ queryKey: queryKeys.ojAccounts, queryFn: studioApi.ojAccounts, enabled: values.judge !== 'local' });
  const platformAccounts = accounts.data?.accounts.filter(account => account.platform === values.judge) ?? [];

  const previewGenRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewGenRef.current += 1;
    };
  }, []);

  const currentUpstreamKey = JSON.stringify([
    values.judge,
    values.cfId.trim(),
    values.gym,
    values.baseUrl.trim(),
    values.domain.trim(),
    values.authMode === 'account' ? values.accountId : '',
    values.pdf.trim(),
    values.file.trim(),
    values.id.trim(),
  ]);
  const latestUpstreamKeyRef = useRef(currentUpstreamKey);
  latestUpstreamKeyRef.current = currentUpstreamKey;

  const effectiveProblemMapForCf = problemMapFromDrafts(wizard.problems);
  const sourceProblemMapForCf = sourceJudge?.problem_map ?? Object.fromEntries(
    (source?.problems ?? []).filter(p => p.remote_id).map(p => [p.id, p.remote_id!]),
  );
  const normalizedSourceJudge = sourceJudge
    ? { ...sourceJudge, points_known: sourceEffectivePointsKnown, problem_map: sourceProblemMapForCf }
    : undefined;

  const currentCfWeightSig = values.judge === 'codeforces'
    ? buildCfWeightSigFromDrafts(values.cfId, values.gym === 'gym', wizard.problems, effectiveProblemMapForCf, values.baseUrl)
    : undefined;

  useEffect(() => {
    dispatch({ type: 'SYNC_CF_SIGNATURE', currentCfWeightSig });
  }, [currentCfWeightSig]);

  const effectiveCfPointsKnown = values.judge === 'codeforces'
    ? computeCodeforcesPointsKnown({
        cfId: values.cfId,
        gym: values.gym === 'gym',
        baseUrl: values.baseUrl,
        problems: wizard.problems.map(p => ({ id: p.id.trim(), max_points: p.maxPoints })),
        problemMap: effectiveProblemMapForCf,
        preview: wizard.remotePreview,
        previewBaseUrl: wizard.remotePreviewBaseUrl,
        confirmedSignature: wizard.confirmedWeightsSig,
        isEdit: Boolean(initial),
        sourceJudge: normalizedSourceJudge,
        sourceProblems: source?.problems,
      })
    : undefined;

  const showCfPointsNotice = values.judge === 'codeforces' && (
    effectiveCfPointsKnown === false || wizard.cfNoticeSticky || Boolean(wizard.confirmedWeightsSig)
  );

  const setProblems = (nextProblems: ProblemDraft[]) => {
    const nextMap = problemMapFromDrafts(nextProblems);
    setValue('problemMap', JSON.stringify(nextMap, null, 2));
    clearErrors('problemMap');
    const nextSig = values.judge === 'codeforces'
      ? buildCfWeightSigFromDrafts(values.cfId, values.gym === 'gym', nextProblems, nextMap, values.baseUrl)
      : undefined;
    dispatch({ type: 'SET_PROBLEMS', problems: nextProblems, nextCfWeightSig: nextSig });
  };

  const handleProblemMapJsonChange = (rawText: string) => {
    setValue('problemMap', rawText);
    const parsed = parsePlainRecord(rawText);
    if (!parsed) return;
    clearErrors('problemMap');
    const nextProblems = wizard.problems.map(problem => {
      const id = problem.id.trim();
      const mapped = Object.hasOwn(parsed, id) && typeof parsed[id] === 'string' ? (parsed[id] as string) : '';
      return { ...problem, remoteId: mapped };
    });
    const nextSig = values.judge === 'codeforces'
      ? buildCfWeightSigFromDrafts(values.cfId, values.gym === 'gym', nextProblems, parsed, values.baseUrl)
      : undefined;
    dispatch({ type: 'SET_PROBLEMS', problems: nextProblems, nextCfWeightSig: nextSig });
  };

  const previewContest = useMutation({
    mutationFn: async () => {
      const gen = ++previewGenRef.current;
      const upstreamKey = latestUpstreamKeyRef.current;
      const reqJudge = getValues('judge');
      const reqCfId = getValues('cfId');
      const reqGym = getValues('gym') === 'gym';
      const reqBaseUrl = getValues('baseUrl').trim();
      const reqAuthMode = getValues('authMode');
      const reqAccountId = reqAuthMode === 'account' ? getValues('accountId') : '';
      const reqFile = getValues('file').trim();
      try {
        const result = await studioApi.previewContest({
          platform: reqJudge as 'codeforces' | 'qoj' | 'vjudge' | 'hydro',
          contest_id: reqJudge === 'codeforces' ? Number(reqCfId) : reqCfId,
          ...(reqJudge === 'codeforces' && reqGym ? { gym: true } : {}),
          ...(reqBaseUrl ? { base_url: reqBaseUrl } : {}),
          ...(getValues('domain').trim() ? { domain: getValues('domain').trim() } : {}),
          ...(reqAccountId ? { account_id: reqAccountId } : {}),
          ...(getValues('pdf').trim() ? { pdf_path: getValues('pdf').trim() } : {}),
          ...(reqFile ? { manifest_path: reqFile } : {}),
          ...(getValues('id').trim() ? { manifest_contest_id: getValues('id').trim() } : {}),
        });
        return { gen, upstreamKey, ok: true as const, reqJudge, reqCfId, reqGym, reqBaseUrl, result };
      } catch (err) {
        return { gen, upstreamKey, ok: false as const, error: err instanceof Error ? err : new Error(String(err)) };
      }
    },
    onSuccess: payload => {
      if (!mountedRef.current || previewGenRef.current !== payload.gen || latestUpstreamKeyRef.current !== payload.upstreamKey) return;
      if (!payload.ok) {
        toast.error('无法拉取赛事信息', { description: payload.error.message });
        return;
      }
      const { reqJudge, reqCfId, reqGym, reqBaseUrl, result } = payload;
      if (!getValues('title').trim()) setValue('title', result.preview.title);
      if (result.language_presets.length) {
        setValue('languages', JSON.stringify(Object.fromEntries(result.language_presets.map(language => [language.id, language.remote_id]))));
      }
      const existingProblemMap = problemMapFromDrafts(wizard.problems);
      const mergedMap = mergePreviewProblemMap(existingProblemMap, result.problem_map_suggestion?.problem_map);
      if (result.problem_map_suggestion && Object.keys(mergedMap).length) {
        setValue('problemMap', JSON.stringify(mergedMap, null, 2));
      }
      dispatch({
        type: 'APPLY_REMOTE_PREVIEW',
        judge: reqJudge,
        cfId: reqCfId,
        gym: reqGym,
        baseUrl: reqBaseUrl || undefined,
        existingProblemMap,
        result,
        isEdit: Boolean(initial),
        initialProblemDrafts,
        sourceJudge: normalizedSourceJudge,
        sourceProblems: source?.problems,
      });
      toast.success('赛事信息已载入', { description: `${result.preview.problems.length} 道题 · ${result.preview.status}` });
    },
  });

  const goTo = (nextStep: number) => dispatch({ type: 'GO_TO_STEP', step: nextStep });

  const validateStep2 = (): boolean => {
    if (values.judge === 'local' && !capabilities.features.judge_authoring && !values.answers.trim()) {
      setError('answers', { message: '请输入答案 JSON 路径' }); return false;
    }
    if (values.judge === 'local' && capabilities.features.judge_authoring) {
      const trimmedIds = wizard.problems.map(problem => problem.id.trim());
      if (!wizard.problems.length || wizard.problems.some(problem => !problem.id.trim() || !Number.isSafeInteger(problem.maxPoints) || problem.maxPoints < 1 || !problem.answers.trim()) || new Set(trimmedIds).size !== trimmedIds.length) {
        toast.error('请完整填写不重复的题号、正整数分值和至少一个答案'); return false;
      }
    }
    if (values.judge !== 'local') {
      if (values.judge === 'codeforces' && (!Number.isSafeInteger(Number(values.cfId)) || Number(values.cfId) < 1)) {
        setError('cfId', { message: '请输入有效赛事 ID' }); return false;
      }
      if (values.judge === 'codeforces') {
        if (values.authMode === 'account' && !values.accountId) { setError('accountId', { message: '请选择已登记的 Codeforces 账号，或切换认证模式' }); return false; }
        if (values.authMode === 'pool' && !values.pool.trim()) { setError('pool', { message: '请填写账号池名称' }); return false; }
      }
      if (values.authMode === 'env' && !values.handle.trim()) {
        setError('handle', { message: '环境变量模式下请填写专用用户名（Handle）' }); return false;
      }
      if (values.judge === 'hydro' && !values.baseUrl.trim()) {
        setError('baseUrl', { message: 'Hydro 判题必须填写 Base URL' }); return false;
      }
      const trimmedIds = wizard.problems.map(problem => problem.id.trim());
      if (!wizard.problems.length || wizard.problems.some(problem => !problem.id.trim() || !Number.isSafeInteger(problem.maxPoints) || problem.maxPoints < 1) || new Set(trimmedIds).size !== trimmedIds.length) {
        toast.error('请完整填写不重复的 PDF 题号与正整数满分'); return false;
      }
      const parsedLanguages = parsePlainRecord(values.languages);
      if (!parsedLanguages || !Object.keys(parsedLanguages).length) {
        setError('languages', { message: '请至少选择一项语言预设或填写有效语言映射 JSON' });
        setAdvancedJsonOpen(true);
        return false;
      }
      const parsedProblemMap = parsePlainRecord(values.problemMap);
      if (!parsedProblemMap) {
        setError('problemMap', { message: '题号映射不是有效 JSON 对象' });
        setAdvancedJsonOpen(true);
        return false;
      }
      const idSet = new Set(trimmedIds);
      if (Object.keys(parsedProblemMap).some(key => !idSet.has(key))) {
        setError('problemMap', { message: '题号映射包含不在题目表中的题号' });
        setAdvancedJsonOpen(true);
        return false;
      }
    }
    return true;
  };

  const next = async () => {
    if (wizard.step === 0 && !await trigger(['id', 'sourceName', 'dataVersion'])) return;
    if (wizard.step === 1 && wizard.materialMode === 'upload' && (!wizard.uploaded || wizard.uploaded.path !== values.pdf)) {
      toast.error('请先上传题面 PDF'); return;
    }
    if (wizard.step === 1 && !await trigger('pdf')) return;
    if (wizard.step === 2 && !validateStep2()) return;
    goTo(wizard.step + 1);
  };

  const submit = handleSubmit(async form => {
    if (!validateStep2()) {
      goTo(2);
      return;
    }
    try {
      const sourceInfo = { name: form.sourceName, ...(form.sourceUrl.trim() ? { url: form.sourceUrl } : {}) };
      const materials = {
        entrypoint: {
          ...(sourceEntrypoint?.path === form.pdf ? sourceEntrypoint : {}),
          kind: 'pdf', path: form.pdf, redistribution: form.redistribution,
          ...(wizard.uploaded?.path === form.pdf ? { name: wizard.uploaded.name, size: wizard.uploaded.size, sha256: wizard.uploaded.sha256 } : {}),
        },
        ...(initial ? { attachments: source?.materials?.attachments ?? [] } : {}),
      };
      const rules = {
        time_limit_ms: form.timeLimitMs, max_submissions: form.maxSubmissions,
        ...(form.protocolPreset !== 'auto' ? { protocol_preset: form.protocolPreset } : {}),
        ...(form.scoringMode !== 'auto' ? { scoring_mode: form.scoringMode } : {}),
      };
      const normalizedLanguages = form.judge !== 'local'
        ? Object.fromEntries(Object.entries(parsePlainRecord(form.languages) ?? {}).map(([key, value]) => [key, form.judge === 'codeforces' ? value : String(value)]))
        : undefined;
      const effectiveMap = problemMapFromDrafts(wizard.problems);
      const submittedCfPointsKnown = form.judge === 'codeforces'
        ? computeCodeforcesPointsKnown({
            cfId: form.cfId,
            gym: form.gym === 'gym',
            baseUrl: form.baseUrl,
            problems: wizard.problems.map(p => ({ id: p.id.trim(), max_points: p.maxPoints })),
            problemMap: effectiveMap,
            preview: wizard.remotePreview,
            previewBaseUrl: wizard.remotePreviewBaseUrl,
            confirmedSignature: wizard.confirmedWeightsSig,
            isEdit: Boolean(initial),
            sourceJudge: normalizedSourceJudge,
            sourceProblems: source?.problems,
          })
        : undefined;

      const preserveLegacyFlatAuth = Boolean(
        hasLegacyFlatAuth && !authTouched && sourceJudge && form.judge === sourceJudge.kind,
      );
      const canonicalAuth: RemoteJudgeAuth | undefined = (() => {
        if (form.judge === 'local' || preserveLegacyFlatAuth) return undefined;
        if (form.authMode === 'account') {
          return form.accountId ? { mode: 'account', account_id: form.accountId } : undefined;
        }
        if (form.authMode === 'pool') {
          return form.pool.trim() ? { mode: 'pool', pool: form.pool.trim() } : undefined;
        }
        return { mode: 'env', handle: form.handle.trim() };
      })();

      const remote = form.judge !== 'local' ? {
        kind: form.judge,
        ...(form.cfId.trim() ? { contest_id: form.judge === 'codeforces' ? Number(form.cfId) : form.cfId.trim() } : {}),
        ...(preserveLegacyFlatAuth
          ? {
              ...(sourceJudge?.account_id ? { account_id: sourceJudge.account_id } : {}),
              ...(sourceJudge?.pool ? { pool: sourceJudge.pool } : {}),
              ...(sourceJudge?.handle ? { handle: sourceJudge.handle } : {}),
            }
          : canonicalAuth
            ? { auth: canonicalAuth }
            : {}),
        ...(form.baseUrl.trim() ? { base_url: form.baseUrl.trim() } : {}),
        ...(form.judge === 'hydro' && form.domain.trim() ? { domain: form.domain.trim() } : {}),
        ...(form.judge === 'codeforces' && form.gym === 'gym' ? { gym: true } : {}),
        ...(form.judge === 'codeforces' && submittedCfPointsKnown !== undefined ? { points_known: submittedCfPointsKnown } : {}),
        ...(sourceJudge?.settlement_ms !== undefined ? { settlement_ms: sourceJudge.settlement_ms } : {}),
        ...(form.judge === 'hydro' && sourceJudge?.live_contest !== undefined ? { live_contest: sourceJudge.live_contest } : {}),
        languages: normalizedLanguages,
      } : undefined;

      const draftsHavePointsVerified = Boolean(
        remote &&
        (wizard.problems.some(p => p.pointsVerified !== undefined) ||
          source?.problems?.some(p => p.points_verified !== undefined)),
      );
      const hasUnverifiedDraft = wizard.problems.some(p => p.pointsVerified !== true);
      const explicitProblems = wizard.problems.map(problem => {
        let pointsVerifiedField: { points_verified?: boolean } = {};
        if (remote && draftsHavePointsVerified) {
          if (form.judge === 'codeforces' && submittedCfPointsKnown !== undefined) {
            pointsVerifiedField = {
              points_verified: submittedCfPointsKnown
                ? true
                : hasUnverifiedDraft
                  ? problem.pointsVerified === true
                  : false,
            };
          } else if (problem.pointsVerified !== undefined) {
            pointsVerifiedField = { points_verified: problem.pointsVerified };
          }
        }
        return {
          id: problem.id.trim(),
          max_points: problem.maxPoints,
          ...(remote && problem.remoteId?.trim() ? { remote_id: problem.remoteId.trim() } : {}),
          ...pointsVerifiedField,
        };
      });

      const document = remote ? {
        kind: 'contestreplay.dev/contest', schema_version: 2, contest_id: form.id, data_version: form.dataVersion, title: form.title || form.id,
        source: sourceInfo, materials, rules, problems: explicitProblems, judge: remote,
      } : (() => {
        const currentProblems = wizard.problems.map(problem => ({
          id: problem.id.trim(), max_points: problem.maxPoints,
          accepted_answers: problem.answers.split(/\r?\n/).map(answer => answer.trim()).filter(Boolean),
        }));
        const originalProblems = initialProblemDrafts.map(problem => ({
          id: problem.id.trim(), max_points: problem.maxPoints,
          accepted_answers: problem.answers.split(/\r?\n/).map(answer => answer.trim()).filter(Boolean),
        }));
        const unchanged = initial && sourceJudge?.kind === 'local' && JSON.stringify(currentProblems) === JSON.stringify(originalProblems);
        return {
          kind: 'contestreplay.dev/contest', schema_version: 2, contest_id: form.id, data_version: form.dataVersion, title: form.title || form.id, source: sourceInfo, materials, rules,
          problems: unchanged && source?.problems ? source.problems : explicitProblems,
          judge: unchanged ? sourceJudge : { kind: 'local', problems: currentProblems },
        };
      })();

      const fallbackFile = form.file.trim() || `contests/${form.id}/contest.json`;
      const result = initial
        ? await studioApi.updateContest(initial.path, document)
        : capabilities.features.contest_authoring
          ? await studioApi.saveContestDocument(document, form.file.trim() || undefined)
          : remote
            ? await studioApi.importCodeforces(fallbackFile, { id: form.id, pdf: form.pdf, contest: Number(form.cfId), handle: form.handle, languages: JSON.parse(form.languages) })
            : await studioApi.saveContest(fallbackFile, {
                schema_version: 2, contest_id: form.id, data_version: form.dataVersion,
                title: form.title || form.id, source: sourceInfo, materials, rules, judge: { kind: 'local', answers: { path: form.answers } },
              });
      if (intent.current === 'batch') {
        void onSaved?.('batch');
        toast.success('Contest 已保存，正在加入批次');
        void navigate({ to: '/batches/new', search: { addContest: result.path } });
      } else {
        setSaved(result.path);
        toast.success(initial ? 'Contest 配置已更新' : 'Contest 配置已保存');
        await onSaved?.('save');
      }
    } catch (error) {
      if (error instanceof ApiError) {
        let targetStep: number | undefined;
        const markStep = (step: number) => { targetStep = targetStep === undefined ? step : Math.min(targetStep, step); };
        for (const issue of error.issues) {
          const joined = issue.path.join('.');
          if (joined === 'document.judge.contest_id' || joined === 'judge.contest_id') {
            setError('cfId', { message: issue.message }); markStep(2);
          } else if (joined === 'document.contest_id' || joined === 'contest_id') {
            setError('id', { message: issue.message }); markStep(0);
          } else if (joined === 'document.title' || joined === 'title') {
            setError('title', { message: issue.message }); markStep(0);
          } else if (joined === 'document.data_version' || joined === 'data_version') {
            setError('dataVersion', { message: issue.message }); markStep(0);
          } else if (joined === 'file' || joined === 'path') {
            setError('file', { message: issue.message }); markStep(0);
          } else if (joined.includes('materials') || joined.includes('entrypoint')) {
            setError('pdf', { message: issue.message }); markStep(1);
          } else if (joined.includes('base_url')) {
            setError('baseUrl', { message: issue.message }); markStep(2);
          } else if (joined.includes('languages')) {
            setError('languages', { message: issue.message }); setAdvancedJsonOpen(true); markStep(2);
          } else if (joined.includes('problem_map')) {
            setError('problemMap', { message: issue.message }); setAdvancedJsonOpen(true); markStep(2);
          } else if (joined.includes('account_id')) {
            setError('accountId', { message: issue.message }); markStep(2);
          } else if (joined.includes('pool')) {
            setError('pool', { message: issue.message }); markStep(2);
          } else if (joined.includes('handle') || joined.includes('auth')) {
            setError(values.authMode === 'account' ? 'accountId' : values.authMode === 'pool' ? 'pool' : 'handle', { message: issue.message }); markStep(2);
          } else if (joined.includes('judge.answers')) {
            setError('answers', { message: issue.message }); markStep(2);
          } else if (joined.includes('time_limit_ms')) {
            setError('timeLimitMs', { message: issue.message }); markStep(3);
          } else if (joined.includes('max_submissions')) {
            setError('maxSubmissions', { message: issue.message }); markStep(3);
          }
        }
        if (targetStep !== undefined && targetStep !== wizard.step) {
          goTo(targetStep);
        }
      }
      toast.error('无法保存 Contest', { description: (error as Error).message });
    }
  }, fieldErrors => {
    const stepFields: [number, (keyof Values)[]][] = [
      [0, ['id', 'title', 'dataVersion', 'sourceName', 'sourceUrl', 'file']],
      [1, ['pdf']],
      [2, ['judge', 'answers', 'cfId', 'accountId', 'handle', 'pool', 'baseUrl', 'domain', 'languages', 'problemMap']],
      [3, ['timeLimitMs', 'maxSubmissions']],
    ];
    for (const [stepIdx, fields] of stepFields) {
      if (fields.some(f => Boolean(fieldErrors[f]))) {
        if (stepIdx !== wizard.step) goTo(stepIdx);
        break;
      }
    }
  });

  const changeMaterialMode = (mode: 'upload' | 'path') => {
    if (wizard.materialMode === 'path' && values.pdf.trim()) {
      lastManualPdfPathRef.current = values.pdf;
    }
    dispatch({ type: 'SET_MATERIAL_MODE', mode });
    setValue(
      'pdf',
      mode === 'upload' ? wizard.uploaded?.path ?? '' : lastManualPdfPathRef.current || sourceEntrypoint?.path || 'problems.pdf',
      { shouldValidate: true },
    );
  };

  const currentLangMap = stringRecord(values.languages);
  const presetIds = new Set((judgeBackend?.language_presets ?? []).map(p => p.id));
  const presetRemoteIds = new Set((judgeBackend?.language_presets ?? []).map(p => String(p.remote_id)));
  const customLangEntries = Object.entries(currentLangMap).filter(
    ([key, val]) => !presetIds.has(key) && !presetRemoteIds.has(String(val)),
  );

  const managedPathPreview = initial?.path || `contests/${values.id.trim() || '<id>'}/contest.json`;

  const footerActions = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        {onCancel && <Button type="button" variant="ghost" onClick={onCancel}>取消</Button>}
        {wizard.step > 0 && (
          <Button type="button" variant="ghost" onClick={() => goTo(wizard.step - 1)}>
            <ArrowLeft className="size-4" />上一步
          </Button>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {wizard.step < 3 ? (
          <>
            {initial && (
              <Button type="button" variant="secondary" loading={isSubmitting} onClick={() => { intent.current = 'save'; void submit(); }}>
                保存修改
              </Button>
            )}
            <Button key="continue" type="button" onClick={() => void next()}>
              继续<ArrowRight className="size-4" />
            </Button>
          </>
        ) : (
          <>
            <Button type="submit" form={formId} variant="secondary" loading={isSubmitting} onClick={() => { intent.current = 'save'; }}>
              {initial ? '保存修改' : '仅保存'}
            </Button>
            <Button type="submit" form={formId} loading={isSubmitting} onClick={() => { intent.current = 'batch'; }}>
              {initial ? '保存并加入新批次' : '保存并加入批次'}
            </Button>
          </>
        )}
      </div>
    </div>
  );

  return <>
    <form id={formId} onSubmit={event => { if (wizard.step === 3 || initial) void submit(event); else event.preventDefault(); }}>
      <ol className="mb-6 grid grid-cols-4 border-y" aria-label="Contest 配置步骤">
        {steps.map(([title], index) => (
          <li key={title}>
            <button
              type="button"
              disabled={index > wizard.maxStep}
              onClick={() => goTo(index)}
              className={cn(
                'relative flex h-12 w-full items-center justify-center gap-2 border-r text-xs text-muted-foreground last:border-r-0 disabled:opacity-40',
                index <= wizard.maxStep && index !== wizard.step && 'hover:bg-muted/35 hover:text-foreground',
                index === wizard.step && 'font-medium text-foreground',
              )}
            >
              {index === wizard.step && <motion.span layoutId={`contest-step-${initial?.path ?? 'new'}`} transition={SPRING_INDICATOR} className="absolute inset-x-0 bottom-0 h-0.5 bg-primary" />}
              <span className={cn('font-mono text-[10px]', index < wizard.step && 'text-primary')}>{index < wizard.step && !initial ? <Check className="size-3.5" /> : `0${index + 1}`}</span>
              <span className="hidden sm:inline">{title}</span>
            </button>
          </li>
        ))}
      </ol>

      <div className="min-h-[340px]">
        <AnimatedPanel panelKey={wizard.step}>
          {wizard.step === 0 && (
            <div className="space-y-5">
              <div className="grid gap-4 sm:grid-cols-3">
                <Field label="Contest ID" error={errors.id?.message}><Input placeholder="final-2024" disabled={!!initial} {...register('id')} /></Field>
                <Field label="赛事标题" hint="可选" error={errors.title?.message}><Input placeholder="默认使用 Contest ID" {...register('title')} /></Field>
                <Field label="数据版本" hint="内容变更时提升" error={errors.dataVersion?.message}><Input type="number" min="1" {...register('dataVersion', { valueAsNumber: true })} /></Field>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="来源名称" error={errors.sourceName?.message}><Input {...register('sourceName')} /></Field>
                <Field label="来源 URL" hint="可选"><Input placeholder="https://…" {...register('sourceUrl')} /></Field>
              </div>
              <Field label="材料再分发">
                <Controller
                  control={control}
                  name="redistribution"
                  render={({ field }) => (
                    <Select value={field.value} onValueChange={field.onChange}>
                      <SelectItem value="unknown">未知 / 未确认</SelectItem>
                      <SelectItem value="allowed">允许再分发</SelectItem>
                      <SelectItem value="restricted">限制再分发</SelectItem>
                    </Select>
                  )}
                />
              </Field>
              <CollapsibleSection title="存储位置" summary={managedPathPreview}>
                <div className="space-y-2 text-xs text-muted-foreground">
                  <p>{initial ? '当前清单保存位置（编辑时保持原路径不变）：' : '保存时将自动托管至工作区标准目录：'}</p>
                  <div className="rounded-[2px] border bg-card px-3 py-2 font-mono text-[11px] text-foreground">{managedPathPreview}</div>
                </div>
              </CollapsibleSection>
            </div>
          )}

          {wizard.step === 1 && (
            <div className="space-y-5">
              <SegmentedTabs
                id={`contest-mat-${initial?.path ?? 'new'}`}
                panelIdPrefix={`contest-mat-panel-${initial?.path ?? 'new'}`}
                size="sm"
                value={wizard.materialMode}
                onValueChange={changeMaterialMode}
                items={[
                  { value: 'upload', label: '上传文件', icon: FileUp, disabled: !capabilities.features.contest_upload },
                  { value: 'path', label: '引用本机路径' },
                ]}
              />
              <div
                id={`contest-mat-panel-${initial?.path ?? 'new'}-${wizard.materialMode}`}
                role="tabpanel"
                aria-labelledby={`contest-mat-${initial?.path ?? 'new'}-tab-${wizard.materialMode}`}
                className="space-y-4"
              >
                {wizard.materialMode === 'upload' ? <>
                  <MaterialUpload
                    contestId={getValues('id')}
                    onUploaded={material => {
                      dispatch({ type: 'SET_UPLOADED', material });
                      setValue('pdf', material.path, { shouldValidate: true });
                    }}
                  />
                  {wizard.uploaded && (
                    <div className="flex items-center gap-3 rounded-[3px] border border-primary/25 bg-primary/5 p-4">
                      <Check className="size-4 text-primary" />
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium">{wizard.uploaded.name}</div>
                        <div className="mt-1 font-mono text-[10px] text-muted-foreground">{formatBytes(wizard.uploaded.size)} · {wizard.uploaded.sha256.slice(0, 16)}…</div>
                      </div>
                    </div>
                  )}
                </> : (
                  <Field label="题面 PDF" hint="相对于清单或受管理路径" error={errors.pdf?.message}>
                    <Input
                      className="font-mono text-xs"
                      {...register('pdf', {
                        onChange: event => {
                          lastManualPdfPathRef.current = (event.target as HTMLInputElement).value;
                        },
                      })}
                    />
                  </Field>
                )}
              </div>
              {errors.pdf && <p role="alert" className="text-xs text-danger">{errors.pdf.message}</p>}
              {!capabilities.features.contest_upload && <Note>当前 runner 尚未提供上传接口，因此保留本机路径模式。</Note>}
            </div>
          )}

          {wizard.step === 2 && (
            <div className="space-y-5">
              <Field label="判题后端">
                <Controller control={control} name="judge" render={({ field }) => (
                  <Select value={field.value} onValueChange={value => {
                    field.onChange(value);
                    dispatch({ type: 'JUDGE_CHANGED', judge: value, sourceJudge: normalizedSourceJudge });
                    clearErrors(['cfId', 'accountId', 'handle', 'pool', 'baseUrl', 'languages', 'problemMap']);
                    if (value !== 'local') {
                      const nextLanguages = sourceJudge?.kind === value && sourceJudge.languages ? sourceJudge.languages : defaultLanguagesFor(value, capabilities);
                      setValue('languages', JSON.stringify(nextLanguages));
                    }
                  }}>
                    {capabilities.judge_backends.map(backend => <SelectItem key={backend.kind} value={backend.kind}>{backend.label}</SelectItem>)}
                  </Select>
                )} />
              </Field>

              {values.judge === 'local'
                ? capabilities.features.judge_authoring
                  ? <LocalProblemEditor problems={wizard.problems} setProblems={setProblems} />
                  : <div className="space-y-4 border-l-2 border-primary/25 bg-muted/20 p-4"><Field label="答案 JSON" hint="相对于清单" error={errors.answers?.message}><Input className="font-mono text-xs" {...register('answers')} /></Field></div>
                : <div className="space-y-5 border-l-2 border-primary/25 bg-muted/20 p-4">
                    <div className="grid gap-4 sm:grid-cols-[1fr_auto] sm:items-end">
                      <Field label={values.judge === 'codeforces' ? 'Codeforces 赛事 ID' : `${judgeLabel} 赛事 ID`} error={errors.cfId?.message}>
                        <Input type={values.judge === 'codeforces' ? 'number' : 'text'} min="1" placeholder={values.judge === 'vjudge' ? '可留空，使用远端题号' : 'Contest ID'} {...register('cfId')} />
                      </Field>
                      <Button type="button" variant="secondary" loading={previewContest.isPending} disabled={!values.cfId.trim()} onClick={() => previewContest.mutate()}>
                        <CloudDownload className="size-3.5" />拉取赛事信息
                      </Button>
                    </div>

                    {values.judge === 'codeforces' && (
                      <Field label="赛事类型">
                        <Controller
                          control={control}
                          name="gym"
                          render={({ field }) => (
                            <Select value={field.value} onValueChange={field.onChange}>
                              <SelectItem value="contest">Codeforces Round</SelectItem>
                              <SelectItem value="gym">Codeforces Gym</SelectItem>
                            </Select>
                          )}
                        />
                      </Field>
                    )}

                    {values.judge === 'hydro' && (
                      <div className="grid gap-4 sm:grid-cols-2">
                        <Field label="Base URL" hint="必填" error={errors.baseUrl?.message}><Input className="font-mono text-xs" placeholder="https://hydro.ac" {...register('baseUrl')} /></Field>
                        <Field label="Hydro Domain"><Input placeholder="system" {...register('domain')} /></Field>
                      </div>
                    )}

                    <div className="space-y-3 rounded-[3px] border bg-card p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium">提交账号认证</span>
                        <Button type="button" variant="ghost" size="sm" asChild>
                          <Link to="/connections" search={{ tab: 'oj' }}><KeyRound className="size-3.5" />管理 OJ 账号</Link>
                        </Button>
                      </div>
                      <SegmentedTabs
                        id={`contest-auth-${initial?.path ?? 'new'}`}
                        panelIdPrefix={`contest-auth-panel-${initial?.path ?? 'new'}`}
                        size="sm"
                        value={values.authMode}
                        onValueChange={mode => {
                          setAuthTouched(true);
                          setValue('authMode', mode);
                          clearErrors(['accountId', 'pool', 'handle']);
                        }}
                        items={[
                          { value: 'account', label: '已登记 OJ 账号' },
                          { value: 'pool', label: '账号池' },
                          { value: 'env', label: '环境变量（兼容）' },
                        ]}
                      />
                      <div
                        id={`contest-auth-panel-${initial?.path ?? 'new'}-${values.authMode}`}
                        role="tabpanel"
                        aria-labelledby={`contest-auth-${initial?.path ?? 'new'}-tab-${values.authMode}`}
                      >
                        {values.authMode === 'account' && (
                          <div className="space-y-2">
                            <Field label="已登记 OJ 账号" error={errors.accountId?.message}>
                              <Select value={values.accountId || 'none'} onValueChange={value => { setAuthTouched(true); setValue('accountId', value === 'none' ? '' : value); clearErrors('accountId'); }}>
                                <SelectItem value="none">{platformAccounts.length ? '请选择 OJ 账号' : `尚未登记 ${judgeLabel} 账号`}</SelectItem>
                                {platformAccounts.map(account => (
                                  <SelectItem key={account.id} value={account.id}>
                                    {account.label} · {account.handle}{account.ready ? '' : '（未就绪）'}
                                  </SelectItem>
                                ))}
                              </Select>
                            </Field>
                            {platformAccounts.length === 0 && (
                              <p className="text-[11px] text-muted-foreground">
                                前往「连接与凭据 → OJ 账号池」登记账号，或切换到「账号池 / 环境变量（兼容）」。
                              </p>
                            )}
                          </div>
                        )}
                        {values.authMode === 'pool' && (
                          <Field label="账号池" hint="按分组独占租约调度" error={errors.pool?.message}>
                            <Input placeholder="default" {...register('pool', { onChange: () => setAuthTouched(true) })} />
                          </Field>
                        )}
                        {values.authMode === 'env' && (
                          <Field label="专用用户名（Handle）" hint="必填" error={errors.handle?.message}>
                            <Input placeholder="cf_handle" {...register('handle', { onChange: () => setAuthTouched(true) })} />
                          </Field>
                        )}
                      </div>
                    </div>

                    <RemoteProblemTable problems={wizard.problems} setProblems={setProblems} />

                    {showCfPointsNotice && (
                      <div className="space-y-2 border-l-2 border-warning bg-warning/5 px-3 py-2.5 text-xs">
                        <div className="flex items-center gap-2 font-medium text-warning">
                          <span>{effectiveCfPointsKnown === true ? '题目满分已核对' : '待核对满分'}</span>
                        </div>
                        <p className="text-muted-foreground">
                          {effectiveCfPointsKnown === true
                            ? '已确认全部题目满分；若再修改题号、远端映射或分值，需要重新确认。'
                            : '当前部分题目满分尚未与平台信息匹配，保存时将按「待核对满分」记录，避免占位分值误入加权排名。'}
                        </p>
                        <label className="flex items-center gap-2 text-foreground">
                          <input
                            type="checkbox"
                            checked={Boolean(currentCfWeightSig && wizard.confirmedWeightsSig === currentCfWeightSig)}
                            onChange={event => dispatch({ type: 'SET_CF_CONFIRMATION', confirmed: event.target.checked, currentSig: currentCfWeightSig })}
                          />
                          我已手工核对并确认全部题目满分
                        </label>
                      </div>
                    )}

                    {judgeBackend?.language_presets && judgeBackend.language_presets.length > 0 && (
                      <div className="space-y-2">
                        <div className="text-xs font-medium">允许语言</div>
                        <div className="flex flex-wrap gap-2">
                          {judgeBackend.language_presets.map(language => {
                            const remoteStr = String(language.remote_id);
                            const matchedKey = Object.keys(currentLangMap).includes(language.id)
                              ? language.id
                              : Object.entries(currentLangMap).find(([, val]) => String(val) === remoteStr)?.[0];
                            const enabled = Boolean(matchedKey);
                            return (
                              <button
                                key={language.id}
                                type="button"
                                aria-pressed={enabled}
                                onClick={() => {
                                  const mapping = stringRecord(values.languages);
                                  if (enabled) {
                                    delete mapping[language.id];
                                    if (matchedKey) delete mapping[matchedKey];
                                  } else {
                                    mapping[language.id] = language.remote_id;
                                  }
                                  setValue('languages', JSON.stringify(mapping));
                                  clearErrors('languages');
                                }}
                                className={enabled
                                  ? 'rounded-[2px] border border-primary bg-primary px-3 py-2 text-xs text-primary-foreground'
                                  : 'rounded-[2px] border bg-card px-3 py-2 text-xs text-muted-foreground hover:border-primary/40'}
                              >
                                {language.label}<span className="ml-1.5 font-mono text-[9px] opacity-65">{language.remote_id}</span>
                              </button>
                            );
                          })}
                        </div>
                        {customLangEntries.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                            <span>自定义语言：</span>
                            {customLangEntries.map(([key, val]) => (
                              <Badge key={key}>{key} → {val}</Badge>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {wizard.remotePreview && (
                      <div className="rounded-[3px] border bg-card p-3.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium">{wizard.remotePreview.preview.title}</span>
                          <Badge>{wizard.remotePreview.preview.status}</Badge>
                          <Badge>{wizard.remotePreview.preview.contest_ref}</Badge>
                        </div>
                        <div className="mt-2.5 flex flex-wrap gap-1.5">
                          {wizard.remotePreview.preview.problems.map(problem => (
                            <span key={problem.remote_id} className="border px-2 py-0.5 font-mono text-[10px]" title={problem.title}>
                              {problem.remote_id}{problem.max_points !== undefined ? ` · ${problem.max_points}` : ''}
                            </span>
                          ))}
                        </div>
                        {wizard.remotePreview.pdf_info && (
                          <p className="mt-2.5 font-mono text-[10px] text-muted-foreground">
                            PDF {wizard.remotePreview.pdf_info.page_count} 页 · 识别 {wizard.remotePreview.pdf_info.problem_ids.join(' / ') || '—'}
                          </p>
                        )}
                        {wizard.remotePreview.problem_map_suggestion && wizard.remotePreview.problem_map_suggestion.unmapped_local.length > 0 && (
                          <p className="mt-2 border-l-2 border-warning pl-2.5 text-xs text-warning">
                            未自动映射的本地题号（请在上方对照表中补充远端题号）：<span className="font-mono">{wizard.remotePreview.problem_map_suggestion.unmapped_local.join(', ')}</span>
                          </p>
                        )}
                      </div>
                    )}

                    <CollapsibleSection
                      title="高级：自定义语言与题号映射 JSON"
                      summary={values.baseUrl.trim() ? `镜像：${values.baseUrl.trim()}` : '镜像地址、语言与题号映射 JSON'}
                      open={advancedJsonOpen}
                      onOpenChange={setAdvancedJsonOpen}
                    >
                      <div className="space-y-4">
                        {values.judge !== 'hydro' && (
                          <Field label="Base URL" hint="自托管镜像时填写" error={errors.baseUrl?.message}>
                            <Input className="font-mono text-xs" placeholder="留空使用平台默认地址" {...register('baseUrl')} />
                          </Field>
                        )}
                        <Field label="语言映射 JSON" hint="本地语言 ID → 远端 ID" error={errors.languages?.message}>
                          <Input className="font-mono text-xs" {...register('languages')} />
                        </Field>
                        <Field label="题号映射 problem_map" hint="与上方对照表双向同步" error={errors.problemMap?.message}>
                          <Textarea
                            className="min-h-24"
                            value={values.problemMap}
                            onChange={event => handleProblemMapJsonChange(event.target.value)}
                          />
                        </Field>
                      </div>
                    </CollapsibleSection>
                  </div>}
            </div>
          )}

          {wizard.step === 3 && (
            <div className="space-y-6">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="比赛时限" hint="分钟，支持小数" error={errors.timeLimitMs?.message}>
                  <Input
                    type="number"
                    min={1000 / 60000}
                    max={480}
                    step="any"
                    value={timeLimitText}
                    onChange={event => {
                      const raw = event.target.value;
                      setTimeLimitText(raw);
                      const parsed = Number(raw);
                      setValue('timeLimitMs', raw.trim() && Number.isFinite(parsed) ? Math.round(parsed * 60000) : 0, { shouldValidate: true });
                    }}
                  />
                </Field>
                <Field label="最大提交次数" error={errors.maxSubmissions?.message}>
                  <Input type="number" min="1" max="1000" {...register('maxSubmissions', { valueAsNumber: true })} />
                </Field>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="协议预设">
                  <Controller control={control} name="protocolPreset" render={({ field }) => (
                    <Select value={field.value} onValueChange={field.onChange}>
                      <SelectItem value="auto">按赛时自动选择</SelectItem>
                      {capabilities.protocol_presets?.map(preset => <SelectItem key={preset.id} value={preset.id}>{preset.id} · {preset.max_turns} 轮</SelectItem>)}
                    </Select>
                  )} />
                </Field>
                <Field label="默认计分口径">
                  <Controller control={control} name="scoringMode" render={({ field }) => (
                    <Select value={field.value} onValueChange={field.onChange}>
                      <SelectItem value="auto">平台默认</SelectItem>
                      {['icpc', 'cf', 'ioi', 'last_ac'].map(mode => <SelectItem key={mode} value={mode}>{mode}</SelectItem>)}
                    </Select>
                  )} />
                </Field>
              </div>
              <dl className="grid grid-cols-[110px_1fr] gap-x-4 gap-y-3 border-y py-5 text-xs">
                <dt className="text-muted-foreground">Contest</dt><dd className="font-medium">{values.title || values.id || '—'} · v{values.dataVersion}</dd>
                <dt className="text-muted-foreground">保存位置</dt><dd className="break-all font-mono">{managedPathPreview}</dd>
                <dt className="text-muted-foreground">题面 PDF</dt><dd className="break-all font-mono">{values.pdf || '—'}</dd>
                <dt className="text-muted-foreground">判题方式</dt><dd>{judgeLabel} · {wizard.problems.length} 题</dd>
                <dt className="text-muted-foreground">赛规预算</dt><dd>{formatDuration(values.timeLimitMs, true)}（{values.timeLimitMs % 60000 === 0 ? `${values.timeLimitMs / 60000} 分钟` : `${Number((values.timeLimitMs / 60000).toFixed(2))} 分钟`}）· 最多 {values.maxSubmissions} 次提交</dd>
              </dl>
            </div>
          )}
        </AnimatedPanel>
      </div>

      {saved && <div className="mt-5"><SavedPath path={saved} /></div>}
    </form>
    {footerContainer ? createPortal(footerActions, footerContainer) : <div className="mt-7 border-t pt-5">{footerActions}</div>}
  </>;
}

export function ContestForm({
  initial,
  footerContainer,
  onCancel,
  onSaved,
}: {
  initial?: ContestItemResponse;
  footerContainer?: HTMLElement | null;
  onCancel?: () => void;
  onSaved?: (intent?: 'save' | 'batch') => Promise<void> | void;
}) {
  const capabilities = useCapabilities();
  if (capabilities.isLoading) return <div className="skeleton h-[480px] rounded-[3px] border bg-muted/30" />;
  if (capabilities.isError || !capabilities.data) return <Note>无法读取 Contest 能力描述：{(capabilities.error as Error)?.message ?? '未知错误'}</Note>;
  return <ContestManifestForm capabilities={capabilities.data} initial={initial} footerContainer={footerContainer} onCancel={onCancel} onSaved={onSaved} />;
}
