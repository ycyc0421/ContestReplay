import { useRef, type ButtonHTMLAttributes, type ComponentProps, type ComponentType, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react';
import * as SelectPrimitive from '@radix-ui/react-select';
import { Check, ChevronDown } from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { cn } from '@web/lib/utils';

export const SPRING_INDICATOR = {
  type: 'spring' as const,
  stiffness: 520,
  damping: 38,
  mass: 0.7,
};

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'icon';

export function Button({
  variant = 'primary',
  size = 'md',
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
}) {
  return (
    <button
      type={props.type ?? 'button'}
      className={cn(
        'inline-flex items-center justify-center gap-1.5 rounded-[3px] font-medium transition-all duration-120 active:scale-[0.985] disabled:pointer-events-none disabled:opacity-45',
        variant === 'primary' && 'border border-primary bg-primary text-primary-foreground hover:opacity-90',
        variant === 'secondary' && 'border bg-card text-foreground hover:border-muted-foreground/50 hover:bg-surface-subtle',
        variant === 'ghost' && 'border border-transparent text-muted-foreground hover:bg-muted/70 hover:text-foreground',
        variant === 'danger' && 'border border-danger/40 bg-danger/10 text-danger hover:bg-danger/15',
        size === 'sm' && 'h-8 px-2.5 text-xs',
        size === 'md' && 'h-9 px-3.5 text-xs',
        size === 'icon' && 'size-8 p-0',
        className,
      )}
      {...props}
    />
  );
}

export function Badge({
  children,
  tone = 'neutral',
  className,
}: {
  children: ReactNode;
  tone?: 'neutral' | 'solid' | 'teal' | 'warning' | 'danger';
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-[2px] border px-1.5 py-0.5 font-mono text-[10px] leading-tight whitespace-nowrap',
        tone === 'neutral' && 'border-border-subtle bg-surface-subtle text-ink-secondary',
        tone === 'solid' && 'border-primary bg-primary text-primary-foreground',
        tone === 'teal' && 'border-[var(--series-2)]/40 bg-[var(--series-2)]/10 text-[var(--series-2)]',
        tone === 'warning' && 'border-warning/40 bg-warning/10 text-warning',
        tone === 'danger' && 'border-danger/40 bg-danger/10 text-danger',
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Card({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLElement> & {
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn('rounded-[4px] border bg-surface text-card-foreground', className)} {...props}>
      {children}
    </section>
  );
}

export interface SegmentedItem<T extends string = string> {
  value: T;
  label: string;
  icon?: ComponentType<{ className?: string }>;
  count?: number | string;
}

export function SegmentedTabs<T extends string>({
  id,
  value,
  onValueChange,
  items,
  ariaLabel,
  panelIdPrefix,
  size = 'md',
  className,
}: {
  id: string;
  value: T;
  onValueChange: (next: T) => void;
  items: readonly SegmentedItem<T>[];
  ariaLabel: string;
  panelIdPrefix?: string;
  size?: 'sm' | 'md';
  className?: string;
}) {
  const reduced = useReducedMotion();
  const refs = useRef<Map<T, HTMLButtonElement>>(new Map());

  const activate = (item: SegmentedItem<T>) => {
    if (item.value !== value) onValueChange(item.value);
    refs.current.get(item.value)?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, current: T) => {
    const idx = items.findIndex(item => item.value === current);
    if (idx < 0) return;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      activate(items[(idx + 1) % items.length]!);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      activate(items[(idx - 1 + items.length) % items.length]!);
    } else if (event.key === 'Home') {
      event.preventDefault();
      activate(items[0]!);
    } else if (event.key === 'End') {
      event.preventDefault();
      activate(items[items.length - 1]!);
    }
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={cn(
        'inline-flex max-w-full flex-wrap items-center rounded-[3px] border border-border bg-surface-head p-[2px] text-ink-secondary',
        className,
      )}
    >
      {items.map(item => {
        const active = item.value === value;
        const Icon = item.icon;
        return (
          <button
            key={item.value}
            ref={el => {
              if (el) refs.current.set(item.value, el);
              else refs.current.delete(item.value);
            }}
            id={`${id}-tab-${item.value}`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={panelIdPrefix ? `${panelIdPrefix}-${item.value}` : undefined}
            tabIndex={active ? 0 : -1}
            onKeyDown={event => handleKeyDown(event, item.value)}
            onClick={() => {
              if (item.value !== value) onValueChange(item.value);
            }}
            className={cn(
              'relative inline-flex items-center justify-center gap-1 rounded-[2px] transition-colors duration-150 focus-visible:z-10',
              size === 'sm' ? 'h-[24px] px-2.5 text-[12px]' : 'h-8 px-3 text-xs sm:text-sm',
              active ? 'font-semibold text-foreground' : 'font-medium text-ink-secondary hover:text-foreground',
            )}
          >
            {active && (
              <motion.span
                layoutId={`web-seg-${id}`}
                transition={reduced ? { duration: 0 } : SPRING_INDICATOR}
                className="absolute inset-0 rounded-[2px] bg-surface shadow-[0_1px_1px_rgba(0,0,0,0.06)]"
              />
            )}
            <span className="relative z-10 inline-flex items-center gap-1.5 whitespace-nowrap">
              {Icon && <Icon className="size-3.5 shrink-0" />}
              <span>{item.label}</span>
              {item.count !== undefined && (
                <span className="font-mono text-[10px] tabular-nums opacity-75">{item.count}</span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function Select({
  children,
  triggerClassName,
  ariaLabel,
  ...props
}: ComponentProps<typeof SelectPrimitive.Root> & {
  triggerClassName?: string;
  ariaLabel: string;
}) {
  return (
    <SelectPrimitive.Root {...props}>
      <SelectPrimitive.Trigger
        aria-label={ariaLabel}
        className={cn(
          'flex h-8 items-center justify-between gap-2 whitespace-nowrap rounded-[2px] border bg-card px-2.5 text-left text-xs text-foreground outline-none transition hover:border-muted-foreground/45 focus:border-primary [&[data-state=open]_svg]:rotate-180',
          triggerClassName,
        )}
      >
        <SelectPrimitive.Value />
        <SelectPrimitive.Icon>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground transition-transform" />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          position="popper"
          sideOffset={4}
          className="z-50 max-h-72 min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-[3px] border bg-card p-1 text-card-foreground shadow-lg data-[state=open]:animate-select-in data-[state=closed]:animate-select-out"
        >
          <SelectPrimitive.Viewport>{children}</SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}

export function SelectItem({
  children,
  className,
  ...props
}: ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      className={cn(
        'relative flex h-8 cursor-default select-none items-center rounded-[2px] py-1.5 pl-2.5 pr-7 text-xs outline-none transition-colors focus:bg-accent focus:text-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50',
        className,
      )}
      {...props}
    >
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator className="absolute right-2">
        <Check className="size-3.5 text-primary" />
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  );
}
