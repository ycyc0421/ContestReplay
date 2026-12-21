import { useEffect, useId, useMemo, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from '@tanstack/react-router';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { ContestItemResponse, RemoteJudgeAuth } from '@studio-api';
import { z } from 'zod';
import { motion, useReducedMotion } from 'motion/react';
import {
  AlertCircle,
  Check,
  CloudDownload,
  FileText,
  FileUp,
  KeyRound,
  Paperclip,
  Plus,
  Trash2,
  UploadCloud,
} from 'lucide-react';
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
import { AnimatedPanel, PANEL_TRANSITION } from '@/design-system/motion';
import { CollapsibleSection } from '@/design-system/collapsible-section';
import { SegmentedTabs } from '@/design-system/segmented-tabs';
import { SavedPath } from './saved-path';
import { useCapabilities, type StudioCapabilities } from './capabilities';
import { computeCodeforcesPointsKnown } from './cf-points';

type AuthMode = 'account' | 'pool' | 'env';

const ATTACHMENT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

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

export interface ContestSummary {
  id: string;
  title: string;
  judgeKind: string;
  judgeLabel: string;
  scoringMode: string;
  problemCount: number;
  dataVersion: number;
  managedPath: string;
  isEditing: boolean;
  isCloning: boolean;
}

type AttachmentDocument = {
  name?: string;
  path?: string;
  sha256?: string;
  redistribution?: 'allowed' | 'restricted' | 'unknown';
  kind?: string;
  [key: string]: unknown;
};

type ArtifactDocument = {
  path?: string;
  redistribution?: 'allowed' | 'restricted' | 'unknown';
  name?: string;
  size?: number;
  sha256?: string;
};

type JudgeDocument = {
  kind?: string;
  path?: string;
  sha256?: string;
  redistribution?: 'allowed' | 'restricted' | 'unknown';
  answers?: { path?: string; sha256?: string; redistribution?: 'allowed' | 'restricted' | 'unknown' };
  contest_id?: number | string;
  auth?: RemoteJudgeAuth;
  handle?: string;
  account_id?: string;
  pool?: string;
  base_url?: string;
  domain?: string;
  gym?: boolean;
  languages?: Record<string, string | number>;
  problem_map?: Record<string, string>;
  points_known?: boolean;
  settlement_ms?: number;
  live_contest?: boolean;
};

type ContestDocument = {
  contest_id?: string;
  data_version?: number;
  title?: string;
  source?: { name?: string; url?: string };
  statement?: ArtifactDocument;
  materials?: { entrypoint?: ArtifactDocument; attachments?: AttachmentDocument[] };
  rules?: { time_limit_ms?: number; max_submissions?: number; protocol_preset?: string; scoring_mode?: string };
  problems?: { id: string; max_points: number; remote_id?: string; points_verified?: boolean }[];
  judge?: JudgeDocument;
};

type LocalJudge = { problems?: { id: string; max_points?: number; accepted_answers?: string[] }[] };

function stringRecord(text: string): Record<string, string> {
  try {
    const value: unknown = JSON.parse(text || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, String(item)]));
  } catch {
    return {};
  }
}

function parsePlainRecord(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function defaultLanguagesFor(kind: string, capabilities: StudioCapabilities): Record<string, string> {
  const backend = capabilities.judge_backends.find(item => item.kind === kind);
  const firstPreset = backend?.language_presets?.[0];
  if (firstPreset) return { [firstPreset.id]: firstPreset.remote_id };
  return kind === 'codeforces' ? { cpp17: '54' } : { cpp17: 'cpp17' };
}

function deriveInitialAuth(
  seed?: ContestItemResponse,
  sourceJudge?: JudgeDocument,
): { authMode: AuthMode; accountId: string; pool: string; handle: string } {
  const canonical = sourceJudge?.auth ?? seed?.auth;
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

function SectionCard({
  index,
  title,
  badge,
  action,
  id,
  children,
}: {
  index: string;
  title: string;
  badge?: React.ReactNode;
  action?: React.ReactNode;
  id?: string;
  children: React.ReactNode;
}) {
  return (
    <section id={id} className="rounded-card border bg-card text-card-foreground">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-5 py-3.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="font-mono text-[10px] font-semibold tracking-[0.14em] text-muted-foreground">{index}</span>
          <h2 className="truncate text-sm font-semibold tracking-[-0.015em] text-foreground">{title}</h2>
          {badge}
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      <div className="space-y-4 p-5">{children}</div>
    </section>
  );
}

function MaterialUpload({
  contestId,
  hasExisting,
  onUploaded,
}: {
  contestId: string;
  hasExisting?: boolean;
  onUploaded: (material: MaterialArtifact) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const upload = useMutation({
    mutationFn: (file: File) => studioApi.uploadMaterial(file, contestId, 'entrypoint'),
    onSuccess: onUploaded,
    onError: (error: Error) => toast.error('题面上传失败', { description: error.message }),
  });
  const choose = (file?: File) => {
    if (!file) return;
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      toast.error('主题面必须是 PDF 文件');
      return;
    }
    if (!contestId.trim()) {
      toast.error('请先填写 Contest ID');
      return;
    }
    upload.mutate(file);
  };
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => input.current?.click()}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          input.current?.click();
        }
      }}
      onDragOver={event => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={event => {
        event.preventDefault();
        setDragging(false);
        choose(event.dataTransfer.files[0]);
      }}
      className={cn(
        'flex min-h-32 cursor-pointer flex-col items-center justify-center rounded-[3px] border border-dashed bg-muted/15 px-5 py-5 text-center transition-colors hover:border-primary/50 hover:bg-muted/35',
        dragging && 'border-primary bg-accent',
      )}
    >
      <input
        ref={input}
        type="file"
        accept="application/pdf,.pdf"
        className="hidden"
        onChange={event => {
          choose(event.target.files?.[0]);
          event.target.value = '';
        }}
      />
      {upload.isPending ? (
        <>
          <div className="mb-3 size-6 animate-spin border-2 border-primary/20 border-t-primary" />
          <p className="text-sm font-medium">正在上传并校验题面…</p>
        </>
      ) : (
        <>
          <UploadCloud className="mb-2.5 size-6 text-primary" strokeWidth={1.5} />
          <p className="text-sm font-medium">{hasExisting ? '拖入或点击选择新题面 PDF（替换当前）' : '拖入完整题面 PDF，或点击选择'}</p>
          <p className="mt-1.5 font-mono text-[10px] text-muted-foreground">PDF · 最大 40 MB · SHA-256 由服务端计算</p>
        </>
      )}
    </div>
  );
}

