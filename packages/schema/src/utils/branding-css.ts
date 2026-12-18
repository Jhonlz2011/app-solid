import { getContrastColor, isHexColor } from './color';
import { THEME_PRESETS, DEFAULT_THEME_KEY } from './theme-presets';
import { BRANDING_DEFAULTS } from './branding-defaults';

/**
 * Canonical list of tenant branding CSS custom properties applied to `:root`.
 * Single source of truth shared across SSR (`spa-renderer`), runtime (`branding.store`),
 * and pre-JS fallback (`generate-branding-fallback`).
 */
export const BRANDING_CSS_VAR_KEYS = [
    '--primary',
    '--on-primary',
    '--secondary',
    '--on-secondary',
    '--bg-light-val',
    '--bg-dark-val',
    '--surface-light-val',
    '--surface-dark-val',
    '--card-light-val',
    '--card-dark-val',
    '--card-alt-light-val',
    '--card-alt-dark-val',
    '--border-light-val',
    '--border-dark-val',
] as const;

export type BrandingCssVarKey = (typeof BRANDING_CSS_VAR_KEYS)[number];
export type BrandingCssVars = Record<BrandingCssVarKey, string>;

/**
 * Validates an asset URL (logoUrl / loginBgUrl) to block javascript:, data:,
 * protocol-relative URLs, and HTML/CSS url() breakouts.
 */
export function isSafeAssetUrl(url: string | null | undefined): url is string {
    if (!url || typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed || /["'()\s<>\\]/.test(trimmed)) return false;
    return trimmed.startsWith('https://') || (trimmed.startsWith('/') && !trimmed.startsWith('//'));
}

/**
 * Computes all 14 tenant CSS custom properties from primary and secondary colors
 * with strict hex validation and contrast calculation.
 */
export function computeBrandingCssVars(
    primaryColor?: string | null,
    themeColor?: string | null,
): BrandingCssVars {
    const safePrimary = primaryColor && isHexColor(primaryColor)
        ? primaryColor
        : BRANDING_DEFAULTS.primaryColor;
    const safeTheme = themeColor && isHexColor(themeColor)
        ? themeColor
        : BRANDING_DEFAULTS.themeColor;

    const theme = THEME_PRESETS[safeTheme] || THEME_PRESETS[DEFAULT_THEME_KEY];

    return {
        '--primary': safePrimary,
        '--on-primary': getContrastColor(safePrimary),
        '--secondary': safeTheme,
        '--on-secondary': getContrastColor(safeTheme),
        '--bg-light-val': theme.bgLight,
        '--bg-dark-val': theme.bgDark,
        '--surface-light-val': theme.surfaceLight,
        '--surface-dark-val': theme.surfaceDark,
        '--card-light-val': theme.cardLight,
        '--card-dark-val': theme.cardDark,
        '--card-alt-light-val': theme.cardAltLight,
        '--card-alt-dark-val': theme.cardAltDark,
        '--border-light-val': theme.borderLight,
        '--border-dark-val': theme.borderDark,
    };
}

/**
 * Formats tenant CSS custom properties as CSS declarations ready for `<style>:root { ... }</style>`.
 */
export function serializeBrandingCssVars(
    primaryColor?: string | null,
    themeColor?: string | null,
): string {
    const vars = computeBrandingCssVars(primaryColor, themeColor);
    return BRANDING_CSS_VAR_KEYS.map((key) => `    ${key}: ${vars[key]};`).join('\n');
}
