import { useRef, useState, type DragEvent } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import {
  AlertTriangle,
  CheckCircle2,
  FileJson,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { MAX_IMPORT_BYTES, parseResultsBundleText, type NormalizedResult } from '@web/lib/results-schema';
import type { AuditedImport } from '@web/lib/leaderboard';
import { cn, formatBytes, formatNumber } from '@web/lib/utils';
import { Badge, Button } from './ui';

export interface ImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  auditedImports: readonly AuditedImport[];
  onImportResults: (results: NormalizedResult[], sourceLabel: string) => void;
  onClearImports: () => void;
  onLoadSampleImport: () => Promise<void>;
  sampleLoading: boolean;
  importError: string | null;
  importErrorDetails?: string[];
  onClearError: () => void;
}

export function ImportDialog({
  open,
  onOpenChange,
  auditedImports,
  onImportResults,
  onClearImports,
  onLoadSampleImport,
  sampleLoading,
  importError,
  importErrorDetails,
  onClearError,
}: ImportDialogProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [localError, setLocalError] = useState<{ message: string; details?: string[] } | null>(null);

  const activeError = localError?.message ?? importError;
  const activeDetails = localError?.details ?? importErrorDetails;

  const processFile = async (file: File) => {
    setLocalError(null);
    onClearError();
    if (file.size > MAX_IMPORT_BYTES) {
      setLocalError({
        message: `文件超过 16 MB 上限（当前 ${formatBytes(file.size)}），请筛选后导出再导入。`,
      });
      return;
    }
    try {
      const text = await file.text();
      const parsed = parseResultsBundleText(text, 'imported', file.size);
      if (!parsed.ok) {
        setLocalError({ message: parsed.error, details: parsed.details });
        return;
      }
      if (parsed.results.length === 0) {
        setLocalError({ message: '该 results.json 中没有包含任何完赛记录（results 为空数组）。' });
        return;
      }
      onImportResults(parsed.results, file.name);
    } catch (err) {
      setLocalError({
        message: '无法读取所选文件，请重试。',
        details: [err instanceof Error ? err.message : String(err)],
      });
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) void processFile(file);
  };

  const consistentCount = auditedImports.filter(item => item.consistency.status === 'consistent').length;
  const mismatchCount = auditedImports.length - consistentCount;

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-[#0d0e10]/55 backdrop-blur-[2px] data-[state=open]:animate-overlay-in data-[state=closed]:animate-overlay-out" />
        <DialogPrimitive.Content
          aria-describedby="import-dialog-desc"
          className="fixed left-1/2 top-1/2 z-50 flex max-h-[88vh] w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-[4px] border bg-card text-card-foreground shadow-2xl data-[state=open]:animate-dialog-in data-[state=closed]:animate-dialog-out"
        >
          {/* Header */}
          <div className="flex items-start justify-between gap-4 border-b border-border-subtle px-5 py-4">
            <div>
              <div className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
                LOCAL BROWSER IMPORT · ZERO UPLOAD
              </div>
              <DialogPrimitive.Title className="mt-0.5 text-base font-semibold tracking-tight text-foreground">
                导入自跑 results.json 对比
              </DialogPrimitive.Title>
              <DialogPrimitive.Description id="import-dialog-desc" className="mt-1 text-xs leading-5 text-muted-foreground">
                使用 <code className="font-mono">cr results export</code> 导出的结果文件（支持 schema v1 / v2 / v3），在浏览器本机完成校验与同口径对比。
              </DialogPrimitive.Description>
            </div>
            <DialogPrimitive.Close
              aria-label="关闭导入弹窗"
              className="rounded-[2px] p-1 text-muted-foreground transition hover:bg-muted hover:text-foreground"
            >
              <X className="size-4" />
            </DialogPrimitive.Close>
          </div>

          {/* Body */}
          <div className="scrollbar-thin flex-1 space-y-4 overflow-y-auto px-5 py-4">
            {/* Local privacy boundary callout */}
            <div className="flex items-center gap-2 rounded-[3px] border border-border-subtle bg-surface-subtle px-3 py-2 text-[11px] text-ink-secondary">
              <ShieldCheck className="size-4 shrink-0 text-primary" />
              <span>文件仅在当前浏览器内存中解析，绝不上传至任何服务器，刷新页面后自动清空。</span>
            </div>

            {/* Dropzone */}
            <div
              onDragOver={e => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={handleDrop}
              className={cn(
                'flex flex-col items-center justify-center rounded-[3px] border border-dashed px-5 py-6 text-center transition-colors',
                dragging
                  ? 'border-primary bg-surface-selected/60'
                  : 'border-border bg-surface-subtle/40 hover:border-muted-foreground/60',
              )}
            >
              <FileJson className="size-6 text-muted-foreground" />
              <p className="mt-2.5 text-xs font-medium text-foreground">
                拖放本地 <code className="font-mono">results.json</code> 到此处，或点击下方选择文件
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                单文件上限 16 MB · 自动核对 protocol_sha256、data_version 与 contest_revision
              </p>

              <input
                ref={inputRef}
                type="file"
                accept=".json,application/json"
                data-testid="results-file-input"
                aria-label="选择本地 results.json 文件"
                className="sr-only"
                onChange={e => {
                  const file = e.target.files?.[0];
                  if (file) void processFile(file);
                  e.target.value = '';
                }}
              />

              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                <Button size="sm" onClick={() => inputRef.current?.click()}>
                  <Upload className="size-3.5" />
                  选择本地 results.json
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={sampleLoading}
                  onClick={() => {
                    setLocalError(null);
                    onClearError();
                    void onLoadSampleImport();
                  }}
                >
                  <Sparkles className="size-3.5" />
                  {sampleLoading ? '加载中…' : '加载示例自跑包'}
                </Button>
              </div>
            </div>

            {/* Validation Error */}
            {activeError && (
              <div
                role="alert"
                className="rounded-[3px] border border-danger/40 bg-danger/10 px-3.5 py-3 text-xs text-danger"
              >
                <div className="font-medium">{activeError}</div>
                {activeDetails && activeDetails.length > 0 && (
                  <ul className="mt-1.5 list-disc space-y-0.5 pl-4 font-mono text-[10px] opacity-90">
                    {activeDetails.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* Consistency Audit Report */}
            {auditedImports.length > 0 && (
              <div className="space-y-2.5" data-testid="import-audit-report">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-foreground">
                    一致性校验报告（共 {auditedImports.length} 条运行）
                  </h3>
                  <div className="flex items-center gap-1.5">
                    <Badge tone="teal">✓ {consistentCount} 条一致</Badge>
                    {mismatchCount > 0 && <Badge tone="warning">⚠ {mismatchCount} 条已隔离</Badge>}
                  </div>
                </div>

                <div className="divide-y divide-border-subtle rounded-[3px] border border-border-subtle">
                  {auditedImports.map(({ result, consistency }) => {
                    const ok = consistency.status === 'consistent';
                    return (
                      <div key={result.run_id} className="space-y-1.5 bg-surface px-3.5 py-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {ok ? (
                              <CheckCircle2 className="size-3.5 text-[var(--series-2)]" />
                            ) : (
                              <AlertTriangle className="size-3.5 text-warning" />
                            )}
                            <span className="text-xs font-semibold text-foreground">{result.agent_name}</span>
                            <Badge tone={ok ? 'teal' : 'warning'}>
                              {ok ? '协议与数据版本一致' : '不一致（已隔离）'}
                            </Badge>
                          </div>
                          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                            {result.contest_id} · {formatNumber(result.score)}/{formatNumber(result.max_score)}
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 pl-5 font-mono text-[10px] text-muted-foreground">
                          <span>{result.model.requested}</span>
                          <span>·</span>
                          <span>effort:{result.model.reasoning_effort ?? 'default'}</span>
                          <span>·</span>
                          <span>{result.model.speed_tier}</span>
                          <span>·</span>
                          <span>{result.harness.kind}</span>
                        </div>

                        {!ok && consistency.reasons.length > 0 && (
                          <div className="space-y-1 pl-5 pt-1">
                            {consistency.reasons.map(reason => (
                              <div
                                key={reason.code}
                                className="rounded-[2px] border border-warning/30 bg-warning/10 px-2 py-1 font-mono text-[10px] text-warning"
                              >
                                <span className="font-medium">{reason.label}</span>
                                {reason.expected && reason.actual ? (
                                  <span>
                                    ：基线 {reason.expected} ≠ 导入 {reason.actual}
                                  </span>
                                ) : reason.actual ? (
                                  <span>：{reason.actual}</span>
                                ) : null}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle bg-surface-subtle/50 px-5 py-3">
            <div>
              {auditedImports.length > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setLocalError(null);
                    onClearError();
                    onClearImports();
                  }}
                >
                  <Trash2 className="size-3.5" />
                  清空导入
                </Button>
              )}
            </div>
            <Button size="sm" onClick={() => onOpenChange(false)}>
              返回榜单查看对比
            </Button>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
