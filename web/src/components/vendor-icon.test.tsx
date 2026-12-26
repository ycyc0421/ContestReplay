import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { inferVendorBrand, VendorIcon } from './vendor-icon';

describe('VendorIcon & inferVendorBrand', () => {
  it('infers all supported vendor brands from explicit vendor and model name fallbacks', () => {
    expect(inferVendorBrand({ vendor: 'openai' })).toBe('openai');
    expect(inferVendorBrand({ requested: 'gpt-5.3-codex' })).toBe('openai');
    expect(inferVendorBrand({ requested: 'o3-mini' })).toBe('openai');
    expect(inferVendorBrand({ vendor: 'anthropic' })).toBe('anthropic');
    expect(inferVendorBrand({ requested: 'claude-sonnet-4-5-20250929' })).toBe('anthropic');
    expect(inferVendorBrand({ vendor: 'google' })).toBe('google');
    expect(inferVendorBrand({ requested: 'gemini-2.5-pro' })).toBe('google');
    expect(inferVendorBrand({ vendor: 'deepseek' })).toBe('deepseek');
    expect(inferVendorBrand({ requested: 'deepseek-r1' })).toBe('deepseek');
    expect(inferVendorBrand({ vendor: 'qwen' })).toBe('qwen');
    expect(inferVendorBrand({ requested: 'qwen3-coder-480b' })).toBe('qwen');
    expect(inferVendorBrand({ vendor: 'xai' })).toBe('xai');
    expect(inferVendorBrand({ requested: 'grok-3-thinking' })).toBe('xai');
    expect(inferVendorBrand({ vendor: 'meta' })).toBe('meta');
    expect(inferVendorBrand({ requested: 'llama-4-maverick' })).toBe('meta');
    expect(inferVendorBrand({ vendor: 'mistral' })).toBe('mistral');
    expect(inferVendorBrand({ requested: 'mistral-large-2.1' })).toBe('mistral');
    expect(inferVendorBrand({ vendor: 'zhipu' })).toBe('zhipu');
    expect(inferVendorBrand({ requested: 'glm-4.5' })).toBe('zhipu');
    expect(inferVendorBrand({ vendor: 'moonshot' })).toBe('moonshot');
    expect(inferVendorBrand({ requested: 'kimi-k2' })).toBe('moonshot');
    expect(inferVendorBrand({ requested: 'acme-solver-v1' })).toBe('custom');
  });

  it('renders pure inline SVG brand marks with zero external image URLs and monogram fallback', () => {
    const { container, rerender } = render(<VendorIcon vendor="openai" requested="gpt-5.3-codex" />);
    expect(container.querySelector('[data-vendor-brand="openai"] svg')).not.toBeNull();
    expect(container.querySelector('img')).toBeNull();

    rerender(<VendorIcon requested="acme-solver-v1" />);
    const fallback = container.querySelector('[data-vendor-brand="custom"]');
    expect(fallback).not.toBeNull();
    expect(fallback?.textContent).toBe('AC');
  });
});
