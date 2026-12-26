import { publishToChannel, subscribeToChannel, subscribeToPattern } from '../cache/redis';
import { getTenantRoom, getCompanyRoom, getUserRoom } from '@app/schema/realtime-events';

// --- CONSTANTS ---
export const MAX_SSE_CONNECTIONS_PER_USER = 8;
export const MAX_SSE_CONNECTIONS_GLOBAL = 2000;
export const SSE_HEARTBEAT_INTERVAL_MS = 25_000;

// --- TYPES ---
export interface SseClient {
    controller: ReadableStreamDefaultController<string>;
    rooms: Set<string>;
    userId: string | null;
    companyId: number | null;
    pingInterval?: ReturnType<typeof setInterval>;
    connectedAt?: number;
}

// --- STATE ---
export const clients = new Map<string, SseClient>();
export const roomIndex = new Map<string, Set<string>>();
let sharedHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

function isControllerBackpressured(controller: ReadableStreamDefaultController<string>): boolean {
    return typeof controller.desiredSize === 'number' && controller.desiredSize <= 0;
}

function safeCloseController(controller: ReadableStreamDefaultController<string>): void {
    try {
        controller.close();
    } catch {
        /* ignore already closed controller */
    }
}

export function ensureSharedHeartbeat(): void {
    if (sharedHeartbeatTimer) return;
    sharedHeartbeatTimer = setInterval(() => {
        if (clients.size === 0) {
            stopSharedHeartbeatIfIdle();
            return;
        }
        const heartbeatMessage = `event: heartbeat\ndata: ${Date.now()}\n\n`;
        for (const [clientId, client] of Array.from(clients.entries())) {
            if (isControllerBackpressured(client.controller)) {
                cleanupClient(clientId, client);
                safeCloseController(client.controller);
                continue;
            }
            try {
                client.controller.enqueue(heartbeatMessage);
            } catch {
                cleanupClient(clientId, client);
                safeCloseController(client.controller);
            }
        }
    }, SSE_HEARTBEAT_INTERVAL_MS);
    if (typeof (sharedHeartbeatTimer as { unref?: () => void }).unref === 'function') {
        (sharedHeartbeatTimer as { unref: () => void }).unref();
    }
}

function stopSharedHeartbeatIfIdle(): void {
    if (clients.size === 0 && sharedHeartbeatTimer) {
        clearInterval(sharedHeartbeatTimer);
        sharedHeartbeatTimer = null;
    }
}

/**
 * Enforces the maximum number of concurrent SSE connections for a single user
 * by evicting the oldest connections first.
 */
export function enforcePerUserSseCap(userId: string, maxPerUser = MAX_SSE_CONNECTIONS_PER_USER): number {
    if (!userId || maxPerUser < 1) return 0;
    const userEntries: Array<[string, SseClient]> = [];
    for (const [id, client] of clients.entries()) {
        if (client.userId === userId) {
            userEntries.push([id, client]);
        }
    }
    if (userEntries.length < maxPerUser) return 0;

    userEntries.sort((a, b) => (a[1].connectedAt ?? 0) - (b[1].connectedAt ?? 0));
    const evictCount = userEntries.length - maxPerUser + 1;
    let evicted = 0;
    for (let i = 0; i < evictCount; i++) {
        const [evictId, evictClient] = userEntries[i];
        if (cleanupClient(evictId, evictClient)) {
            safeCloseController(evictClient.controller);
            evicted++;
        }
    }
    return evicted;
}

/**
 * Gracefully disconnects every active SSE stream and clears the shared heartbeat timer.
 */
export function closeAllSseClients(): void {
    if (sharedHeartbeatTimer) {
        clearInterval(sharedHeartbeatTimer);
        sharedHeartbeatTimer = null;
    }
    for (const [, client] of Array.from(clients.entries())) {
        if (client.pingInterval) clearInterval(client.pingInterval);
        safeCloseController(client.controller);
    }
    clients.clear();
    roomIndex.clear();
}

// --- HELPERS ---
export function addToRoomIndex(clientId: string, room: string): void {
    let roomClients = roomIndex.get(room);
    if (!roomClients) {
        roomClients = new Set();
        roomIndex.set(room, roomClients);
    }
    roomClients.add(clientId);
}

export function removeFromRoomIndex(clientId: string, room: string): void {
    const roomClients = roomIndex.get(room);
    if (roomClients) {
        roomClients.delete(clientId);
        if (roomClients.size === 0) {
            roomIndex.delete(room);
        }
    }
}

export function removeClientFromAllRooms(clientId: string, rooms: Set<string>): void {
    for (const room of rooms) {
        removeFromRoomIndex(clientId, room);
    }
}

/**
 * Identity-safe SSE client cleanup: clears heartbeat interval, removes clientId from all rooms,
 * and deletes the client entry ONLY if it still matches `expectedClient` (prevents reconnect races
 * where an old stream's `cancel()` destroys a freshly reconnected client with the same ID).
 */
export function cleanupClient(clientId: string, expectedClient?: SseClient): boolean {
    const current = clients.get(clientId);
    if (!current) {
        if (expectedClient?.pingInterval) clearInterval(expectedClient.pingInterval);
        stopSharedHeartbeatIfIdle();
        return false;
    }
    if (expectedClient && current !== expectedClient) {
        if (expectedClient.pingInterval) clearInterval(expectedClient.pingInterval);
        return false;
    }
    if (current.pingInterval) clearInterval(current.pingInterval);
    removeClientFromAllRooms(clientId, current.rooms);
    clients.delete(clientId);
    stopSharedHeartbeatIfIdle();
    return true;
}

