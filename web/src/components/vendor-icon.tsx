import { cn } from '@web/lib/utils';

export type VendorBrandKey =
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'deepseek'
  | 'qwen'
  | 'xai'
  | 'meta'
  | 'mistral'
  | 'zhipu'
  | 'moonshot'
  | 'custom';

export interface VendorBrandMeta {
  key: VendorBrandKey;
  label: string;
  colorClass: string;
}

const VENDOR_META: Record<VendorBrandKey, VendorBrandMeta> = {
  openai: { key: 'openai', label: 'OpenAI', colorClass: 'text-[#10a37f] dark:text-[#34d399]' },
  anthropic: { key: 'anthropic', label: 'Anthropic', colorClass: 'text-[#d97757] dark:text-[#fb923c]' },
  google: { key: 'google', label: 'Google', colorClass: 'text-[#2563eb] dark:text-[#60a5fa]' },
  deepseek: { key: 'deepseek', label: 'DeepSeek', colorClass: 'text-[#4f46e5] dark:text-[#818cf8]' },
  qwen: { key: 'qwen', label: 'Qwen', colorClass: 'text-[#7c3aed] dark:text-[#a78bfa]' },
  xai: { key: 'xai', label: 'xAI', colorClass: 'text-[#18191c] dark:text-[#f1f3f5]' },
  meta: { key: 'meta', label: 'Meta', colorClass: 'text-[#0284c7] dark:text-[#38bdf8]' },
  mistral: { key: 'mistral', label: 'Mistral', colorClass: 'text-[#ea580c] dark:text-[#fb923c]' },
  zhipu: { key: 'zhipu', label: 'Zhipu GLM', colorClass: 'text-[#0f766e] dark:text-[#2dd4bf]' },
  moonshot: { key: 'moonshot', label: 'Moonshot Kimi', colorClass: 'text-[#334155] dark:text-[#cbd5e1]' },
  custom: { key: 'custom', label: 'Model', colorClass: 'text-ink-secondary' },
};

/**
 * Infer vendor brand from structured `model.vendor`, falling back to `model.requested`
 * or `modelFamily.key` prefixes. Pure local logic with zero external assets.
 */
export function inferVendorBrand(input: {
  vendor?: string;
  requested?: string;
  familyKey?: string;
}): VendorBrandKey {
  const vendor = (input.vendor ?? '').trim().toLowerCase();
  if (vendor) {
    if (vendor.includes('openai')) return 'openai';
    if (vendor.includes('anthropic') || vendor.includes('claude')) return 'anthropic';
    if (vendor.includes('google') || vendor.includes('gemini') || vendor.includes('deepmind')) return 'google';
    if (vendor.includes('deepseek')) return 'deepseek';
    if (vendor.includes('qwen') || vendor.includes('alibaba') || vendor.includes('dashscope')) return 'qwen';
    if (vendor === 'xai' || vendor === 'x.ai' || vendor.includes('grok')) return 'xai';
    if (vendor.includes('meta') || vendor.includes('llama')) return 'meta';
    if (vendor.includes('mistral')) return 'mistral';
    if (vendor.includes('zhipu') || vendor.includes('glm') || vendor.includes('bigmodel')) return 'zhipu';
    if (vendor.includes('moonshot') || vendor.includes('kimi')) return 'moonshot';
  }

  const probe = `${input.requested ?? ''} ${input.familyKey ?? ''}`.toLowerCase();
  const tokens = probe.split(/[\s/_:-]+/).filter(Boolean);
  const joined = probe.trim();

  if (
    tokens.some(t => t === 'openai' || t === 'codex' || t === 'chatgpt' || /^gpt/.test(t) || /^o[134]$/.test(t)) ||
    /\bgpt[-_.]|\bo[134][-_.]|\bcodex\b/.test(joined)
  ) {
    return 'openai';
  }
  if (joined.includes('claude') || joined.includes('anthropic')) return 'anthropic';
  if (joined.includes('gemini') || joined.includes('gemma')) return 'google';
  if (joined.includes('deepseek')) return 'deepseek';
  if (joined.includes('qwen') || joined.includes('qwq')) return 'qwen';
  if (joined.includes('grok')) return 'xai';
  if (joined.includes('llama')) return 'meta';
  if (joined.includes('mistral') || joined.includes('mixtral') || joined.includes('codestral')) return 'mistral';
  if (/\bglm/.test(joined) || joined.includes('chatglm')) return 'zhipu';
  if (joined.includes('kimi') || joined.includes('moonshot')) return 'moonshot';

  return 'custom';
}

export function getVendorBrandMeta(brand: VendorBrandKey): VendorBrandMeta {
  return VENDOR_META[brand];
}

function deriveMonogram(vendor?: string, requested?: string, familyKey?: string): string {
  const src = (vendor || familyKey || requested || 'M').trim();
  const stem = src.split('/').pop() ?? src;
  const clean = stem.replace(/[^A-Za-z0-9]/g, '');
  return (clean.slice(0, 2) || 'M').toUpperCase();
}

