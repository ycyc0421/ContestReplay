import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, FileText, Paperclip, RefreshCw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { studioApi } from '@/lib/api';
import { formatBytes, formatDate } from '@/lib/utils';
import { queryKeys } from '@/state/query-keys';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader } from '@/components/ui/dialog';

interface OrphanMaterialsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function OrphanMaterialsDialog({ open, onOpenChange }: OrphanMaterialsDialogProps) {
  const [confirming, setConfirming] = useState(false);
  const [lastCleanedCount, setLastCleanedCount] = useState<number | null>(null);

  const scan = useQuery({
    queryKey: queryKeys.orphanMaterials,
    queryFn: studioApi.orphanMaterials,
    enabled: open,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

  useEffect(() => {
    if (!open) {
      setConfirming(false);
      setLastCleanedCount(null);
    }
  }, [open]);

  const cleanup = useMutation({
    mutationFn: () => studioApi.cleanupOrphanMaterials(),
    onSuccess: async result => {
      setConfirming(false);
      setLastCleanedCount(result.count);
      toast.success(result.count > 0 ? `已清理 ${result.count} 个孤儿材料` : '未发现可清理的孤儿材料');
      await scan.refetch();
    },
    onError: (error: Error) => {
      setConfirming(false);
      toast.error('清理孤儿材料失败', { description: error.message });
    },
  });

  const orphans = scan.data?.orphans ?? [];
  const totalBytes = scan.data?.total_bytes ?? 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <div data-testid="orphan-materials-dialog">
        <DialogHeader
          title="孤儿材料检查与清理"
          description="只读扫描工作区 .materials 中未被任何 Contest 清单或活动批次引用的受管理题面与附件。"
        />

        {scan.isLoading ? (
          <div data-testid="orphan-materials-loading" className="space-y-2 py-2">
            <div className="skeleton h-10 rounded-[2px] border bg-muted/35" />
            <div className="skeleton h-12 rounded-[2px] border bg-muted/30" />
            <div className="skeleton h-12 rounded-[2px] border bg-muted/30" />
          </div>
        ) : scan.isError ? (
          <div
            data-testid="orphan-materials-error"
            role="alert"
            className="rounded-[3px] border border-danger/30 bg-danger/5 p-4 text-xs"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger" />
              <div className="min-w-0 flex-1">
                <div className="font-medium text-foreground">无法安全完成扫描</div>
                <p className="mt-1 leading-5 text-muted-foreground">
                  {(scan.error as Error)?.message ?? '工作区存在无法解析的清单或活动批次，已中止扫描且未删除任何文件。'}
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="mt-3"
                  loading={scan.isFetching}
                  onClick={() => void scan.refetch()}
                >
                  <RefreshCw className="size-3.5" />重新扫描
                </Button>
              </div>
            </div>
          </div>
        ) : orphans.length === 0 ? (
          <div
            data-testid="orphan-materials-empty"
            className="flex flex-col items-center justify-center rounded-[3px] border border-border-subtle bg-surface-subtle/50 px-6 py-10 text-center"
          >
            <div className="mb-3 flex size-9 items-center justify-center rounded-[3px] border bg-surface text-primary">
              <CheckCircle2 className="size-4" />
            </div>
            <div className="text-sm font-medium text-foreground">工作区无未引用孤儿材料</div>
            <p className="mt-1 max-w-sm text-xs leading-5 text-muted-foreground">
              {lastCleanedCount !== null && lastCleanedCount > 0
                ? `刚才已清理 ${lastCleanedCount} 个未引用文件；当前所有受管理题面 PDF 与附件均处于引用状态。`
                : '当前 .materials 中的全部题面 PDF 与附件均已被 Contest 清单或活动批次引用。'}
            </p>
            <div className="mt-4 flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                loading={scan.isFetching}
                onClick={() => void scan.refetch()}
              >
                <RefreshCw className="size-3.5" />重新扫描
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                关闭
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[3px] border border-border-subtle bg-surface-subtle/75 px-3.5 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-medium text-foreground tabular-nums">
                  发现 {orphans.length} 个未引用文件
                </span>
                <span className="text-border" aria-hidden="true">|</span>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  可释放 {formatBytes(totalBytes)}
                </span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={cleanup.isPending}
                onClick={() => {
                  setConfirming(false);
                  void scan.refetch();
                }}
              >
                <RefreshCw className={scan.isFetching ? 'size-3.5 animate-spin' : 'size-3.5'} />重新扫描
              </Button>
            </div>

            <div
              data-testid="orphan-materials-list"
              className="scrollbar-thin max-h-[300px] divide-y divide-border-subtle overflow-y-auto rounded-[3px] border border-border bg-surface"
            >
              {orphans.map(item => (
                <div
                  key={item.path}
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-3.5 py-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      {item.kind === 'entrypoint' ? (
                        <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      ) : (
                        <Paperclip className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      )}
                      <span className="truncate font-mono text-xs font-medium text-foreground" title={item.path}>
                        {item.name}
                      </span>
                      <Badge className="shrink-0 px-1.5 py-0 text-[10px]">
                        {item.kind === 'entrypoint' ? '题面 PDF' : '附件'}
                      </Badge>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 pl-5 font-mono text-[10px] text-muted-foreground">
                      <span>{item.contest_id}</span>
                      <span aria-hidden="true">·</span>
                      <span>更新于 {formatDate(item.updated_at)}</span>
                    </div>
                  </div>
                  <div className="shrink-0 text-right font-mono text-[11px] tabular-nums text-ink-secondary">
                    {formatBytes(item.size_bytes)}
                  </div>
                </div>
              ))}
            </div>

            {confirming ? (
              <div
                data-testid="orphan-materials-confirm-bar"
                className="flex flex-col gap-3 rounded-[3px] border border-danger/35 bg-danger/5 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="text-xs text-foreground">
                  <span className="font-medium">确认永久清理这 {orphans.length} 个未引用文件</span>
                  <span className="ml-1.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                    （释放 {formatBytes(totalBytes)}）
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={cleanup.isPending}
                    onClick={() => setConfirming(false)}
                  >
                    取消
                  </Button>
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    loading={cleanup.isPending}
                    onClick={() => cleanup.mutate()}
                  >
                    <Trash2 className="size-3.5" />确认清理
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-3 border-t border-border-subtle pt-3">
                <span className="text-[11px] text-muted-foreground">
                  仅移除未被引用的受管理文件，绝不触碰已关联赛题或历史运行。
                </span>
                <div className="flex shrink-0 items-center gap-2">
                  <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                    关闭
                  </Button>
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    onClick={() => setConfirming(true)}
                  >
                    <Trash2 className="size-3.5" />一键清理 {orphans.length} 个文件
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