// --- INSTANCE ID (for local broadcast dedup across Redis nodes) ---
const INSTANCE_ID = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

// --- REDIS ADAPTER ---

export async function initSSERedisAdapter(): Promise<void> {
    const handleIncoming = (message: string) => {
        try {
            const parsed = JSON.parse(message);
            if (parsed.originNodeId === INSTANCE_ID) return; // Already broadcast locally on this instance
            const { event, data, room } = parsed;
            broadcastLocal(event, data, room);
        } catch (e) {
            console.error('Redis SSE message parse error:', e);
        }
    };

    // 1. Canal global
    await subscribeToChannel('sse:events', handleIncoming);

    // 2. Canales sharded de tenants (sse:c:*)
    await subscribeToPattern('sse:c:*', (_pattern, _channel, message) => {
        handleIncoming(message);
    });

    // 3. Canales sharded de usuarios (sse:u:*)
    await subscribeToPattern('sse:u:*', (_pattern, _channel, message) => {
        handleIncoming(message);
    });

    console.log('✅ Redis SSE Adapter Initialized (Global + Tenant/User Patterns)');
}

// --- BROADCAST HELPERS ---

/**
 * Emite un evento canónico para un tenant.
 * Publica en el canal sharded de Redis 'sse:c:{companyId}'.
 * Entrega a la sala subRoom (ej: 'company:5:products') y a los clientes de la sala raíz 'company:5'.
 */
export async function broadcastToTenant(
    companyId: number,
    event: string,
    data: unknown,
    subRoom?: string
): Promise<void> {
    const canonicalRoom = subRoom ? getTenantRoom(companyId, subRoom) : getCompanyRoom(companyId);
    // 1. Entrega inmediata local (0ms en el mismo proceso)
    broadcastLocal(event, data, canonicalRoom);

    // 2. Publicación distribuida a otros nodos en Redis
    const channel = `sse:c:${companyId}`;
    try {
        const payload = JSON.stringify({ event, data, room: canonicalRoom, companyId, originNodeId: INSTANCE_ID });
        await publishToChannel(channel, payload);
    } catch (e) {
        console.error(`❌ SSE broadcastToTenant failed for company ${companyId}:`, e);
    }
}

/**
 * Emite un evento personal para un usuario específico.
 * Publica en el canal sharded de Redis 'sse:u:{userId}' y sala 'user:{userId}'.
 */
export async function broadcastToUser(
    userId: string | number,
    event: string,
    data: unknown
): Promise<void> {
    const canonicalRoom = getUserRoom(userId);
    // 1. Entrega inmediata local (0ms en el mismo proceso)
    broadcastLocal(event, data, canonicalRoom);

    // 2. Publicación distribuida a otros nodos en Redis
    const channel = `sse:u:${userId}`;
    try {
        const payload = JSON.stringify({ event, data, room: canonicalRoom, userId, originNodeId: INSTANCE_ID });
        await publishToChannel(channel, payload);
    } catch (e) {
        console.error(`❌ SSE broadcastToUser failed for user ${userId}:`, e);
    }
}

/**
 * Emisión general (fallback global)
 */
export async function broadcast(event: string, data: unknown, room: string = '*'): Promise<void> {
    // 1. Entrega inmediata local
    broadcastLocal(event, data, room);

    // 2. Publicación distribuida a otros nodos en Redis
    try {
        const payload = JSON.stringify({ event, data, room, originNodeId: INSTANCE_ID });
        await publishToChannel('sse:events', payload);
    } catch (e) {
        console.error('❌ SSE broadcast failed:', e);
    }
}

function getTargetClientIds(room: string): string[] {
    const targets = new Set<string>();
    if (room === '*') {
        for (const id of clients.keys()) targets.add(id);
    } else {
        // Clientes suscritos exactamente a esta sala
        roomIndex.get(room)?.forEach(id => targets.add(id));

        // Si es una subsala de tenant (ej: 'company:123:products'),
        // incluir también a los clientes en la sala raíz 'company:123'
        if (room.startsWith('company:')) {
            const parts = room.split(':');
            if (parts.length >= 3) {
                const rootCompanyRoom = `company:${parts[1]}`;
                roomIndex.get(rootCompanyRoom)?.forEach(id => targets.add(id));
            }
        }
    }
    return Array.from(targets);
}

export function broadcastLocal(event: string, data: unknown, room: string = '*'): void {
    const payloadString = typeof data === 'string' ? data : JSON.stringify(data);
    const sseMessage = `event: ${event}\ndata: ${payloadString}\n\n`;

    const targetIds = getTargetClientIds(room);

    for (const clientId of targetIds) {
        const client = clients.get(clientId);
        if (!client) continue;
        if (isControllerBackpressured(client.controller)) {
            cleanupClient(clientId, client);
            safeCloseController(client.controller);
            continue;
        }
        try {
            client.controller.enqueue(sseMessage);
        } catch {
            cleanupClient(clientId, client);
            safeCloseController(client.controller);
        }
    }
}

export function getConnectedCount(): number {
    return clients.size;
}

export function getRoomClients(room: string): number {
    return roomIndex.get(room)?.size || 0;
}

export function getRoomStats(): Record<string, number> {
    const stats: Record<string, number> = {};
    for (const [room, clientSet] of roomIndex) {
        stats[room] = clientSet.size;
    }
    return stats;
}
