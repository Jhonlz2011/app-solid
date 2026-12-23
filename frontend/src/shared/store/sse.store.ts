import { createSignal } from 'solid-js';
import { clientId } from '../lib/eden';
import { RealtimeEvents } from '@app/schema/realtime-events';
import { getSseUrl } from '../config/runtime-env';
import { resolveSlugFromHost } from '@app/schema/utils';

// --- CONFIGURATION ---
const SSE_URL = getSseUrl();
// --- GLOBAL STATE ---
const [eventSource, setEventSource] = createSignal<EventSource | null>(null);
const [isConnected, setIsConnected] = createSignal(false);

// --- TIMERS (all tracked centrally so disconnect() never leaves zombie reconnects) ---
const HEARTBEAT_TIMEOUT_MS = 45000; // 45s (servidor emite cada 25s)
let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let offlineCloseTimer: ReturnType<typeof setTimeout> | null = null;

const clearAllTimers = () => {
    if (watchdogTimer) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
    }
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (offlineCloseTimer) {
        clearTimeout(offlineCloseTimer);
        offlineCloseTimer = null;
    }
};

const resetWatchdog = () => {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(() => {
        console.warn('⏱️ SSE Watchdog: Sin respuesta del servidor en 45s. Forzando reconexión...');
        disconnect();
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connect();
        }, 1500);
    }, HEARTBEAT_TIMEOUT_MS);
};

// --- PUBLIC API ---

export const connect = (_legacyToken?: string | null) => {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    const es = eventSource();
    if (es && (es.readyState === EventSource.OPEN || es.readyState === EventSource.CONNECTING)) return;

    try {
        const url = new URL(SSE_URL);
        url.searchParams.set('clientId', clientId);
        // Never send session identifiers or tokens in SSE query strings (authenticates strictly via httpOnly cookies)
        if (typeof window !== 'undefined') {
            const currentSlug = resolveSlugFromHost(window.location.hostname);
            if (currentSlug) url.searchParams.set('slug', currentSlug);
        }

        const newEs = new EventSource(url.toString(), { withCredentials: true });
        setEventSource(newEs);

        newEs.onopen = () => {
            console.log('✅ SSE Connected');
            if (offlineCloseTimer) {
                clearTimeout(offlineCloseTimer);
                offlineCloseTimer = null;
            }
            setIsConnected(true);
            resetWatchdog();

            // Broadcast connection recovery
            window.dispatchEvent(new CustomEvent('sse:connected'));
        };

        // Escuchar heartbeat explícito del servidor
        newEs.addEventListener('heartbeat', () => {
            resetWatchdog();
        });

        // El evento de "conexión" del backend ("event: connected")
        newEs.addEventListener('connected', () => {
            resetWatchdog();
        });

        // Escuchar SOLO los eventos válidos (ignorar diccionario ROOMS)
        const activeCategories = [
            RealtimeEvents.ENTITY,
            RealtimeEvents.USER,
            RealtimeEvents.ROLE,
            RealtimeEvents.COMPANY,
            RealtimeEvents.VEHICLE,
            RealtimeEvents.WAREHOUSE,
            RealtimeEvents.MENU,
        ];
        for (const category of activeCategories) {
            for (const eventName of Object.values(category as Record<string, string>)) {
                newEs.addEventListener(eventName, (event) => {
                    resetWatchdog();
                    try {
                        const parsedData = JSON.parse((event as MessageEvent).data);
                        window.dispatchEvent(new CustomEvent(eventName, { detail: parsedData }));
                    } catch (e) {
                        console.error(`Error parsing SSE event ${eventName}:`, e);
                    }
                });
            }
        }

        // Use a 2s delay before closing SSE on error to tolerate transient network hiccups
        newEs.onerror = () => {
            if (watchdogTimer) {
                clearTimeout(watchdogTimer);
                watchdogTimer = null;
            }
            setIsConnected(false);
            if (offlineCloseTimer) {
                clearTimeout(offlineCloseTimer);
                offlineCloseTimer = null;
            }

            if (typeof navigator !== 'undefined' && !navigator.onLine) {
                offlineCloseTimer = setTimeout(() => {
                    offlineCloseTimer = null;
                    if (!navigator.onLine) {
                        console.log('🔌 SSE: Offline confirmado tras 2s. Cerrando conexión SSE.');
                        if (eventSource() === newEs) {
                            newEs.close();
                            setEventSource(null);
                        }
                    } else {
                        console.log('⚠️ SSE: Red recuperada durante grace period. Manteniendo conexión.');
                    }
                }, 2000);
            } else {
                console.log('⚠️ SSE: Error temporal. Navegador reintentará reconectar.');
            }
        };
    } catch (error) {
        clearAllTimers();
        console.error('Failed to create SSE connection:', error);
    }
};

export const disconnect = () => {
    clearAllTimers();
    eventSource()?.close();
    setEventSource(null);
    setIsConnected(false);
};

export const enableReconnect = () => {
    // No-op. Dejamos que el navegador decida automáticamente.
};

// --- API EXPORTS ---
export const useSSE = () => {
    return {
        eventSource,
        isConnected,
        connect,
        disconnect,
    };
};
