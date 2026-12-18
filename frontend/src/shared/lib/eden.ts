import { treaty } from '@elysiajs/eden';
import type { App } from '@backend/server';

// Generates a unique ID for this tab instance.
export const clientId = (() => {
    try {
        return crypto.randomUUID();
    } catch {
        return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    }
})();

import { setOnlineStatus, reportNetworkFailure } from '@shared/hooks/useOnlineStatus';
import { getApiUrl } from '../config/runtime-env';

const rawBase = getApiUrl();

const customFetcher = (async (url: RequestInfo | URL, options?: RequestInit) => {
    // Automatically inject client ID and tenant context to all requests
    const headers = new Headers(options?.headers);
    headers.set('x-client-id', clientId);

    try {
        const response = await fetch(url, {
            ...options,
            headers,
            credentials: 'include',
        });
        // Si la llamada tuvo éxito, nos aseguramos de marcar el estado como conectado
        setOnlineStatus(true);
        // GLOBAL 401 INTERCEPTOR (Catches API drops before TanStack Query morphs them)
        if (response.status === 401) {
            const publicAuthPaths = ['/login', '/register', '/verify-email', '/accept-invitation', '/forgot-password', '/reset-password'];
            if (typeof window !== 'undefined' && !publicAuthPaths.some(p => window.location.pathname.startsWith(p))) {
                window.dispatchEvent(new CustomEvent('auth:unauthorized'));
            }
        }
        return response;
    } catch (error) {
        // Never treat explicitly aborted requests (step changes, debounced checks, timeouts) as offline
        const isAborted = Boolean(options?.signal?.aborted)
            || (error instanceof DOMException && error.name === 'AbortError');
        if (!isAborted && error instanceof TypeError) {
            // Confirm against /api/health before flipping global offline mode
            reportNetworkFailure();
        }
        throw error;
    }
}) as typeof fetch;

const client = treaty<App>(rawBase, {
    fetcher: customFetcher,
});

export const api = client.api;