function AttachmentsManager({
  contestId,
  redistribution,
  canUpload,
  attachments,
  onChange,
}: {
  contestId: string;
  redistribution: 'allowed' | 'restricted' | 'unknown';
  canUpload: boolean;
  attachments: AttachmentDocument[];
  onChange: (next: AttachmentDocument[]) => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [addingPath, setAddingPath] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [draftPath, setDraftPath] = useState('');

  const uploadAttachment = useMutation({
    mutationFn: (file: File) => studioApi.uploadMaterial(file, contestId, 'attachment'),
    onSuccess: material => {
      if (material.name === 'problems.pdf') {
        toast.error('附件名不能为 problems.pdf');
        return;
      }
      if (attachments.some(item => item.name === material.name)) {
        toast.error(`附件 ${material.name} 已存在`);
        return;
      }
      onChange([
        ...attachments,
        {
          name: material.name,
          path: material.path,
          sha256: material.sha256,
          redistribution,
        },
      ]);
      toast.success('附件已上传', { description: material.name });
    },
    onError: (error: Error) => toast.error('附件上传失败', { description: error.message }),
  });

  const handleUploadFile = (file?: File) => {
    if (!file) return;
    if (!contestId.trim()) {
      toast.error('请先填写 Contest ID');
      return;
    }
    uploadAttachment.mutate(file);
  };

  const handleAddLocalPath = () => {
    const trimmedName = draftName.trim();
    const trimmedPath = draftPath.trim();
    if (!trimmedName || !ATTACHMENT_NAME_RE.test(trimmedName) || trimmedName === 'problems.pdf') {
      toast.error('请输入合法附件名称（字母/数字开头，不可为 problems.pdf）');
      return;
    }
    if (!trimmedPath) {
      toast.error('请输入附件本机路径');
      return;
    }
    if (attachments.some(item => item.name === trimmedName)) {
      toast.error(`附件 ${trimmedName} 已存在`);
      return;
    }
    onChange([...attachments, { name: trimmedName, path: trimmedPath, redistribution }]);
    setDraftName('');
    setDraftPath('');
    setAddingPath(false);
  };

  return (
    <div className="space-y-2.5 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Paperclip className="size-3.5 text-muted-foreground" />
          <span>补充附件</span>
          <span className="font-mono text-[10px] text-muted-foreground">({attachments.length})</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {canUpload && (
            <>
              <input
                ref={fileInput}
                type="file"
                className="hidden"
                onChange={event => {
                  handleUploadFile(event.target.files?.[0]);
                  event.target.value = '';
                }}
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                loading={uploadAttachment.isPending}
                onClick={() => fileInput.current?.click()}
              >
                <FileUp className="size-3.5" />上传附件
              </Button>
            </>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setAddingPath(open => !open)}
          >
            <Plus className="size-3.5" />引用路径
          </Button>
        </div>
      </div>

      {addingPath && (
        <div className="grid gap-2.5 rounded-[3px] border bg-muted/20 p-3 sm:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)_auto] sm:items-end">
          <Field label="附件名称">
            <Input
              aria-label="附件名称"
              className="h-9 font-mono text-xs"
              placeholder="samples.zip"
              value={draftName}
              onChange={event => setDraftName(event.target.value)}
            />
          </Field>
          <Field label="附件路径">
            <Input
              aria-label="附件路径"
              className="h-9 font-mono text-xs"
              placeholder="contests/demo/samples.zip"
              value={draftPath}
              onChange={event => setDraftPath(event.target.value)}
            />
          </Field>
          <Button type="button" variant="secondary" size="sm" className="h-9" onClick={handleAddLocalPath}>
            添加
          </Button>
        </div>
      )}

      {attachments.length > 0 ? (
        <div className="divide-y rounded-[3px] border bg-muted/10">
          {attachments.map((att, index) => (
            <div key={`${att.name ?? att.path ?? index}-${index}`} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="truncate font-mono text-xs font-medium text-foreground">{att.name || '未命名附件'}</div>
                  <div className="truncate font-mono text-[10px] text-muted-foreground">{att.path}</div>
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`删除附件 ${att.name ?? index + 1}`}
                onClick={() => {
                  if (att.path?.startsWith('managed/')) {
                    void studioApi.deleteMaterial(att.path).catch(() => {});
                  }
                  onChange(attachments.filter((_, current) => current !== index));
                }}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-[11px] leading-5 text-muted-foreground">
          可选：附加样例数据、交互器头文件或补充说明（不包含判题答案；单次最多 32 个附件、总计 32 MB）。
        </p>
      )}
    </div>
  );
}

function LocalProblemEditor({
  problems,
  setProblems,
}: {
  problems: ProblemDraft[];
  setProblems: (problems: ProblemDraft[]) => void;
}) {
  const update = (index: number, patch: Partial<ProblemDraft>) =>
    setProblems(problems.map((problem, i) => (i === index ? { ...problem, ...patch } : problem)));
  return (
    <div className="space-y-3">
      <div className="rounded-[3px] border bg-card">
        <div className="grid grid-cols-[minmax(0,1fr)_88px_36px] gap-2 border-b bg-muted/35 px-3 py-2 text-xs font-medium text-muted-foreground xl:grid-cols-[84px_80px_minmax(0,1fr)_36px] xl:gap-2.5">
          <span>题号</span>
          <span>满分</span>
          <span className="hidden xl:inline">可接受答案（每行一个）</span>
          <span />
        </div>
        <div className="divide-y">
          {problems.map((problem, index) => (
            <div
              key={index}
              className="grid gap-2.5 px-3 py-3 xl:grid-cols-[84px_80px_minmax(0,1fr)_36px] xl:items-start"
            >
              <div className="grid grid-cols-[minmax(0,1fr)_88px_36px] items-center gap-2 xl:contents">
                <Input
                  aria-label={`题目 ${index + 1} 题号`}
                  className="h-9 font-mono text-xs"
                  placeholder="题号"
                  value={problem.id}
                  onChange={event => update(index, { id: event.target.value })}
                />
                <Input
                  aria-label={`题目 ${index + 1} 满分`}
                  className="h-9 font-mono text-xs"
                  type="number"
                  min="1"
                  value={problem.maxPoints}
                  onChange={event => update(index, { maxPoints: Number(event.target.value) })}
                />
                <div className="xl:order-4">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`删除题目 ${index + 1}`}
                    disabled={problems.length === 1}
                    onClick={() => setProblems(problems.filter((_, i) => i !== index))}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </div>
              <div className="space-y-1 xl:order-3">
                <div className="text-[11px] text-muted-foreground xl:hidden">可接受答案（每行一个）</div>
                <Textarea
                  aria-label={`题目 ${index + 1} 可接受答案`}
                  className="min-h-16 font-mono text-xs"
                  value={problem.answers}
                  onChange={event => update(index, { answers: event.target.value })}
                  placeholder={'3\nthree'}
                />
              </div>
            </div>
          ))}
        </div>
      </div>
      <p className="text-[11px] leading-5 text-muted-foreground">去除提交答案首尾空白后精确匹配，命中任一答案即得分。</p>
    </div>
  );
}

function RemoteProblemTable({
  problems,
  setProblems,
}: {
  problems: ProblemDraft[];
  setProblems: (problems: ProblemDraft[]) => void;
}) {
  const update = (index: number, patch: Partial<ProblemDraft>) =>
    setProblems(problems.map((problem, current) => (current === index ? { ...problem, ...patch } : problem)));
  return (
    <div className="space-y-3">
      <div className="rounded-[3px] border bg-card">
        <div className="grid grid-cols-[minmax(68px,0.85fr)_minmax(84px,1.15fr)_76px_32px] gap-2 border-b bg-muted/35 px-3 py-2 text-xs font-medium text-muted-foreground">
          <span>PDF 题号</span>
          <span>远端题号</span>
          <span>满分</span>
          <span />
        </div>
        <div className="divide-y">
          {problems.map((problem, index) => (
            <div
              key={index}
              className="grid grid-cols-[minmax(68px,0.85fr)_minmax(84px,1.15fr)_76px_32px] items-center gap-2 px-3 py-2.5"
            >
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
      <p className="text-[11px] leading-5 text-muted-foreground">
        远端题号留空时默认与 PDF 题号一致；点击左侧「拉取赛事信息」可自动填充题号与满分建议。
      </p>
    </div>
  );
}

const FIELD_LABELS: Partial<Record<keyof Values, string>> = {
  id: 'Contest ID',
  title: '赛事标题',
  dataVersion: '数据版本',
  sourceName: '来源名称',
  sourceUrl: '来源 URL',
  pdf: '题面 PDF',
  answers: '答案 JSON',
  cfId: '远端赛事 ID',
  accountId: '已登记 OJ 账号',
  pool: '账号池',
  handle: '专用用户名（Handle）',
  baseUrl: 'Base URL',
  languages: '语言映射 JSON',
  problemMap: '题号映射 problem_map',
  timeLimitMs: '比赛时限',
  maxSubmissions: '最大提交次数',
};

function isManagedMaterialPath(rawPath: string | undefined): boolean {
  if (!rawPath) return false;
  const normalized = rawPath.replace(/\\/g, '/').trim();
  return normalized.startsWith('managed/') || /(?:^|\/)\.materials\/[^/]+\/(?:entrypoint|attachment)\/[^/]+$/.test(normalized);
}

export function rebaseClonedPath(rawPath: string, sourceManifestPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return rawPath;
  const normalizedRaw = trimmed.replace(/\\/g, '/');
  if (
    normalizedRaw.startsWith('managed/') ||
    normalizedRaw.startsWith('/') ||
    /^[A-Za-z]:\//.test(normalizedRaw)
  ) {
    return trimmed;
  }
  const normalizedManifest = sourceManifestPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const lastSlash = normalizedManifest.lastIndexOf('/');
  const sourceDir = lastSlash >= 0 ? normalizedManifest.slice(0, lastSlash) : '';
  const rawParts = normalizedRaw.split('/').filter(Boolean);
  if (rawParts.includes('.materials')) return trimmed;
  if (sourceDir && (normalizedRaw === sourceDir || normalizedRaw.startsWith(`${sourceDir}/`))) {
    return normalizedRaw;
  }
  const baseParts = sourceDir ? sourceDir.split('/').filter(Boolean) : [];
  const stack = [...baseParts];
  for (const part of rawParts) {
    if (part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return trimmed;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  if (stack.length === 0 || stack.includes('.materials')) return trimmed;
  return stack.join('/');
}

function ContestManifestForm({
  capabilities,
  initial,
  cloneSource,
  headerActionsContainer,
  footerContainer,
  onCancel,
  onSaved,
  onSummaryChange,
  onDirtyChange,
}: {
  capabilities: StudioCapabilities;
  initial?: ContestItemResponse;
  cloneSource?: ContestItemResponse;
  headerActionsContainer?: HTMLElement | null;
  footerContainer?: HTMLElement | null;
  onCancel?: () => void;
  onSaved?: (intent?: 'save' | 'batch') => Promise<void> | void;
  onSummaryChange?: (summary: ContestSummary) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const formId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const reduced = useReducedMotion();
  const [saved, setSaved] = useState<string>();
  const [advancedJsonOpen, setAdvancedJsonOpen] = useState(false);
  const [problemError, setProblemError] = useState<string>();
  const navigate = useNavigate();
  const intent = useRef<'save' | 'batch'>('save');

  const seed = initial ?? cloneSource;
  const isEditing = Boolean(initial);
  const isCloning = Boolean(!initial && cloneSource);
  const source = seed?.document as ContestDocument | undefined;
  const sourceEntrypoint = source?.materials?.entrypoint ?? source?.statement;
  const rawJudge = source?.judge;
  const sourceJudge: JudgeDocument | undefined = rawJudge?.kind
    ? rawJudge
    : rawJudge?.path
      ? {
          kind: 'local',
          answers: {
            path: rawJudge.path,
            ...(rawJudge.sha256 ? { sha256: rawJudge.sha256 } : {}),
            ...(rawJudge.redistribution ? { redistribution: rawJudge.redistribution } : {}),
          },
        }
      : undefined;
  const localJudge = seed?.judge as LocalJudge | undefined;
  const initialTimeLimitMs = source?.rules?.time_limit_ms ?? 900000;
  const [timeLimitText, setTimeLimitText] = useState(() => String(Number((initialTimeLimitMs / 60000).toFixed(4))));

  const initialPdfPath = isCloning && cloneSource && sourceEntrypoint?.path
    ? rebaseClonedPath(sourceEntrypoint.path, cloneSource.path)
    : (sourceEntrypoint?.path ?? 'problems.pdf');
  const [attachments, setAttachments] = useState<AttachmentDocument[]>(() =>
    Array.isArray(source?.materials?.attachments)
      ? source.materials.attachments.map(att =>
          isCloning && cloneSource && att.path
            ? { ...att, path: rebaseClonedPath(att.path, cloneSource.path) }
            : { ...att },
        )
      : [],
  );

  const initialProblemDrafts: ProblemDraft[] = source?.problems?.length
    ? source.problems.map(problem => ({
        id: problem.id,
        remoteId: problem.remote_id ?? sourceJudge?.problem_map?.[problem.id] ?? '',
        maxPoints: problem.max_points,
        ...(problem.points_verified !== undefined ? { pointsVerified: problem.points_verified } : {}),
        answers: (localJudge?.problems?.find(item => item.id === problem.id)?.accepted_answers ?? []).join('\n'),
      }))
    : localJudge?.problems?.length
      ? localJudge.problems.map(problem => ({
          id: problem.id,
          remoteId: '',
          maxPoints: problem.max_points ?? 1,
          answers: (problem.accepted_answers ?? []).join('\n'),
        }))
      : [{ id: '1', remoteId: '', maxPoints: 1, answers: '' }];

  const initialJudgeKind = sourceJudge?.kind ?? 'local';
  const initialAuth = deriveInitialAuth(seed, sourceJudge);
  const initialProblemMap = problemMapFromDrafts(initialProblemDrafts);
  const sourceEffectivePointsKnown = seed?.points_known ?? sourceJudge?.points_known;
  const hasLegacyFlatAuth = Boolean(
    initial &&
    sourceJudge &&
    !sourceJudge.auth &&
    Boolean(sourceJudge.handle),
  );
  const [authTouched, setAuthTouched] = useState(false);
  const lastManualPdfPathRef = useRef(initialPdfPath);

  const [wizard, dispatch] = useReducer(contestWizardReducer, {
    step: 0,
    maxStep: 3,
    materialMode: seed ? 'path' : capabilities.features.contest_upload ? 'upload' : 'path',
    uploaded: sourceEntrypoint?.name && sourceEntrypoint.path && sourceEntrypoint.size && sourceEntrypoint.sha256
      ? {
          path: initialPdfPath,
          name: sourceEntrypoint.name,
          size: sourceEntrypoint.size,
          sha256: sourceEntrypoint.sha256,
          kind: 'entrypoint',
        }
      : undefined,
    problems: initialProblemDrafts,
    remotePreview: undefined,
    confirmedWeightsSig: undefined,
    cfNoticeSticky: initialJudgeKind === 'codeforces' && sourceEffectivePointsKnown === false,
  });

  const {
    register,
    control,
    handleSubmit,
    watch,
    setValue,
    getValues,
    setError,
    clearErrors,
    formState: { errors, isSubmitting, isDirty: formIsDirty },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: {
      file: initial?.path ?? '',
      id: isCloning && source?.contest_id ? `${source.contest_id}-copy` : (source?.contest_id ?? ''),
      dataVersion: isCloning ? 1 : (source?.data_version ?? 1),
      title: isCloning && (source?.title || source?.contest_id)
        ? `${source.title || source.contest_id} (Copy)`
        : (source?.title ?? ''),
      sourceName: source?.source?.name ?? 'Local',
      sourceUrl: source?.source?.url ?? '',
      protocolPreset: source?.rules?.protocol_preset ?? 'auto',
      scoringMode: source?.rules?.scoring_mode ?? 'auto',
      redistribution: sourceEntrypoint?.redistribution ?? 'unknown',
      pdf: initialPdfPath,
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
  const saveGenRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewGenRef.current += 1;
      saveGenRef.current += 1;
    };
  }, []);

  const managedPathPreview = initial?.path || `contests/${values.id.trim() || '<id>'}/contest.json`;

  useEffect(() => {
    onSummaryChange?.({
      id: values.id.trim(),
      title: values.title.trim() || values.id.trim(),
      judgeKind: values.judge,
      judgeLabel,
      scoringMode: values.scoringMode,
      problemCount: wizard.problems.length,
      dataVersion: Number.isFinite(values.dataVersion) ? values.dataVersion : 1,
      managedPath: managedPathPreview,
      isEditing,
      isCloning,
    });
  }, [
    onSummaryChange,
    values.id,
    values.title,
    values.judge,
    judgeLabel,
    values.scoringMode,
    wizard.problems.length,
    values.dataVersion,
    managedPathPreview,
    isEditing,
    isCloning,
  ]);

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
    setProblemError(undefined);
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
      setProblemError(undefined);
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

  const initialProblemsSnapshotRef = useRef(() => JSON.stringify(initialProblemDrafts));
  const initialProblemsJson = useMemo(() => initialProblemsSnapshotRef.current(), []);
  const initialAttachmentsJson = useMemo(
    () => JSON.stringify(Array.isArray(source?.materials?.attachments) ? source.materials.attachments : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const initialUploadedPath = useMemo(() => sourceEntrypoint?.path, []); // eslint-disable-line react-hooks/exhaustive-deps

  const hasUnsavedChanges = useMemo(
    () =>
      !saved &&
      (formIsDirty ||
        JSON.stringify(wizard.problems) !== initialProblemsJson ||
        JSON.stringify(attachments) !== initialAttachmentsJson ||
        Boolean(wizard.uploaded && wizard.uploaded.path !== initialUploadedPath)),
    [saved, formIsDirty, wizard.problems, initialProblemsJson, attachments, initialAttachmentsJson, wizard.uploaded, initialUploadedPath],
  );

  useEffect(() => {
    onDirtyChange?.(hasUnsavedChanges);
  }, [onDirtyChange, hasUnsavedChanges]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  const jumpToField = (target: string) => {
    const needsAdvanced =
      target === 'languages' ||
      target === 'problemMap' ||
      (target === 'baseUrl' && getValues('judge') !== 'hydro');
    if (needsAdvanced) {
      setAdvancedJsonOpen(true);
    }
    const focusTarget = () => {
      const root = formRef.current;
      if (!root) return;
      const el =
        (target === 'problems'
          ? root.querySelector<HTMLElement>('#contest-section-problems input, #contest-section-problems textarea, #contest-section-problems')
          : root.querySelector<HTMLElement>(`[name="${target}"]`)) ??
        root.querySelector<HTMLElement>(`#contest-field-${target}`);
      if (!el) return;
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
      }
      const focusable = el.matches('input:not([type="hidden"]):not([type="file"]), textarea, select, button, [tabindex]:not([tabindex="-1"])')
        ? el
        : el.querySelector<HTMLElement>(
            'input:not([type="hidden"]):not([type="file"]), textarea, select, button, [role="combobox"], [role="button"][tabindex="0"], [tabindex]:not([tabindex="-1"])',
          ) ?? el;
      if (typeof focusable.focus === 'function') focusable.focus();
    };
    requestAnimationFrame(() => {
      if (needsAdvanced) {
        requestAnimationFrame(focusTarget);
      } else {
        focusTarget();
      }
    });
  };

  const validateContestDetails = (form: Values): { ok: true } | { ok: false; focusField: string } => {
    setProblemError(undefined);
    if (wizard.materialMode === 'upload' && (!wizard.uploaded || wizard.uploaded.path !== form.pdf)) {
      setError('pdf', { message: '请先上传题面 PDF' });
      toast.error('请先上传题面 PDF');
      return { ok: false, focusField: 'pdf' };
    }
    if (form.judge === 'local' && !capabilities.features.judge_authoring && !form.answers.trim()) {
      setError('answers', { message: '请输入答案 JSON 路径' });
      return { ok: false, focusField: 'answers' };
    }
    if (form.judge === 'local' && capabilities.features.judge_authoring) {
      const trimmedIds = wizard.problems.map(problem => problem.id.trim());
      if (
        !wizard.problems.length ||
        wizard.problems.some(
          problem => !problem.id.trim() || !Number.isSafeInteger(problem.maxPoints) || problem.maxPoints < 1 || !problem.answers.trim(),
        ) ||
        new Set(trimmedIds).size !== trimmedIds.length
      ) {
        const message = '请完整填写不重复的题号、正整数分值和至少一个答案';
        setProblemError(message);
        toast.error(message);
        return { ok: false, focusField: 'problems' };
      }
    }
    if (form.judge !== 'local') {
      if (form.judge === 'codeforces' && (!Number.isSafeInteger(Number(form.cfId)) || Number(form.cfId) < 1)) {
        setError('cfId', { message: '请输入有效赛事 ID' });
        return { ok: false, focusField: 'cfId' };
      }
      if (form.judge === 'codeforces') {
        if (form.authMode === 'account' && !form.accountId) {
          setError('accountId', { message: '请选择已登记的 Codeforces 账号，或切换认证模式' });
          return { ok: false, focusField: 'accountId' };
        }
        if (form.authMode === 'pool' && !form.pool.trim()) {
          setError('pool', { message: '请填写账号池名称' });
          return { ok: false, focusField: 'pool' };
        }
      }
      if (form.authMode === 'env' && !form.handle.trim()) {
        setError('handle', { message: '环境变量模式下请填写专用用户名（Handle）' });
        return { ok: false, focusField: 'handle' };
      }
      if (form.judge === 'hydro' && !form.baseUrl.trim()) {
        setError('baseUrl', { message: 'Hydro 判题必须填写 Base URL' });
        return { ok: false, focusField: 'baseUrl' };
      }
      const trimmedIds = wizard.problems.map(problem => problem.id.trim());
      if (
        !wizard.problems.length ||
        wizard.problems.some(problem => !problem.id.trim() || !Number.isSafeInteger(problem.maxPoints) || problem.maxPoints < 1) ||
        new Set(trimmedIds).size !== trimmedIds.length
      ) {
        const message = '请完整填写不重复的 PDF 题号与正整数满分';
        setProblemError(message);
        toast.error(message);
        return { ok: false, focusField: 'problems' };
      }
      const parsedLanguages = parsePlainRecord(form.languages);
      if (!parsedLanguages || !Object.keys(parsedLanguages).length) {
        setError('languages', { message: '请至少选择一项语言预设或填写有效语言映射 JSON' });
        setAdvancedJsonOpen(true);
        return { ok: false, focusField: 'languages' };
      }
      const parsedProblemMap = parsePlainRecord(form.problemMap);
      if (!parsedProblemMap) {
        setError('problemMap', { message: '题号映射不是有效 JSON 对象' });
        setAdvancedJsonOpen(true);
        return { ok: false, focusField: 'problemMap' };
      }
      const idSet = new Set(trimmedIds);
      if (Object.keys(parsedProblemMap).some(key => !idSet.has(key))) {
        setError('problemMap', { message: '题号映射包含不在题目表中的题号' });
        setAdvancedJsonOpen(true);
        return { ok: false, focusField: 'problemMap' };
      }
    }
    return { ok: true };
  };

  const submit = handleSubmit(
    async form => {
      const check = validateContestDetails(form);
      if (!check.ok) {
        jumpToField(check.focusField);
        return;
      }
      const gen = ++saveGenRef.current;
      try {
        const sourceInfo = { name: form.sourceName, ...(form.sourceUrl.trim() ? { url: form.sourceUrl } : {}) };
        const materials = {
          entrypoint: {
            ...(sourceEntrypoint?.path === form.pdf ? sourceEntrypoint : {}),
            kind: 'pdf',
            path: form.pdf,
            redistribution: form.redistribution,
            ...(wizard.uploaded?.path === form.pdf
              ? { name: wizard.uploaded.name, size: wizard.uploaded.size, sha256: wizard.uploaded.sha256 }
              : {}),
          },
          ...(initial || attachments.length > 0 ? { attachments } : {}),
        };
        const rules = {
          time_limit_ms: form.timeLimitMs,
          max_submissions: form.maxSubmissions,
          ...(form.protocolPreset !== 'auto' ? { protocol_preset: form.protocolPreset } : {}),
          ...(form.scoringMode !== 'auto' ? { scoring_mode: form.scoringMode } : {}),
        };
        const normalizedLanguages = form.judge !== 'local'
          ? Object.fromEntries(
              Object.entries(parsePlainRecord(form.languages) ?? {}).map(([key, value]) => [
                key,
                form.judge === 'codeforces' ? value : String(value),
              ]),
            )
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

        const remote = form.judge !== 'local'
          ? {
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
            }
          : undefined;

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

        const document = remote
          ? {
              kind: 'contestreplay.dev/contest',
              schema_version: 2,
              contest_id: form.id,
              data_version: form.dataVersion,
              title: form.title || form.id,
              source: sourceInfo,
              materials,
              rules,
              problems: explicitProblems,
              judge: remote,
            }
          : (() => {
              const currentProblems = wizard.problems.map(problem => ({
                id: problem.id.trim(),
                max_points: problem.maxPoints,
                accepted_answers: problem.answers.split(/\r?\n/).map(answer => answer.trim()).filter(Boolean),
              }));
              const originalProblems = initialProblemDrafts.map(problem => ({
                id: problem.id.trim(),
                max_points: problem.maxPoints,
                accepted_answers: problem.answers.split(/\r?\n/).map(answer => answer.trim()).filter(Boolean),
              }));
              const unchanged = Boolean(
                initial &&
                sourceJudge?.kind === 'local' &&
                JSON.stringify(currentProblems) === JSON.stringify(originalProblems),
              );
              return {
                kind: 'contestreplay.dev/contest',
                schema_version: 2,
                contest_id: form.id,
                data_version: form.dataVersion,
                title: form.title || form.id,
                source: sourceInfo,
                materials,
                rules,
                problems: unchanged && source?.problems ? source.problems : explicitProblems,
                judge: unchanged ? sourceJudge : { kind: 'local', problems: currentProblems },
              };
            })();

        const fallbackFile = form.file.trim() || `contests/${form.id}/contest.json`;
        const result = initial
          ? await studioApi.updateContest(initial.path, document)
          : capabilities.features.contest_authoring
            ? await studioApi.saveContestDocument(document, form.file.trim() || undefined, cloneSource?.path)
            : remote
              ? await studioApi.importCodeforces(fallbackFile, {
                  id: form.id,
                  pdf: form.pdf,
                  contest: Number(form.cfId),
                  handle: form.handle,
                  languages: JSON.parse(form.languages),
                })
              : await studioApi.saveContest(fallbackFile, {
                  schema_version: 2,
                  contest_id: form.id,
                  data_version: form.dataVersion,
                  title: form.title || form.id,
                  source: sourceInfo,
                  materials,
                  rules,
                  judge: { kind: 'local', answers: { path: form.answers } },
                });

        if (!mountedRef.current || saveGenRef.current !== gen) return;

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
        if (!mountedRef.current || saveGenRef.current !== gen) return;
        let firstErrorField: string | undefined;
        const markField = (field: string) => {
          if (!firstErrorField) firstErrorField = field;
        };
        if (error instanceof ApiError) {
          for (const issue of error.issues) {
            const joined = issue.path.join('.');
            if (joined === 'document.judge.contest_id' || joined === 'judge.contest_id') {
              setError('cfId', { message: issue.message });
              markField('cfId');
            } else if (joined === 'document.contest_id' || joined === 'contest_id') {
              setError('id', { message: issue.message });
              markField('id');
            } else if (joined === 'document.title' || joined === 'title') {
              setError('title', { message: issue.message });
              markField('title');
            } else if (joined === 'document.data_version' || joined === 'data_version') {
              setError('dataVersion', { message: issue.message });
              markField('dataVersion');
            } else if (joined === 'file' || joined === 'path') {
              setError('file', { message: issue.message });
              markField('file');
            } else if (joined.includes('materials') || joined.includes('entrypoint')) {
              setError('pdf', { message: issue.message });
              markField('pdf');
            } else if (joined.includes('base_url')) {
              setError('baseUrl', { message: issue.message });
              if (getValues('judge') !== 'hydro') setAdvancedJsonOpen(true);
              markField('baseUrl');
            } else if (joined.includes('languages')) {
              setError('languages', { message: issue.message });
              setAdvancedJsonOpen(true);
              markField('languages');
            } else if (joined.includes('problem_map')) {
              setError('problemMap', { message: issue.message });
              setAdvancedJsonOpen(true);
              markField('problemMap');
            } else if (joined.includes('account_id')) {
              setError('accountId', { message: issue.message });
              markField('accountId');
            } else if (joined.includes('pool')) {
              setError('pool', { message: issue.message });
              markField('pool');
            } else if (joined.includes('handle') || joined.includes('auth')) {
              const target = values.authMode === 'account' ? 'accountId' : values.authMode === 'pool' ? 'pool' : 'handle';
              setError(target, { message: issue.message });
              markField(target);
            } else if (joined.includes('judge.answers')) {
              setError('answers', { message: issue.message });
              markField('answers');
            } else if (joined.includes('time_limit_ms')) {
              setError('timeLimitMs', { message: issue.message });
              markField('timeLimitMs');
            } else if (joined.includes('max_submissions')) {
              setError('maxSubmissions', { message: issue.message });
              markField('maxSubmissions');
            } else if (joined.includes('problems')) {
              setProblemError(issue.message);
              markField('problems');
            }
          }
          if (firstErrorField) jumpToField(firstErrorField);
        }
        toast.error('无法保存 Contest', { description: (error as Error).message });
      }
    },
    fieldErrors => {
      const firstKey = Object.keys(fieldErrors)[0];
      if (firstKey) jumpToField(firstKey);
    },
  );

  const changeMaterialMode = (mode: 'upload' | 'path') => {
    if (wizard.materialMode === 'path' && values.pdf.trim()) {
      lastManualPdfPathRef.current = values.pdf;
    }
    dispatch({ type: 'SET_MATERIAL_MODE', mode });
    setValue(
      'pdf',
      mode === 'upload' ? wizard.uploaded?.path ?? '' : lastManualPdfPathRef.current || initialPdfPath || 'problems.pdf',
      { shouldValidate: true },
    );
  };

  const currentLangMap = stringRecord(values.languages);
  const presetIds = new Set((judgeBackend?.language_presets ?? []).map(p => p.id));
  const presetRemoteIds = new Set((judgeBackend?.language_presets ?? []).map(p => String(p.remote_id)));
  const customLangEntries = Object.entries(currentLangMap).filter(
    ([key, val]) => !presetIds.has(key) && !presetRemoteIds.has(String(val)),
  );

  const totalPoints = useMemo(
    () => wizard.problems.reduce((sum, item) => sum + (Number.isFinite(item.maxPoints) ? item.maxPoints : 0), 0),
    [wizard.problems],
  );

  const activeErrorItems = useMemo(() => {
    const items: Array<{ field: string; label: string; message: string }> = [];
    for (const [key, err] of Object.entries(errors)) {
      if (err?.message) {
        items.push({
          field: key,
          label: FIELD_LABELS[key as keyof Values] ?? key,
          message: String(err.message),
        });
      }
    }
    if (problemError) {
      items.push({ field: 'problems', label: '题目对照表', message: problemError });
    }
    return items;
  }, [errors, problemError]);

  const missingHints = useMemo(() => {
    const hints: Array<{ field: string; label: string }> = [];
    if (!values.id.trim()) hints.push({ field: 'id', label: '待填 Contest ID' });
    if (wizard.materialMode === 'upload') {
      if (!wizard.uploaded || wizard.uploaded.path !== values.pdf) hints.push({ field: 'pdf', label: '待上传题面 PDF' });
    } else if (!values.pdf.trim()) {
      hints.push({ field: 'pdf', label: '待填题面 PDF 路径' });
    }
    if (values.judge === 'codeforces' && (!Number.isSafeInteger(Number(values.cfId)) || Number(values.cfId) < 1)) {
      hints.push({ field: 'cfId', label: '待填 CF 赛事 ID' });
    }
    if (values.judge === 'hydro' && !values.baseUrl.trim()) {
      hints.push({ field: 'baseUrl', label: '待填 Hydro Base URL' });
    }
    if (values.judge !== 'local' && values.authMode === 'env' && !values.handle.trim()) {
      hints.push({ field: 'handle', label: '待填 Handle' });
    }
    if (values.judge === 'codeforces' && values.authMode === 'account' && !values.accountId) {
      hints.push({ field: 'accountId', label: '待选 OJ 账号' });
    }
    if (values.judge === 'codeforces' && values.authMode === 'pool' && !values.pool.trim()) {
      hints.push({ field: 'pool', label: '待填账号池' });
    }
    if (
      values.judge === 'local' &&
      capabilities.features.judge_authoring &&
      wizard.problems.some(p => !p.id.trim() || !p.answers.trim())
    ) {
      hints.push({ field: 'problems', label: '待完善题目答案' });
    }
    return hints;
  }, [
    values.id,
    values.pdf,
    values.judge,
    values.cfId,
    values.baseUrl,
    values.authMode,
    values.handle,
    values.accountId,
    values.pool,
    wizard.materialMode,
    wizard.uploaded,
    wizard.problems,
    capabilities.features.judge_authoring,
  ]);

  const actionButtons = (
    <div className="flex flex-wrap items-center gap-2">
      {!headerActionsContainer && onCancel && (
        <Button type="button" variant="ghost" onClick={onCancel}>
          取消
        </Button>
      )}
      {isEditing ? (
        <>
          <Button
            type="submit"
            form={formId}
            variant="secondary"
            loading={isSubmitting && intent.current === 'batch'}
            disabled={isSubmitting}
            onClick={() => {
              intent.current = 'batch';
            }}
          >
            保存并加入新批次
          </Button>
          <Button
            type="submit"
            form={formId}
            loading={isSubmitting && intent.current === 'save'}
            disabled={isSubmitting}
            onClick={() => {
              intent.current = 'save';
            }}
          >
            保存修改
          </Button>
        </>
      ) : (
        <>
          <Button
            type="submit"
            form={formId}
            variant="secondary"
            loading={isSubmitting && intent.current === 'save'}
            disabled={isSubmitting}
            onClick={() => {
              intent.current = 'save';
            }}
          >
            仅保存
          </Button>
          <Button
            type="submit"
            form={formId}
            loading={isSubmitting && intent.current === 'batch'}
            disabled={isSubmitting}
            onClick={() => {
              intent.current = 'batch';
            }}
          >
            保存并加入批次
          </Button>
        </>
      )}
    </div>
  );

  const actionPortalTarget = headerActionsContainer ?? footerContainer;

  const colLeftMotion = reduced
    ? {}
    : { initial: { opacity: 0, y: 6 }, animate: { opacity: 1, y: 0 }, transition: PANEL_TRANSITION };
  const colRightMotion = reduced
    ? {}
    : { initial: { opacity: 0, y: 6 }, animate: { opacity: 1, y: 0 }, transition: { ...PANEL_TRANSITION, delay: 0.045 } };

  return (
    <>
      <form
        ref={formRef}
        id={formId}
        onSubmit={event => {
          void submit(event);
        }}
        className="space-y-6"
      >
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-start">
          {/* LEFT COLUMN: 赛事与判题设置 */}
          <motion.div {...colLeftMotion} className="space-y-6 lg:col-span-6">
            {/* Section 01: 基本信息与赛规 */}
            <SectionCard
              index="01"
              title="基本信息与赛规"
              badge={
                <span className="font-mono text-[10px] text-muted-foreground">
                  v{Number.isFinite(values.dataVersion) ? values.dataVersion : 1} · {formatDuration(values.timeLimitMs, true)}
                </span>
              }
            >
              <div className="grid grid-cols-[minmax(0,1fr)_104px] gap-4">
                <Field label="Contest ID" error={errors.id?.message}>
                  <Input
                    className="font-mono text-xs"
                    placeholder="final-2024"
                    disabled={isEditing}
                    {...register('id')}
                  />
                </Field>
                <Field label="数据版本" error={errors.dataVersion?.message}>
                  <Input
                    className="font-mono text-xs"
                    type="number"
                    min="1"
                    {...register('dataVersion', { valueAsNumber: true })}
                  />
                </Field>
              </div>
              <Field label="赛事标题" hint="可选" error={errors.title?.message}>
                <Input placeholder="默认使用 Contest ID" {...register('title')} />
              </Field>

              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="来源名称" error={errors.sourceName?.message}>
                  <Input {...register('sourceName')} />
                </Field>
                <Field label="来源 URL" hint="可选">
                  <Input placeholder="https://…" {...register('sourceUrl')} />
                </Field>
              </div>

              <div className="space-y-4 border-t pt-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="默认计分口径">
                    <Controller
                      control={control}
                      name="scoringMode"
                      render={({ field }) => (
                        <Select value={field.value} onValueChange={field.onChange}>
                          <SelectItem value="auto">平台默认</SelectItem>
                          {['icpc', 'cf', 'ioi', 'last_ac'].map(mode => (
                            <SelectItem key={mode} value={mode}>
                              {mode}
                            </SelectItem>
                          ))}
                        </Select>
                      )}
                    />
                  </Field>
                  <Field label="协议预设">
                    <Controller
                      control={control}
                      name="protocolPreset"
                      render={({ field }) => (
                        <Select value={field.value} onValueChange={field.onChange}>
                          <SelectItem value="auto">按赛时自动选择</SelectItem>
                          {capabilities.protocol_presets?.map(preset => (
                            <SelectItem key={preset.id} value={preset.id}>
                              {preset.id} · {preset.max_turns} 轮
                            </SelectItem>
                          ))}
                        </Select>
                      )}
                    />
                  </Field>
                </div>

                <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                  <Field label="比赛时限" hint="分钟" error={errors.timeLimitMs?.message}>
                    <Input
                      id="contest-field-timeLimitMs"
                      className="font-mono text-xs"
                      type="number"
                      min={1000 / 60000}
                      max={480}
                      step="any"
                      value={timeLimitText}
                      onChange={event => {
                        const raw = event.target.value;
                        setTimeLimitText(raw);
                        const parsed = Number(raw);
                        setValue(
                          'timeLimitMs',
                          raw.trim() && Number.isFinite(parsed) ? Math.round(parsed * 60000) : 0,
                          { shouldValidate: true, shouldDirty: true },
                        );
                      }}
                    />
                  </Field>
                  <Field label="最大提交次数" error={errors.maxSubmissions?.message}>
                    <Input
                      className="font-mono text-xs"
                      type="number"
                      min="1"
                      max="1000"
                      {...register('maxSubmissions', { valueAsNumber: true })}
                    />
                  </Field>
                  <div className="sm:col-span-2 xl:col-span-1">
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
                  </div>
                </div>
              </div>

              <CollapsibleSection title="存储位置" summary={isEditing ? '保持原路径' : '自动托管'}>
                <div className="space-y-2 text-xs text-muted-foreground">
                  <p>{isEditing ? '当前清单保存位置（编辑时保持原路径不变）：' : '保存时将自动托管至工作区标准目录：'}</p>
                  <div className="break-all rounded-[2px] border bg-card px-3 py-2 font-mono text-[11px] text-foreground">
                    {managedPathPreview}
                  </div>
                </div>
              </CollapsibleSection>
            </SectionCard>

            {/* Section 02: 判题方式与平台配置 */}
            <SectionCard
              index="02"
              title="判题方式与平台配置"
              badge={<Badge>{judgeLabel}</Badge>}
            >
              <Field label="判题后端">
                <Controller
                  control={control}
                  name="judge"
                  render={({ field }) => (
                    <Select
                      value={field.value}
                      onValueChange={value => {
                        field.onChange(value);
                        setProblemError(undefined);
                        dispatch({ type: 'JUDGE_CHANGED', judge: value, sourceJudge: normalizedSourceJudge });
                        clearErrors(['cfId', 'accountId', 'handle', 'pool', 'baseUrl', 'languages', 'problemMap']);
                        if (value !== 'local') {
                          const nextLanguages =
                            sourceJudge?.kind === value && sourceJudge.languages
                              ? sourceJudge.languages
                              : defaultLanguagesFor(value, capabilities);
                          setValue('languages', JSON.stringify(nextLanguages));
                        }
                      }}
                    >
                      {capabilities.judge_backends.map(backend => (
                        <SelectItem key={backend.kind} value={backend.kind}>
                          {backend.label}
                        </SelectItem>
                      ))}
                    </Select>
                  )}
                />
              </Field>

              <AnimatedPanel panelKey={values.judge === 'local' ? 'local' : values.judge}>
                {values.judge === 'local' ? (
                  capabilities.features.judge_authoring ? (
                    <div className="border-l-2 border-primary/30 bg-muted/20 px-3.5 py-3 text-xs leading-5 text-muted-foreground">
                      本地精确答案模式：请在右侧「题目与标准答案表」维护每题满分与可接受答案，提交答案去除首尾空白后精确匹配。
                    </div>
                  ) : (
                    <div className="space-y-4 border-l-2 border-primary/25 bg-muted/20 p-4">
                      <Field label="答案 JSON" hint="相对于清单" error={errors.answers?.message}>
                        <Input className="font-mono text-xs" {...register('answers')} />
                      </Field>
                    </div>
                  )
                ) : (
                  <div className="space-y-4 border-l-2 border-primary/25 bg-muted/15 p-4">
                    <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
                      <Field
                        label={values.judge === 'codeforces' ? 'Codeforces 赛事 ID' : `${judgeLabel} 赛事 ID`}
                        error={errors.cfId?.message}
                      >
                        <Input
                          className="font-mono text-xs"
                          type={values.judge === 'codeforces' ? 'number' : 'text'}
                          min="1"
                          placeholder={values.judge === 'vjudge' ? '可留空，使用远端题号' : 'Contest ID'}
                          {...register('cfId')}
                        />
                      </Field>
                      <Button
                        type="button"
                        variant="secondary"
                        loading={previewContest.isPending}
                        disabled={!values.cfId.trim()}
                        onClick={() => previewContest.mutate()}
                      >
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
                        <Field label="Base URL" hint="必填" error={errors.baseUrl?.message}>
                          <Input className="font-mono text-xs" placeholder="https://hydro.ac" {...register('baseUrl')} />
                        </Field>
                        <Field label="Hydro Domain">
                          <Input placeholder="system" {...register('domain')} />
                        </Field>
                      </div>
                    )}

                    <div className="space-y-3 rounded-[3px] border bg-card p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium">提交账号认证</span>
                        <Button type="button" variant="ghost" size="sm" asChild>
                          <Link to="/connections" search={{ tab: 'oj' }}>
                            <KeyRound className="size-3.5" />管理 OJ 账号
                          </Link>
                        </Button>
                      </div>
                      <SegmentedTabs
                        id={`contest-auth-${initial?.path ?? 'new'}`}
                        panelIdPrefix={`contest-auth-panel-${initial?.path ?? 'new'}`}
                        size="sm"
                        value={values.authMode}
                        onValueChange={mode => {
                          setAuthTouched(true);
                          setValue('authMode', mode, { shouldDirty: true });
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
                          <div id="contest-field-accountId" className="space-y-2">
                            <Field label="已登记 OJ 账号" error={errors.accountId?.message}>
                              <Select
                                value={values.accountId || 'none'}
                                onValueChange={value => {
                                  setAuthTouched(true);
                                  setValue('accountId', value === 'none' ? '' : value, { shouldDirty: true });
                                  clearErrors('accountId');
                                }}
                              >
                                <SelectItem value="none">
                                  {platformAccounts.length ? '请选择 OJ 账号' : `尚未登记 ${judgeLabel} 账号`}
                                </SelectItem>
                                {platformAccounts.map(account => (
                                  <SelectItem key={account.id} value={account.id}>
                                    {account.label} · {account.handle}
                                    {account.ready ? '' : '（未就绪）'}
                                  </SelectItem>
                                ))}
                              </Select>
                            </Field>
                            {platformAccounts.length === 0 && (
                              <p className="text-[11px] leading-5 text-muted-foreground">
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
                                  setValue('languages', JSON.stringify(mapping), { shouldDirty: true });
                                  clearErrors('languages');
                                }}
                                className={
                                  enabled
                                    ? 'rounded-[2px] border border-primary bg-primary px-3 py-1.5 text-xs text-primary-foreground transition-colors'
                                    : 'rounded-[2px] border bg-card px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground'
                                }
                              >
                                {language.label}
                                <span className="ml-1.5 font-mono text-[9px] opacity-65">{language.remote_id}</span>
                              </button>
                            );
                          })}
                        </div>
                        {customLangEntries.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                            <span>自定义语言：</span>
                            {customLangEntries.map(([key, val]) => (
                              <Badge key={key}>
                                {key} → {val}
                              </Badge>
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
                              {problem.remote_id}
                              {problem.max_points !== undefined ? ` · ${problem.max_points}` : ''}
                            </span>
                          ))}
                        </div>
                        {wizard.remotePreview.pdf_info && (
                          <p className="mt-2.5 font-mono text-[10px] text-muted-foreground">
                            PDF {wizard.remotePreview.pdf_info.page_count} 页 · 识别{' '}
                            {wizard.remotePreview.pdf_info.problem_ids.join(' / ') || '—'}
                          </p>
                        )}
                        {wizard.remotePreview.problem_map_suggestion &&
                          wizard.remotePreview.problem_map_suggestion.unmapped_local.length > 0 && (
                            <p className="mt-2 border-l-2 border-warning pl-2.5 text-xs text-warning">
                              未自动映射的本地题号（请在右侧对照表中补充远端题号）：
                              <span className="font-mono">
                                {wizard.remotePreview.problem_map_suggestion.unmapped_local.join(', ')}
                              </span>
                            </p>
                          )}
                      </div>
                    )}

                    <CollapsibleSection
                      title="高级：自定义语言与题号映射 JSON"
                      summary={values.baseUrl.trim() ? '已设镜像' : '镜像 / JSON'}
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
                        <Field label="题号映射 problem_map" hint="与右侧对照表双向同步" error={errors.problemMap?.message}>
                          <Textarea
                            name="problemMap"
                            className="min-h-24 font-mono text-xs"
                            value={values.problemMap}
                            onChange={event => handleProblemMapJsonChange(event.target.value)}
                          />
                        </Field>
                      </div>
                    </CollapsibleSection>
                  </div>
                )}
              </AnimatedPanel>
            </SectionCard>
          </motion.div>

          {/* RIGHT COLUMN: 题面材料与题目对照表 */}
          <motion.div {...colRightMotion} className="space-y-6 lg:col-span-6">
            {/* Section 03: 题面 PDF 与附件材料 */}
            <SectionCard
              index="03"
              title="题面 PDF 与附件材料"
              badge={
                <Badge>
                  {wizard.materialMode === 'upload'
                    ? wizard.uploaded
                      ? '已上传 PDF'
                      : '待上传 PDF'
                    : '本机路径'}
                </Badge>
              }
            >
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
                className="space-y-3"
              >
                {wizard.materialMode === 'upload' ? (
                  <>
                    <div id="contest-field-pdf">
                      <MaterialUpload
                        contestId={values.id}
                        hasExisting={Boolean(wizard.uploaded || (isEditing && isManagedMaterialPath(sourceEntrypoint?.path)))}
                        onUploaded={material => {
                          const prevPath = wizard.uploaded?.path;
                          if (prevPath && prevPath !== material.path && prevPath.startsWith('managed/')) {
                            void studioApi.deleteMaterial(prevPath).catch(() => {});
                          }
                          dispatch({ type: 'SET_UPLOADED', material });
                          setValue('pdf', material.path, { shouldValidate: true, shouldDirty: true });
                          clearErrors('pdf');
                        }}
                      />
                    </div>
                    {wizard.uploaded && (
                      <div className="flex items-center justify-between gap-3 rounded-[3px] border border-primary/25 bg-primary/5 px-3.5 py-3">
                        <div className="flex min-w-0 items-center gap-3">
                          <Check className="size-4 shrink-0 text-primary" />
                          <div className="min-w-0">
                            <div className="truncate text-sm font-medium">{wizard.uploaded.name}</div>
                            <div className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                              {formatBytes(wizard.uploaded.size)} · {wizard.uploaded.sha256.slice(0, 16)}…
                            </div>
                          </div>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label="移除已上传题面"
                          onClick={() => {
                            const removedPath = wizard.uploaded?.path;
                            if (removedPath?.startsWith('managed/')) {
                              void studioApi.deleteMaterial(removedPath).catch(() => {});
                            }
                            dispatch({ type: 'SET_UPLOADED', material: undefined });
                            const fallbackPath =
                              lastManualPdfPathRef.current && lastManualPdfPathRef.current !== removedPath
                                ? lastManualPdfPathRef.current
                                : '';
                            setValue('pdf', fallbackPath, { shouldValidate: true, shouldDirty: true });
                          }}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    )}
                  </>
                ) : (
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
              {errors.pdf && wizard.materialMode === 'upload' && (
                <p role="alert" className="text-xs text-danger">
                  {errors.pdf.message}
                </p>
              )}
              {!capabilities.features.contest_upload && (
                <Note>当前 runner 尚未提供上传接口，因此保留本机路径模式。</Note>
              )}

              <AttachmentsManager
                contestId={values.id}
                redistribution={values.redistribution}
                canUpload={capabilities.features.contest_upload}
                attachments={attachments}
                onChange={setAttachments}
              />
            </SectionCard>

            {/* Section 04: 统一题目对照表 / 本地题目与标准答案 */}
            <SectionCard
              id="contest-section-problems"
              index="04"
              title={values.judge === 'local' ? '题目与标准答案表' : '题目与远端题号对照表'}
              badge={
                <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                  {wizard.problems.length} 题 · 总分 {totalPoints}
                </span>
              }
              action={
                (values.judge !== 'local' || capabilities.features.judge_authoring) ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      setProblems([
                        ...wizard.problems,
                        values.judge === 'local'
                          ? { id: String(wizard.problems.length + 1), maxPoints: 1, answers: '' }
                          : { id: String(wizard.problems.length + 1), remoteId: '', maxPoints: 100, answers: '' },
                      ])
                    }
                  >
                    <Plus className="size-3.5" />添加题目
                  </Button>
                ) : undefined
              }
            >
              {values.judge === 'local' ? (
                capabilities.features.judge_authoring ? (
                  <LocalProblemEditor problems={wizard.problems} setProblems={setProblems} />
                ) : (
                  <p className="text-xs leading-5 text-muted-foreground">
                    当前使用外部答案 JSON 文件，题目表由 <span className="font-mono">{values.answers || 'judge.json'}</span> 定义。
                  </p>
                )
              ) : (
                <>
                  <RemoteProblemTable problems={wizard.problems} setProblems={setProblems} />

                  {showCfPointsNotice && (
                    <div className="space-y-2 border-l-2 border-warning bg-warning/5 px-3.5 py-3 text-xs">
                      <div className="flex items-center gap-2 font-medium text-warning">
                        <span>{effectiveCfPointsKnown === true ? '题目满分已核对' : '待核对满分'}</span>
                      </div>
                      <p className="leading-5 text-muted-foreground">
                        {effectiveCfPointsKnown === true
                          ? '已确认全部题目满分；若再修改题号、远端映射或分值，需要重新确认。'
                          : '当前部分题目满分尚未与平台信息匹配，保存时将按「待核对满分」记录，避免占位分值误入加权排名。'}
                      </p>
                      <label className="flex cursor-pointer items-center gap-2 text-foreground">
                        <input
                          type="checkbox"
                          checked={Boolean(currentCfWeightSig && wizard.confirmedWeightsSig === currentCfWeightSig)}
                          onChange={event =>
                            dispatch({
                              type: 'SET_CF_CONFIRMATION',
                              confirmed: event.target.checked,
                              currentSig: currentCfWeightSig,
                            })
                          }
                        />
                        我已手工核对并确认全部题目满分
                      </label>
                    </div>
                  )}
                </>
              )}
              {problemError && (
                <p role="alert" className="text-xs text-danger">
                  {problemError}
                </p>
              )}
            </SectionCard>
          </motion.div>
        </div>

        {/* Bottom Readiness Summary Strip */}
        <div
          data-testid="contest-readiness-strip"
          className="flex flex-col gap-3 rounded-card border bg-card px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between"
        >
          {activeErrorItems.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-danger">
                <AlertCircle className="size-3.5 shrink-0" />
                {activeErrorItems.length} 项校验未通过：
              </span>
              {activeErrorItems.map(item => (
                <button
                  key={`${item.field}-${item.message}`}
                  type="button"
                  onClick={() => jumpToField(item.field)}
                  className="rounded-[2px] border border-danger/40 bg-danger/5 px-2 py-0.5 text-[11px] text-danger transition-colors hover:bg-danger/15"
                >
                  {item.label}
                </button>
              ))}
            </div>
          ) : missingHints.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-muted-foreground">
                <span className="size-1.5 bg-warning" />
                待补全 {missingHints.length} 项：
              </span>
              {missingHints.map(hint => (
                <button
                  key={hint.field}
                  type="button"
                  onClick={() => jumpToField(hint.field)}
                  className="rounded-[2px] border bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
                >
                  {hint.label}
                </button>
              ))}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                <Check className="size-3.5 text-primary" />
                配置就绪
              </span>
              <span className="text-border">/</span>
              <span className="text-muted-foreground">
                {judgeLabel} · {wizard.problems.length} 题 ·{' '}
                {formatDuration(values.timeLimitMs, true)} · 最多 {values.maxSubmissions} 次提交
              </span>
            </div>
          )}

          <div className="shrink-0 font-mono text-[11px] text-muted-foreground">
            {managedPathPreview}
          </div>
        </div>

        {saved && <SavedPath path={saved} />}
      </form>

      {actionPortalTarget ? (
        createPortal(actionButtons, actionPortalTarget)
      ) : (
        <div className="mt-5 flex justify-end border-t pt-4">{actionButtons}</div>
      )}
    </>
  );
}

export function ContestForm({
  initial,
  cloneSource,
  headerActionsContainer,
  footerContainer,
  onCancel,
  onSaved,
  onSummaryChange,
  onDirtyChange,
}: {
  initial?: ContestItemResponse;
  cloneSource?: ContestItemResponse;
  headerActionsContainer?: HTMLElement | null;
  footerContainer?: HTMLElement | null;
  onCancel?: () => void;
  onSaved?: (intent?: 'save' | 'batch') => Promise<void> | void;
  onSummaryChange?: (summary: ContestSummary) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const capabilities = useCapabilities();
  if (capabilities.isLoading) {
    return (
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div className="skeleton h-[520px] rounded-card border bg-muted/30 lg:col-span-6" />
        <div className="skeleton h-[520px] rounded-card border bg-muted/30 lg:col-span-6" />
      </div>
    );
  }
  if (capabilities.isError || !capabilities.data) {
    return <Note>无法读取 Contest 能力描述：{(capabilities.error as Error)?.message ?? '未知错误'}</Note>;
  }
  return (
    <ContestManifestForm
      capabilities={capabilities.data}
      initial={initial}
      cloneSource={cloneSource}
      headerActionsContainer={headerActionsContainer}
      footerContainer={footerContainer}
      onCancel={onCancel}
      onSaved={onSaved}
      onSummaryChange={onSummaryChange}
      onDirtyChange={onDirtyChange}
    />
  );
}
