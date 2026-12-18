import { describe, expect, test } from 'bun:test';
import {
    BRANDING_CSS_VAR_KEYS,
    BRANDING_DEFAULTS,
    computeBrandingCssVars,
    isSafeAssetUrl,
    serializeBrandingCssVars,
} from '@app/schema/utils';
import {
    CheckUserEmailResponseSchema,
    RbacUserUpdateBodySchema,
    UserReferencesResponseSchema,
} from '@app/schema/backend';

describe('Shared Branding CSS & Asset URL Utilities (@app/schema/utils)', () => {
    test('isSafeAssetUrl accepts HTTPS and root-relative paths while rejecting XSS / breakouts', () => {
        expect(isSafeAssetUrl('https://cdn.zelys.app/logos/acme.webp')).toBe(true);
        expect(isSafeAssetUrl('/icons/logo-blank-192x192.png')).toBe(true);

        expect(isSafeAssetUrl(null)).toBe(false);
        expect(isSafeAssetUrl(undefined)).toBe(false);
        expect(isSafeAssetUrl('')).toBe(false);
        expect(isSafeAssetUrl('javascript:alert(1)')).toBe(false);
        expect(isSafeAssetUrl('data:image/svg+xml,<svg onload=alert(1)>')).toBe(false);
        expect(isSafeAssetUrl('//evil.com/logo.png')).toBe(false);
        expect(isSafeAssetUrl('https://cdn.zelys.app/a.png") ; background:red')).toBe(false);
        expect(isSafeAssetUrl('https://cdn.zelys.app/<script>.png')).toBe(false);
    });

    test('computeBrandingCssVars produces all 14 vars and safely falls back on invalid hex', () => {
        const valid = computeBrandingCssVars('#10b981', '#3b82f6');
        expect(Object.keys(valid)).toEqual([...BRANDING_CSS_VAR_KEYS]);
        expect(valid['--primary']).toBe('#10b981');
        expect(valid['--secondary']).toBe('#3b82f6');
        expect(valid['--bg-dark-val']).toBe('#020617');

        const fallback = computeBrandingCssVars('red; } body { display:none', 'not-a-color');
        expect(fallback['--primary']).toBe(BRANDING_DEFAULTS.primaryColor);
        expect(fallback['--secondary']).toBe(BRANDING_DEFAULTS.themeColor);

        const serialized = serializeBrandingCssVars('#2563eb', '#64748b');
        for (const key of BRANDING_CSS_VAR_KEYS) {
            expect(serialized).toContain(`${key}:`);
        }
    });

    test('RbacUserUpdateBodySchema only exposes tenant-mutable fields (no global username/email)', () => {
        const props = Object.keys(RbacUserUpdateBodySchema.properties);
        expect(props).toEqual(['roleIds', 'entityId', 'isActive']);
        expect(props).not.toContain('username');
        expect(props).not.toContain('email');

        expect(Object.keys(CheckUserEmailResponseSchema.properties)).toContain('membershipStatus');
        expect(Object.keys(UserReferencesResponseSchema.properties)).toContain('willPurgeStubAccount');
    });
});
