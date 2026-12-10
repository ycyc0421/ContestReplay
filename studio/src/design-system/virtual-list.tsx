import { Fragment, useEffect, useRef, useState, type ReactNode, type UIEvent } from 'react';
import { cn } from '@/lib/utils';

export const DEFAULT_VIRTUAL_THRESHOLD = 40;

export interface VirtualListProps<T> {
  items: readonly T[];
  estimateSize: number;
  maxHeight: number;
  overscan?: number;
  threshold?: number;
  getKey: (item: T, index: number) => string;
  renderItem: (item: T, index: number) => ReactNode;
  className?: string;
  listClassName?: string;
  testId?: string;
  ariaLabel?: string;
  itemLabel?: string;
  showRangeBar?: boolean;
}

/**
 * Lightweight, zero-dependency windowed list primitive for large catalogs (100–2,000+ items).
 * - Below `threshold` (default 40), renders all items directly with zero wrapper overhead.
 * - Above `threshold`, renders only the overscanned visible window inside a bounded scroll container
 *   with automatic fallback in jsdom/non-layout test environments.
 */
export function VirtualList<T>({
  items,
  estimateSize,
  maxHeight,
  overscan = 5,
  threshold = DEFAULT_VIRTUAL_THRESHOLD,
  getKey,
  renderItem,
  className,
  listClassName,
  testId,
  ariaLabel,
  itemLabel = '项',
  showRangeBar = true,
}: VirtualListProps<T>) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [measuredHeight, setMeasuredHeight] = useState(0);

  const isVirtualized = items.length > threshold;

  useEffect(() => {
    if (!isVirtualized) {
      setScrollTop(0);
      return;
    }
    const el = containerRef.current;
    if (!el) return;

    const updateHeight = () => {
      if (el.clientHeight > 0) setMeasuredHeight(el.clientHeight);
    };
    updateHeight();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [isVirtualized]);

  // Clamp scroll offset when filters shrink the item list.
  useEffect(() => {
    if (!isVirtualized) return;
    const maxScroll = Math.max(0, items.length * estimateSize - maxHeight);
    if (scrollTop > maxScroll) {
      setScrollTop(maxScroll);
      if (containerRef.current) {
        containerRef.current.scrollTop = maxScroll;
      }
    }
  }, [isVirtualized, items.length, estimateSize, maxHeight, scrollTop]);

  if (!isVirtualized) {
    return (
      <div
        className={listClassName}
        data-testid={testId}
        data-virtualized="false"
        data-total-count={items.length}
      >
        {items.map((item, index) => (
          <Fragment key={getKey(item, index)}>{renderItem(item, index)}</Fragment>
        ))}
      </div>
    );
  }

  const effectiveViewportHeight = measuredHeight > 0 ? measuredHeight : maxHeight;
  const visibleCount = Math.max(1, Math.ceil(effectiveViewportHeight / estimateSize));
  const rawStart = Math.floor(scrollTop / estimateSize);
  const startIndex = Math.max(0, Math.min(items.length - 1, rawStart - overscan));
  const endIndex = Math.min(items.length, rawStart + visibleCount + overscan);
  const visibleItems = items.slice(startIndex, endIndex);
  const topSpacerHeight = startIndex * estimateSize;
  const bottomSpacerHeight = Math.max(0, (items.length - endIndex) * estimateSize);

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    setScrollTop(event.currentTarget.scrollTop);
  };

  return (
    <div
      className="flex flex-col"
      data-testid={testId}
      data-virtualized="true"
      data-total-count={items.length}
      data-rendered-count={visibleItems.length}
    >
      <div
        ref={containerRef}
        role={ariaLabel ? 'region' : undefined}
        aria-label={ariaLabel}
        onScroll={handleScroll}
        style={{ maxHeight }}
        className={cn('scrollbar-thin overflow-y-auto', className)}
      >
        {topSpacerHeight > 0 && <div aria-hidden="true" style={{ height: topSpacerHeight }} />}
        <div className={listClassName}>
          {visibleItems.map((item, offset) => {
            const index = startIndex + offset;
            return <Fragment key={getKey(item, index)}>{renderItem(item, index)}</Fragment>;
          })}
        </div>
        {bottomSpacerHeight > 0 && <div aria-hidden="true" style={{ height: bottomSpacerHeight }} />}
      </div>
      {showRangeBar && (
        <div
          data-testid={testId ? `${testId}-range` : undefined}
          className="flex items-center justify-between border-t border-border-subtle bg-surface-subtle/55 px-4 py-1.5 font-mono text-[10px] tabular-nums text-muted-foreground"
        >
          <span>
            显示 {startIndex + 1}–{endIndex} / 共 {items.length} {itemLabel}
          </span>
          <span>窗口化渲染</span>
        </div>
      )}
    </div>
  );
}