function BrandGlyph({
  brand,
  size,
  monogram,
}: {
  brand: VendorBrandKey;
  size: number;
  monogram: string;
}) {
  switch (brand) {
    case 'openai':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3" />
          <path d="M12 3.2a4.6 4.6 0 0 1 4.2 6.3" />
          <path d="M19.6 7.6a4.6 4.6 0 0 1-1.9 7.2" />
          <path d="M19.6 16.4a4.6 4.6 0 0 1-7.4 2.3" />
          <path d="M12 20.8a4.6 4.6 0 0 1-4.2-6.3" />
          <path d="M4.4 16.4a4.6 4.6 0 0 1 1.9-7.2" />
          <path d="M4.4 7.6a4.6 4.6 0 0 1 7.4-2.3" />
        </svg>
      );
    case 'anthropic':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" aria-hidden="true">
          <path d="M12 3.5v17" />
          <path d="M4.8 7.8l14.4 8.4" />
          <path d="M19.2 7.8L4.8 16.2" />
        </svg>
      );
    case 'google':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 2.4c.7 5.2 4.4 8.9 9.6 9.6-5.2.7-8.9 4.4-9.6 9.6-.7-5.2-4.4-8.9-9.6-9.6 5.2-.7 8.9-4.4 9.6-9.6Z" />
        </svg>
      );
    case 'deepseek':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.5 13.5c2.2-5 6.8-7.5 11.5-5.6 2.7 1.1 4.6 3.1 5.5 5.6-2 3.3-5.8 5.2-9.8 4.8-3.4-.3-5.9-2-7.2-4.8Z" />
          <circle cx="14.5" cy="11.5" r="1.3" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'qwen':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polygon points="12,3 20,7.5 20,16.5 12,21 4,16.5 4,7.5" />
          <circle cx="12" cy="12" r="2.6" />
          <path d="M14.2 14.2l3.4 3.4" />
        </svg>
      );
    case 'xai':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" aria-hidden="true">
          <path d="M5 19L19 5" />
          <path d="M5.5 5.5l5.2 5.2" />
          <path d="M13.3 13.3l5.2 5.2" />
        </svg>
      );
    case 'meta':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.5 14.5c0-3.3 2.1-6.5 4.4-6.5 2.4 0 3.7 3 4.1 4 .4-1 1.7-4 4.1-4 2.3 0 4.4 3.2 4.4 6.5 0 1.8-1.1 3-2.6 3-1.8 0-3.1-1.6-5.9-6.2-2.8 4.6-4.1 6.2-5.9 6.2-1.5 0-2.6-1.2-2.6-3Z" />
        </svg>
      );
    case 'mistral':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <rect x="4" y="5" width="3.5" height="3.5" />
          <rect x="16.5" y="5" width="3.5" height="3.5" />
          <rect x="4" y="10.25" width="7" height="3.5" />
          <rect x="13" y="10.25" width="7" height="3.5" />
          <rect x="4" y="15.5" width="3.5" height="3.5" />
          <rect x="10.25" y="15.5" width="3.5" height="3.5" />
          <rect x="16.5" y="15.5" width="3.5" height="3.5" />
        </svg>
      );
    case 'zhipu':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M5 6h14L5 18h14" />
        </svg>
      );
    case 'moonshot':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M18.5 14.5A7.2 7.2 0 1 1 9.5 5.5a5.8 5.8 0 0 0 9 9Z" />
          <circle cx="17.5" cy="6.5" r="1.2" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'custom':
      return (
        <span className="font-mono text-[9px] font-bold leading-none tracking-tighter" aria-hidden="true">
          {monogram}
        </span>
      );
  }
}

export interface VendorIconProps {
  vendor?: string;
  requested?: string;
  familyKey?: string;
  size?: 'xs' | 'sm' | 'md';
  framed?: boolean;
  className?: string;
}

export function VendorIcon({
  vendor,
  requested,
  familyKey,
  size = 'md',
  framed = true,
  className,
}: VendorIconProps) {
  const brand = inferVendorBrand({ vendor, requested, familyKey });
  const meta = getVendorBrandMeta(brand);
  const monogram = deriveMonogram(vendor, requested, familyKey);
  const svgSize = size === 'xs' ? 11 : size === 'sm' ? 12 : 14;

  if (!framed) {
    return (
      <span
        data-vendor-brand={brand}
        title={vendor || meta.label}
        className={cn('inline-flex shrink-0 items-center justify-center', meta.colorClass, className)}
      >
        <BrandGlyph brand={brand} size={svgSize} monogram={monogram} />
      </span>
    );
  }

  return (
    <span
      data-vendor-brand={brand}
      title={vendor || meta.label}
      className={cn(
        'inline-grid shrink-0 place-items-center rounded-[3px] border border-border-subtle bg-surface-subtle',
        size === 'xs' && 'size-[16px]',
        size === 'sm' && 'size-[18px]',
        size === 'md' && 'size-[22px]',
        meta.colorClass,
        className,
      )}
    >
      <BrandGlyph brand={brand} size={svgSize} monogram={monogram} />
    </span>
  );
}
