import { safeParse } from 'valibot';
import { authClient } from '@shared/lib/auth-client';
import { authApi } from '@modules/auth/api/auth.api';
import { ApiError } from '@shared/utils/api-errors';
import { API_ERROR_CODES, ERROR_MESSAGES_ES } from '@app/schema/errors';
import {
    UsernameFormatSchema,
    EmailFormatSchema,
    SlugFormatSchema,
    RucFormatSchema,
} from '@app/schema/frontend';
import type { Accessor } from 'solid-js';
import type { TenantRucLookupResponseType } from '@app/schema/dto';

export interface AvailabilityValidatorOptions {
    currentValue?: string | Accessor<string | undefined | null>;
    customMessage?: string;
    enabled?: boolean | Accessor<boolean>;
}

export interface RucAvailabilityValidatorOptions extends AvailabilityValidatorOptions {
    /** Optional callback invoked with SRI public metadata when lookup-ruc succeeds */
    onSriMatch?: (sri: TenantRucLookupResponseType['sri'], ruc: string) => void;
    /** Optional callback invoked when availability resolves (true = available, false = taken) */
    onAvailabilityResult?: (available: boolean, ruc: string) => void;
}

/** Helper to resolve currentValue which might be a string or Accessor */
const resolveValue = (v?: string | Accessor<string | undefined | null>): string | undefined => {
    if (!v) return undefined;
    const raw = typeof v === 'function' ? v() : v;
    return raw?.trim().toLowerCase();
};

const resolveBoolean = (b?: boolean | Accessor<boolean>): boolean => {
    if (b === undefined) return true;
    return typeof b === 'function' ? b() : b;
};

/**
 * Handles API errors strictly and type-safely.
 * - Silent return for abort signals (user typed newer input).
 * - Explicit error message for 429 rate limit or server errors.
 */
const handleAvailabilityError = (err: unknown, signal: AbortSignal): string | undefined => {
    if (signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return undefined;
    }

    if (err instanceof ApiError) {
        if (err.code === API_ERROR_CODES.TOO_MANY_REQUESTS) {
            return err.message || ERROR_MESSAGES_ES.TOO_MANY_REQUESTS;
        }
        return err.message;
    }

    return undefined;
};

const AVAILABILITY_CACHE_TTL_MS = 60_000;
const AVAILABILITY_TIMEOUT_MS = 5_000;

interface CachedValidationResult {
    value: string;
    error: string | undefined;
    expiresAt: number;
}

/**
 * Links TanStack Form's AbortSignal with a 5s network timeout so a stalled
 * availability check can never leave the form stuck in `isValidating = true`.
 */
