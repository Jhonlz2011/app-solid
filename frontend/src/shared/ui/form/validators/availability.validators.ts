import { createSignal, onCleanup, type Accessor } from 'solid-js';
import { safeParse, type BaseIssue, type BaseSchema } from 'valibot';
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

const AVAILABILITY_CACHE_TTL_MS = 60_000;
const AVAILABILITY_TIMEOUT_MS = 5_000;
const AVAILABILITY_CACHE_MAX_SIZE = 100;

interface CachedResult {
    error: string | undefined;
    sri?: TenantRucLookupResponseType['sri'];
    expiresAt: number;
}

/**
 * Module-level bounded TTL cache — immune to SolidJS JSX getter re-evaluation.
 * Keys follow `${kind}:${normalizedValue}`.
 */
const globalAvailabilityCache = new Map<string, CachedResult>();

function getCached(kind: string, normalizedValue: string): CachedResult | null {
    const key = `${kind}:${normalizedValue}`;
    const entry = globalAvailabilityCache.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
        globalAvailabilityCache.delete(key);
        return null;
    }
    return entry;
}

function setCached(
    kind: string,
    normalizedValue: string,
    error: string | undefined,
    sri?: TenantRucLookupResponseType['sri'],
): void {
    if (globalAvailabilityCache.size >= AVAILABILITY_CACHE_MAX_SIZE) {
        const oldestKey = globalAvailabilityCache.keys().next().value;
        if (oldestKey) globalAvailabilityCache.delete(oldestKey);
    }
    globalAvailabilityCache.set(`${kind}:${normalizedValue}`, {
        error,
        sri,
        expiresAt: Date.now() + AVAILABILITY_CACHE_TTL_MS,
    });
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
 * - Silent return for abort signals (user typed newer input or timeout fired).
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

/**
 * Links an optional parent AbortSignal with a 5s network timeout so a stalled
 * availability check can never leave any UI indicator frozen.
 */
function withTimeoutSignal(parentSignal?: AbortSignal, timeoutMs = AVAILABILITY_TIMEOUT_MS): {
    signal: AbortSignal;
    cleanup: () => void;
} {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (parentSignal) {
        if (parentSignal.aborted) {
            controller.abort();
        } else {
            parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return {
        signal: controller.signal,
        cleanup: () => {
            clearTimeout(timer);
            parentSignal?.removeEventListener('abort', onParentAbort);
        },
    };
}

// ============================================================================
// REACTIVE AVAILABILITY CONTROLLER (Zero-Glitch SolidJS Primitive)
// ============================================================================

export type AvailabilityStatus = 'idle' | 'checking' | 'available' | 'taken';

export interface CreateAvailabilityCheckOptions {
    kind: 'username' | 'email' | 'slug' | 'ruc';
    formatSchema: BaseSchema<unknown, unknown, BaseIssue<unknown>>;
    debounceMs?: number;
    enabled?: boolean | Accessor<boolean>;
    currentValue?: string | Accessor<string | undefined | null>;
    fetchCheck: (normalizedValue: string, signal: AbortSignal) => Promise<{
        error: string | undefined;
        sri?: TenantRucLookupResponseType['sri'];
    }>;
    onResolved?: (result: {
        value: string;
        available: boolean;
        error: string | undefined;
        sri?: TenantRucLookupResponseType['sri'];
    }) => void;
}

export interface AvailabilityController {
    status: Accessor<AvailabilityStatus>;
    error: Accessor<string | undefined>;
    isChecking: Accessor<boolean>;
    isAvailable: Accessor<boolean>;
    /** Triggered on input change — debounces silently (no spinner while typing) and uses 60s cache. */
    check: (rawValue: string) => void;
    /**
     * Triggered on form submit before advancing steps.
     * Returns immediately in 0ms (no spinner, no HTTP) if the current value is already verified.
     * Returns error string if taken/rate-limited, or undefined if available/exempt.
     */
    ensureChecked: (rawValue: string) => Promise<string | undefined>;
    reset: () => void;
}

/**
 * Fine-grained SolidJS reactive primitive for remote availability checks.
 *
 * Solves two root bugs of TanStack Form's `onChangeAsync` + `asyncDebounceMs`:
 * 1. Never turns on a loading spinner during the 350ms typing debounce (only during actual HTTP flight).
 * 2. Never re-triggers a 350ms debounce + spinner when `handleSubmit()` advances steps on already-verified fields.
 */
export function createAvailabilityCheck(options: CreateAvailabilityCheckOptions): AvailabilityController {
    const debounceMs = options.debounceMs ?? 350;
    const [status, setStatus] = createSignal<AvailabilityStatus>('idle');
    const [error, setError] = createSignal<string | undefined>(undefined);

    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    let activeAbort: AbortController | null = null;
    let inFlightValue: string | null = null;
    let inFlightPromise: Promise<string | undefined> | null = null;
    let lastCheckedValue = '';

    const cancelPending = () => {
        if (debounceTimer !== undefined) {
            clearTimeout(debounceTimer);
            debounceTimer = undefined;
        }
        if (activeAbort) {
            activeAbort.abort();
            activeAbort = null;
        }
        inFlightValue = null;
        inFlightPromise = null;
    };

    onCleanup(cancelPending);

    const normalize = (raw: string) =>
        options.kind === 'ruc' ? raw.trim() : raw.trim().toLowerCase();

    const executeFetch = (val: string): Promise<string | undefined> => {
        // Deduplicate if the exact same value is already in flight
        if (inFlightPromise && inFlightValue === val) {
            return inFlightPromise;
        }

        cancelPending();
        const controller = new AbortController();
        activeAbort = controller;
        inFlightValue = val;
        lastCheckedValue = val;

        setStatus('checking');
        setError(undefined);

        const promise = (async (): Promise<string | undefined> => {
            const { signal: reqSignal, cleanup } = withTimeoutSignal(controller.signal);
            try {
                const res = await options.fetchCheck(val, reqSignal);
                if (controller.signal.aborted) return undefined;

                setCached(options.kind, val, res.error, res.sri);
                if (res.error) {
                    setStatus('taken');
                    setError(res.error);
                } else {
                    setStatus('available');
                    setError(undefined);
                }
                options.onResolved?.({
                    value: val,
                    available: !res.error,
                    error: res.error,
                    sri: res.sri,
                });
                return res.error;
            } catch (err) {
                if (controller.signal.aborted) return undefined;
                const msg = handleAvailabilityError(err, reqSignal);
                if (msg) {
                    setStatus('taken');
                    setError(msg);
                    return msg;
                }
                setStatus('idle');
                setError(undefined);
                return undefined;
            } finally {
                cleanup();
                if (activeAbort === controller) {
                    activeAbort = null;
                    inFlightValue = null;
                    inFlightPromise = null;
                }
            }
        })();

        inFlightPromise = promise;
        return promise;
    };

    const check = (rawValue: string) => {
        if (!resolveBoolean(options.enabled)) {
            cancelPending();
            setStatus('idle');
            setError(undefined);
            return;
        }

        const val = normalize(rawValue);
        const parsed = safeParse(options.formatSchema, val);
        if (!parsed.success) {
            cancelPending();
            lastCheckedValue = '';
            setStatus('idle');
            setError(undefined);
            return;
        }

        const current = resolveValue(options.currentValue);
        if (current && val.toLowerCase() === current) {
            cancelPending();
            lastCheckedValue = val;
            setStatus('idle');
            setError(undefined);
            return;
        }

        // Instant 0ms cache hit — zero debounce, zero spinner, zero network request
        const cached = getCached(options.kind, val);
        if (cached) {
            cancelPending();
            lastCheckedValue = val;
            if (cached.error) {
                setStatus('taken');
                setError(cached.error);
            } else {
                setStatus('available');
                setError(undefined);
            }
            options.onResolved?.({
                value: val,
                available: !cached.error,
                error: cached.error,
                sri: cached.sri,
            });
            return;
        }

        // Already in-flight for this exact value
        if (inFlightValue === val) return;

        // Silent debounce — keep status 'idle' (NO spinner while typing)
        cancelPending();
        setStatus('idle');
        setError(undefined);

        debounceTimer = setTimeout(() => {
            debounceTimer = undefined;
            void executeFetch(val);
        }, debounceMs);
    };

    const ensureChecked = async (rawValue: string): Promise<string | undefined> => {
        if (!resolveBoolean(options.enabled)) return undefined;

        const val = normalize(rawValue);
        const parsed = safeParse(options.formatSchema, val);
        if (!parsed.success) return undefined;

        const current = resolveValue(options.currentValue);
        if (current && val.toLowerCase() === current) return undefined;

        // 0ms synchronous return if already cached or verified
        const cached = getCached(options.kind, val);
        if (cached) {
            lastCheckedValue = val;
            if (cached.error) {
                setStatus('taken');
                setError(cached.error);
            } else {
                setStatus('available');
                setError(undefined);
            }
            return cached.error;
        }

        // If user pasted and pressed Enter before debounce elapsed, run immediately
        return executeFetch(val);
    };

    const reset = () => {
        cancelPending();
        lastCheckedValue = '';
        setStatus('idle');
        setError(undefined);
    };

    return {
        status,
        error,
        isChecking: () => status() === 'checking',
        isAvailable: () => status() === 'available' && lastCheckedValue.length > 0,
        check,
        ensureChecked,
        reset,
    };
}

// ============================================================================
// CONVENIENCE FACTORIES FOR AUTH & COMPANY FIELDS
// ============================================================================

export function createUsernameAvailabilityCheck(options?: AvailabilityValidatorOptions) {
    return createAvailabilityCheck({
        kind: 'username',
        formatSchema: UsernameFormatSchema,
        enabled: options?.enabled,
        currentValue: options?.currentValue,
        fetchCheck: async (val, signal) => {
            const res = await authClient.isUsernameAvailable({ username: val }, { signal });
            if (res.error) {
                if (res.error.status === 429) {
                    return { error: ERROR_MESSAGES_ES.TOO_MANY_REQUESTS };
                }
                return { error: undefined };
            }
            const taken = Boolean(res.data && !res.data.available);
            return { error: taken ? (options?.customMessage || 'Usuario ya está en uso') : undefined };
        },
    });
}

export function createEmailAvailabilityCheck(options?: AvailabilityValidatorOptions) {
    return createAvailabilityCheck({
        kind: 'email',
        formatSchema: EmailFormatSchema,
        enabled: options?.enabled,
        currentValue: options?.currentValue,
        fetchCheck: async (val, signal) => {
            const res = await authApi.checkEmail(val, signal);
            return { error: !res.available ? (options?.customMessage || 'Correo ya está registrado') : undefined };
        },
    });
}

export function createSlugAvailabilityCheck(options?: AvailabilityValidatorOptions) {
    return createAvailabilityCheck({
        kind: 'slug',
        formatSchema: SlugFormatSchema,
        enabled: options?.enabled,
        currentValue: options?.currentValue,
        fetchCheck: async (val, signal) => {
            const res = await authApi.checkSlug(val, signal);
            return { error: !res.available ? (options?.customMessage || 'Subdominio ya está en uso') : undefined };
        },
    });
}

export function createRucAvailabilityCheck(options?: RucAvailabilityValidatorOptions) {
    return createAvailabilityCheck({
        kind: 'ruc',
        formatSchema: RucFormatSchema,
        enabled: options?.enabled,
        currentValue: options?.currentValue,
        fetchCheck: async (val, signal) => {
            if (options?.onSriMatch) {
                const res = await authApi.lookupRuc(val, signal);
                return {
                    error: !res.available ? (options.customMessage || 'RUC ya está registrado') : undefined,
                    sri: res.sri ?? null,
                };
            }
            const res = await authApi.checkRuc(val, signal);
            return {
                error: !res.available ? (options?.customMessage || 'RUC ya está registrado') : undefined,
            };
        },
        onResolved: ({ value, available, sri }) => {
            options?.onAvailabilityResult?.(available, value);
            if (available && options?.onSriMatch) {
                options.onSriMatch(sri ?? null, value);
            }
        },
    });
}

// ============================================================================
// LEGACY TANSTACK FORM ASYNC VALIDATORS (Profile / Settings compatibility)
// Backed by the same module-level 60s TTL cache + 5s timeout guard.
// ============================================================================

export const createUsernameAvailabilityValidator = (options?: AvailabilityValidatorOptions) => {
    return async ({ value, signal }: { value: unknown; signal: AbortSignal }): Promise<string | undefined> => {
        if (!resolveBoolean(options?.enabled)) return undefined;
        const val = typeof value === 'string' ? value.trim().toLowerCase() : '';
        if (!safeParse(UsernameFormatSchema, val).success) return undefined;
        const current = resolveValue(options?.currentValue);
        if (current && val === current) return undefined;

        const cached = getCached('username', val);
        if (cached) return cached.error;

        const { signal: reqSignal, cleanup } = withTimeoutSignal(signal);
        try {
            const res = await authClient.isUsernameAvailable({ username: val }, { signal: reqSignal });
            if (signal.aborted) return undefined;
            if (res.error) {
                return res.error.status === 429 ? ERROR_MESSAGES_ES.TOO_MANY_REQUESTS : undefined;
            }
            const errorMsg = res.data && !res.data.available
                ? (options?.customMessage || 'Usuario ya está en uso')
                : undefined;
            setCached('username', val, errorMsg);
            return errorMsg;
        } catch (err: unknown) {
            return handleAvailabilityError(err, reqSignal);
        } finally {
            cleanup();
        }
    };
};

export const createEmailAvailabilityValidator = (options?: AvailabilityValidatorOptions) => {
    return async ({ value, signal }: { value: unknown; signal: AbortSignal }): Promise<string | undefined> => {
        if (!resolveBoolean(options?.enabled)) return undefined;
        const val = typeof value === 'string' ? value.trim().toLowerCase() : '';
        if (!safeParse(EmailFormatSchema, val).success) return undefined;
        const current = resolveValue(options?.currentValue);
        if (current && val === current) return undefined;

        const cached = getCached('email', val);
        if (cached) return cached.error;

        const { signal: reqSignal, cleanup } = withTimeoutSignal(signal);
        try {
            const res = await authApi.checkEmail(val, reqSignal);
            if (signal.aborted) return undefined;
            const errorMsg = !res.available
                ? (options?.customMessage || 'Correo ya está registrado')
                : undefined;
            setCached('email', val, errorMsg);
            return errorMsg;
        } catch (err) {
            return handleAvailabilityError(err, reqSignal);
        } finally {
            cleanup();
        }
    };
};

export const createSlugAvailabilityValidator = (options?: AvailabilityValidatorOptions) => {
    return async ({ value, signal }: { value: unknown; signal: AbortSignal }): Promise<string | undefined> => {
        if (!resolveBoolean(options?.enabled)) return undefined;
        const val = typeof value === 'string' ? value.trim().toLowerCase() : '';
        if (!safeParse(SlugFormatSchema, val).success) return undefined;
        const current = resolveValue(options?.currentValue);
        if (current && val === current) return undefined;

        const cached = getCached('slug', val);
        if (cached) return cached.error;

        const { signal: reqSignal, cleanup } = withTimeoutSignal(signal);
        try {
            const res = await authApi.checkSlug(val, reqSignal);
            if (signal.aborted) return undefined;
            const errorMsg = !res.available
                ? (options?.customMessage || 'Subdominio ya está en uso')
                : undefined;
            setCached('slug', val, errorMsg);
            return errorMsg;
        } catch (err) {
            return handleAvailabilityError(err, reqSignal);
        } finally {
            cleanup();
        }
    };
};

export const createRucAvailabilityValidator = (options?: RucAvailabilityValidatorOptions) => {
    return async ({ value, signal }: { value: unknown; signal: AbortSignal }): Promise<string | undefined> => {
        if (!resolveBoolean(options?.enabled)) return undefined;
        const val = typeof value === 'string' ? value.trim() : '';
        if (!safeParse(RucFormatSchema, val).success) return undefined;
        const current = resolveValue(options?.currentValue);
        if (current && val.toLowerCase() === current) return undefined;

        const cached = getCached('ruc', val);
        if (cached) {
            options?.onAvailabilityResult?.(!cached.error, val);
            if (!cached.error && options?.onSriMatch) options.onSriMatch(cached.sri ?? null, val);
            return cached.error;
        }

        const { signal: reqSignal, cleanup } = withTimeoutSignal(signal);
        try {
            if (options?.onSriMatch) {
                const res = await authApi.lookupRuc(val, reqSignal);
                if (signal.aborted) return undefined;
                options.onAvailabilityResult?.(res.available, val);
                const errorMsg = !res.available
                    ? (options?.customMessage || 'RUC ya está registrado')
                    : undefined;
                setCached('ruc', val, errorMsg, res.sri ?? null);
                if (!errorMsg) options.onSriMatch(res.sri ?? null, val);
                return errorMsg;
            }

            const res = await authApi.checkRuc(val, reqSignal);
            if (signal.aborted) return undefined;
            options?.onAvailabilityResult?.(res.available, val);
            const errorMsg = !res.available
                ? (options?.customMessage || 'RUC ya está registrado')
                : undefined;
            setCached('ruc', val, errorMsg);
            return errorMsg;
        } catch (err) {
            return handleAvailabilityError(err, reqSignal);
        } finally {
            cleanup();
        }
    };
};
