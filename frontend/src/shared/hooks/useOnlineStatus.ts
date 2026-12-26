import { createSignal } from 'solid-js';
import { onlineManager } from '@tanstack/solid-query';
import { queryClient } from '@shared/lib/queryClient';
import { toast } from 'solid-sonner';
import { getApiUrl } from '@shared/config/runtime-env';

// ─── Estado global ─────────────────────────────────────────────────────────
const [isOnline, setIsOnline] = createSignal(
  typeof navigator !== 'undefined' ? navigator.onLine : true
);

// Grace period: tras reconectar, ignorar intentos de marcar offline por unos segundos
let reconnectGraceUntil = 0;
const GRACE_PERIOD_MS = 5_000;

// Heartbeat: check periódico de conectividad real con backoff progresivo (3s -> 6s -> 15s)
let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
const HEARTBEAT_BACKOFF_MS = [3_000, 6_000, 15_000] as const;
let heartbeatStep = 0;
const HEARTBEAT_TIMEOUT = 4_000; // timeout del fetch

// Single-flight verification before declaring global offline on a single failed fetch
let failureVerifyPromise: Promise<boolean> | null = null;

let isReconnecting = false;
let lastSyncTime = 0;

export function wasRecentlySynchronized(): boolean {
  return Date.now() - lastSyncTime < 5000;
}

// ─── Funciones internas ────────────────────────────────────────────────────

function getHealthUrl(): string {
  return `${getApiUrl()}/api/health`;
}

/** Realiza un check ligero de conectividad real contra /api/health */
async function checkConnectivity(): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), HEARTBEAT_TIMEOUT);
    const response = await fetch(`${getHealthUrl()}?_t=${Date.now()}`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    return response.ok;
  } catch {
    return false;
  }
}

/** Lógica de reconexión atómica: reanudar mutaciones pausadas + una sola invalidación */
function handleReconnect() {
  if (isReconnecting) return;
  if (Date.now() - lastSyncTime < 5000) return; // Debounce 5s

  isReconnecting = true;
  reconnectGraceUntil = Date.now() + GRACE_PERIOD_MS;

  const pausedCount = queryClient
    .getMutationCache()
    .getAll()
    .filter(m => m.state.isPaused).length;

  const completeSync = () => {
    queryClient.invalidateQueries({ refetchType: 'active' });
    lastSyncTime = Date.now();
    isReconnecting = false;
  };

  if (pausedCount > 0) {
    const toastId = toast.loading(
      `Sincronizando ${pausedCount} operación${pausedCount !== 1 ? 'es' : ''} pendiente${pausedCount !== 1 ? 's' : ''}...`
    );
    queryClient.resumePausedMutations().then(() => {
      completeSync();
      toast.success('Todo sincronizado correctamente', { id: toastId, duration: 3000 });
    }).catch(() => {
      completeSync();
      toast.error('Algunas operaciones no pudieron sincronizarse', { id: toastId, duration: 5000 });
    });
  } else {
    completeSync();
  }
}

/** Marca el sistema como online */
function markOnline() {
  if (isOnline()) return; // ya estaba online
  setIsOnline(true);
  onlineManager.setOnline(true);
  handleReconnect();
  stopHeartbeat(); // parar heartbeat, ya estamos online
}

/** Marca el sistema como offline */
function markOffline() {
  if (!isOnline()) return; // ya estaba offline
  reconnectGraceUntil = 0;
  setIsOnline(false);
  onlineManager.setOnline(false);
  startHeartbeat(); // iniciar heartbeat para detectar reconexión automáticamente
}

// ─── Heartbeat ─────────────────────────────────────────────────────────────

function scheduleNextHeartbeat() {
  if (heartbeatTimer || isOnline()) return;
  const delay = HEARTBEAT_BACKOFF_MS[Math.min(heartbeatStep, HEARTBEAT_BACKOFF_MS.length - 1)];
  heartbeatStep += 1;
  heartbeatTimer = setTimeout(async () => {
    heartbeatTimer = null;
    if (isOnline()) return;
    const up = await checkConnectivity();
    if (up) {
      markOnline();
    } else {
      scheduleNextHeartbeat();
    }
  }, delay);
}

function startHeartbeat() {
  if (heartbeatTimer) return; // ya corriendo
  heartbeatStep = 0;
  scheduleNextHeartbeat();
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearTimeout(heartbeatTimer);
    heartbeatTimer = null;
  }
  heartbeatStep = 0;
}

// ─── Registro GLOBAL de listeners (se ejecuta al importar el módulo) ───────

if (typeof window !== 'undefined') {
  const handleOnline = () => {
    // El browser dice que hay red. Verificamos con un health check real.
    checkConnectivity().then(up => {
      if (up) {
        markOnline();
      } else {
        // Hay red pero no internet. Iniciar heartbeat para re-verificar.
        startHeartbeat();
      }
    });
  };

  const handleOffline = () => {
    markOffline();
  };

  // Al regresar a la pestaña (ej. vuelta de redirect OAuth Microsoft/Google),
  // si quedó marcado offline por transición de red, verificar inmediatamente.
  const handleVisibilityChange = () => {
    if (document.visibilityState === 'visible' && !isOnline() && navigator.onLine) {
      checkConnectivity().then((up) => {
        if (up) markOnline();
      });
    }
  };

  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', handleOffline);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  // Si arrancamos offline, iniciar heartbeat
  const initialOfflineTimer = !navigator.onLine
    ? setTimeout(() => markOffline(), 0)
    : null;

  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (initialOfflineTimer !== null) clearTimeout(initialOfflineTimer);
      stopHeartbeat();
    });
  }
}

// ─── API pública ───────────────────────────────────────────────────────────

/**
 * Hook reactivo para obtener el estado de conexión.
 * Solo devuelve el signal, los listeners ya están registrados a nivel de módulo.
 */
export function useOnlineStatus() {
  return isOnline;
}

/**
 * Permite cambiar el estado de conexión explícitamente (ej. OfflineBanner "Reintentar" o respuesta HTTP exitosa).
 * Respeta el grace period post-reconexión para evitar flicker.
 */
export function setOnlineStatus(online: boolean) {
  if (online) {
    markOnline();
  } else {
    // Respetar grace period
    if (Date.now() < reconnectGraceUntil) return;
    markOffline();
  }
}

/**
 * Reporta un error de red en un fetch individual (ej. Eden fetcher).
 * Evita falsos positivos de "Modo sin conexión" causados por aborts, resets HTTP/2 o fallos de un endpoint:
 * - Si el navegador ya reporta `navigator.onLine === false`, marca offline de inmediato.
 * - Si `navigator.onLine === true`, confirma contra `/api/health` (single-flight) antes de cambiar a offline.
 */
export function reportNetworkFailure(): void {
  if (!isOnline()) return;
  if (Date.now() < reconnectGraceUntil) return;

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    markOffline();
    return;
  }

  if (failureVerifyPromise) return;
  failureVerifyPromise = checkConnectivity()
    .then((up) => {
      if (!up && Date.now() >= reconnectGraceUntil) {
        markOffline();
      }
      return up;
    })
    .finally(() => {
      failureVerifyPromise = null;
    });
}

/**
 * Check manual de conectividad (usado por OfflineBanner's Reintentar).
 */
export { checkConnectivity };