function withTimeoutSignal(parentSignal: AbortSignal, timeoutMs = AVAILABILITY_TIMEOUT_MS): {
    signal: AbortSignal;
    cleanup: () => void;
} {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (parentSignal.aborted) {
        controller.abort();
    } else {
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return {
        signal: controller.signal,
        cleanup: () => {
            clearTimeout(timer);
            parentSignal.removeEventListener('abort', onParentAbort);
        },
    };
}

/**
 * Validates username availability via Better-Auth client.
 * Memoizes the last verified value (60s TTL) so TanStack Form `handleSubmit()`
 * never re-triggers redundant HTTP requests or loading glitches on already-verified fields.
 */
export const createUsernameAvailabilityValidator = (options?: AvailabilityValidatorOptions) => {
    let lastChecked: CachedValidationResult | null = null;

    return async ({ value, signal }: { value: unknown; signal: AbortSignal }): Promise<string | undefined> => {
        if (!resolveBoolean(options?.enabled)) return undefined;

        const val = typeof value === 'string' ? value.trim().toLowerCase() : '';

        // 1. Synchronous Valibot validation check — prevents unnecessary network calls!
        const parsed = safeParse(UsernameFormatSchema, val);
        if (!parsed.success) {
            return undefined; // Format errors are handled by synchronous schema on onChange
        }

        // 2. Exemption check for unchanged current value
        const current = resolveValue(options?.currentValue);
        if (current && val === current) {
            return undefined;
        }

        // 3. Return memoized result immediately (0ms, no spinner glitch on form submit)
        if (lastChecked && lastChecked.value === val && Date.now() < lastChecked.expiresAt) {
            return lastChecked.error;
        }

        // 4. Network availability check with 5s timeout guard
        const { signal: reqSignal, cleanup } = withTimeoutSignal(signal);
        try {
            const res = await authClient.isUsernameAvailable(
                { username: val },
                { signal: reqSignal }
            );
            if (signal.aborted) return undefined;
            if (res.error) {
                if (res.error.status === 429) {
                    return ERROR_MESSAGES_ES.TOO_MANY_REQUESTS;
                }
                return undefined;
            }
            const errorMsg = res.data && !res.data.available
                ? (options?.customMessage || 'El nombre de usuario ya está en uso')
                : undefined;
            lastChecked = { value: val, error: errorMsg, expiresAt: Date.now() + AVAILABILITY_CACHE_TTL_MS };
            return errorMsg;
        } catch (err: unknown) {
            return handleAvailabilityError(err, reqSignal);
        } finally {
            cleanup();
        }
    };
};

/**
 * Validates email availability via tenant check endpoint.
 * Memoizes verified results (60s TTL) so form submission never re-fetches verified emails.
 */
export const createEmailAvailabilityValidator = (options?: AvailabilityValidatorOptions) => {
    let lastChecked: CachedValidationResult | null = null;

    return async ({ value, signal }: { value: unknown; signal: AbortSignal }): Promise<string | undefined> => {
        if (!resolveBoolean(options?.enabled)) return undefined;

        const val = typeof value === 'string' ? value.trim().toLowerCase() : '';

        // 1. Synchronous Valibot validation check — prevents unnecessary network calls!
        const parsed = safeParse(EmailFormatSchema, val);
        if (!parsed.success) {
            return undefined;
        }

        // 2. Exemption check for unchanged current value
        const current = resolveValue(options?.currentValue);
        if (current && val === current) {
            return undefined;
        }

        // 3. Return memoized result immediately (0ms, no spinner glitch on form submit)
        if (lastChecked && lastChecked.value === val && Date.now() < lastChecked.expiresAt) {
            return lastChecked.error;
        }

        // 4. Network availability check with 5s timeout guard
        const { signal: reqSignal, cleanup } = withTimeoutSignal(signal);
        try {
            const res = await authApi.checkEmail(val, reqSignal);
            if (signal.aborted) return undefined;
            const errorMsg = !res.available
                ? (options?.customMessage || 'El correo electrónico ya está registrado')
                : undefined;
            lastChecked = { value: val, error: errorMsg, expiresAt: Date.now() + AVAILABILITY_CACHE_TTL_MS };
            return errorMsg;
        } catch (err) {
            return handleAvailabilityError(err, reqSignal);
        } finally {
            cleanup();
        }
    };
};

/**
 * Validates subdomain (slug) availability via tenant check endpoint.
 * Memoizes verified results (60s TTL) so Step 2 submission never re-fetches verified slugs.
 */
export const createSlugAvailabilityValidator = (options?: AvailabilityValidatorOptions) => {
    let lastChecked: CachedValidationResult | null = null;

    return async ({ value, signal }: { value: unknown; signal: AbortSignal }): Promise<string | undefined> => {
        if (!resolveBoolean(options?.enabled)) return undefined;

        const val = typeof value === 'string' ? value.trim().toLowerCase() : '';

        // 1. Synchronous Valibot validation check — prevents unnecessary network calls!
        const parsed = safeParse(SlugFormatSchema, val);
        if (!parsed.success) {
            return undefined;
        }

        // 2. Exemption check for unchanged current value
        const current = resolveValue(options?.currentValue);
        if (current && val === current) {
            return undefined;
        }

        // 3. Return memoized result immediately
        if (lastChecked && lastChecked.value === val && Date.now() < lastChecked.expiresAt) {
            return lastChecked.error;
        }

        // 4. Network availability check with 5s timeout guard
        const { signal: reqSignal, cleanup } = withTimeoutSignal(signal);
        try {
            const res = await authApi.checkSlug(val, reqSignal);
            if (signal.aborted) return undefined;
            const errorMsg = !res.available
                ? (options?.customMessage || 'El subdominio ya está en uso')
                : undefined;
            lastChecked = { value: val, error: errorMsg, expiresAt: Date.now() + AVAILABILITY_CACHE_TTL_MS };
            return errorMsg;
        } catch (err) {
            return handleAvailabilityError(err, reqSignal);
        } finally {
            cleanup();
        }
    };
};

/**
 * Validates RUC (13 numeric digits) availability via tenant check/lookup endpoint.
 * When `onSriMatch` is provided, calls `/api/tenants/lookup-ruc/:ruc` in a single request
 * to validate availability AND auto-fill public SRI data gracefully.
 * Memoizes verified results (60s TTL) to eliminate re-validation glitches on step submit.
 */
export const createRucAvailabilityValidator = (options?: RucAvailabilityValidatorOptions) => {
    let lastChecked: CachedValidationResult | null = null;

    return async ({ value, signal }: { value: unknown; signal: AbortSignal }): Promise<string | undefined> => {
        if (!resolveBoolean(options?.enabled)) return undefined;

        const val = typeof value === 'string' ? value.trim() : '';

        // 1. Synchronous Valibot validation check — prevents unnecessary network calls!
        const parsed = safeParse(RucFormatSchema, val);
        if (!parsed.success) {
            return undefined;
        }

        // 2. Exemption check for unchanged current value
        const current = resolveValue(options?.currentValue);
        if (current && val.toLowerCase() === current) {
            return undefined;
        }

        // 3. Return memoized result immediately
        if (lastChecked && lastChecked.value === val && Date.now() < lastChecked.expiresAt) {
            return lastChecked.error;
        }

        // 4. Network availability (+ optional SRI lookup in the same request) with 5s timeout guard
        const { signal: reqSignal, cleanup } = withTimeoutSignal(signal);
        try {
            if (options?.onSriMatch) {
                const res = await authApi.lookupRuc(val, reqSignal);
                if (signal.aborted) return undefined;
                options.onAvailabilityResult?.(res.available, val);
                const errorMsg = !res.available
                    ? (options.customMessage || 'El RUC ya está registrado')
                    : undefined;
                lastChecked = { value: val, error: errorMsg, expiresAt: Date.now() + AVAILABILITY_CACHE_TTL_MS };
                if (!errorMsg) {
                    options.onSriMatch(res.sri ?? null, val);
                }
                return errorMsg;
            }

            const res = await authApi.checkRuc(val, reqSignal);
            if (signal.aborted) return undefined;
            options?.onAvailabilityResult?.(res.available, val);
            const errorMsg = !res.available
                ? (options?.customMessage || 'El RUC ya está registrado')
                : undefined;
            lastChecked = { value: val, error: errorMsg, expiresAt: Date.now() + AVAILABILITY_CACHE_TTL_MS };
            return errorMsg;
        } catch (err) {
            return handleAvailabilityError(err, reqSignal);
        } finally {
            cleanup();
        }
    };
};
