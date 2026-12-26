import { describe, expect, it } from 'bun:test';
import { Elysia } from 'elysia';
import { injectTenantConfig } from '../src/core/db/db';
import { getCurrentUsagePeriodKey } from '../src/modules/saas/entitlements.service';
import { isValidInternalSpaRequest } from '../src/core/spa/spa-renderer.service';
import {
    TenantHandoffConsumeBodySchema,
    MfaVerifyBodySchema,
} from '@app/schema/backend';

describe('Phase 3 (P2) — RLS consolidation, SaaS period keys & security contracts', () => {
    it('injectTenantConfig executes a single consolidated SQL statement for all context vars', async () => {
        const queries: unknown[] = [];
        const fakeTx = {
            execute: async (query: unknown) => {
                queries.push(query);
            },
        };

        await injectTenantConfig(fakeTx, {
            companyId: 42,
            userId: 'user-123',
            ipAddress: '190.152.10.5',
        });

        expect(queries).toHaveLength(1);
    });

    it('injectTenantConfig executes zero SQL statements when context is empty', async () => {
        const queries: unknown[] = [];
        const fakeTx = {
            execute: async (query: unknown) => {
                queries.push(query);
            },
        };

        await injectTenantConfig(fakeTx, {});
        expect(queries).toHaveLength(0);
    });

    it('getCurrentUsagePeriodKey returns YYYY for YEARLY and YYYY-MM for MONTHLY', () => {
        const sampleDate = new Date('2026-09-15T12:00:00Z');
        expect(getCurrentUsagePeriodKey('MONTHLY', sampleDate)).toBe('2026-09');
        expect(getCurrentUsagePeriodKey('YEARLY', sampleDate)).toBe('2026');
    });

    it('isValidInternalSpaRequest enforces X-Internal-Spa and optional timing-safe secret in production', () => {
        const devReq = new Request('https://dev.zelys.app/dashboard');
        expect(isValidInternalSpaRequest(devReq, 'top-secret', false)).toBe(true);

        const missingHeader = new Request('https://dev.zelys.app/dashboard');
        expect(isValidInternalSpaRequest(missingHeader, '', true)).toBe(false);

        const headerOnlyNoSecret = new Request('https://dev.zelys.app/dashboard', {
            headers: { 'x-internal-spa': 'true' },
        });
        expect(isValidInternalSpaRequest(headerOnlyNoSecret, '', true)).toBe(true);

        const wrongSecret = new Request('https://dev.zelys.app/dashboard', {
            headers: {
                'x-internal-spa': 'true',
                'x-internal-spa-secret': 'wrong-secret',
            },
        });
        expect(isValidInternalSpaRequest(wrongSecret, 'expected-secret', true)).toBe(false);

        const missingSecretWhenConfigured = new Request('https://dev.zelys.app/dashboard', {
            headers: { 'x-internal-spa': 'true' },
        });
        expect(isValidInternalSpaRequest(missingSecretWhenConfigured, 'expected-secret', true)).toBe(false);

        const matchingSecret = new Request('https://dev.zelys.app/dashboard', {
            headers: {
                'x-internal-spa': 'true',
                'x-internal-spa-secret': 'expected-secret',
            },
        });
        expect(isValidInternalSpaRequest(matchingSecret, 'expected-secret', true)).toBe(true);
    });

    it('TenantHandoffConsumeBodySchema validates non-empty ticket via Elysia', async () => {
        const app = new Elysia().post('/consume', () => ({ ok: true }), {
            body: TenantHandoffConsumeBodySchema,
        });

        const valid = await app.handle(new Request('http://localhost/consume', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ticket: 'abc.def' }),
        }));
        expect(valid.status).toBe(200);

        const empty = await app.handle(new Request('http://localhost/consume', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ticket: '' }),
        }));
        expect(empty.status).toBe(422);

        const missing = await app.handle(new Request('http://localhost/consume', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
        }));
        expect(missing.status).toBe(422);
    });

    it('MfaVerifyBodySchema accepts default, totp, and backup modes and rejects invalid modes', async () => {
        const app = new Elysia().post('/mfa', () => ({ ok: true }), {
            body: MfaVerifyBodySchema,
        });

        const post = (body: Record<string, unknown>) => app.handle(new Request('http://localhost/mfa', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        }));

        expect((await post({ code: '123456' })).status).toBe(200);
        expect((await post({ code: '123456', mode: 'totp' })).status).toBe(200);
        expect((await post({ code: 'ABCD-1234', mode: 'backup' })).status).toBe(200);
        expect((await post({ code: '123456', mode: 'sms' })).status).toBe(422);
        expect((await post({ code: '123', mode: 'totp' })).status).toBe(422);
    });
});
