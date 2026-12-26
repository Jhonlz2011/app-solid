import { sql } from '@app/schema';
import { db, adminDb, listener, tenantStorage, type Tx } from '../../core/db';
import { auditLogs } from '@app/schema/tables';

export interface AuditContext {
    userId?: number | string | null;
    ipAddress?: string | null;
    clientId?: string | null;
}

/**
 * Executes a transaction injecting user and IP context using PostgreSQL set_config.
 * This ensures the triggers spawned within the transaction have access to this context.
 */
export async function withAuditTransaction<T>(
    context: AuditContext | undefined,
    operation: (tx: Tx) => Promise<T>
): Promise<T> {
    return await db.transaction(async (tx: Tx) => {
        // Tenant context (company_id, user_id, ip_address) is auto-injected by the db proxy
        // from AsyncLocalStorage in a single SQL statement when the top-level transaction starts.
        // Only run a consolidated set_config if the caller passed overrides that differ from ALS
        // or we are nested inside an existing transaction.
        const store = tenantStorage.getStore();
        const overrideCalls: ReturnType<typeof sql>[] = [];

        if (context?.userId !== undefined && context?.userId !== null && String(context.userId) !== String(store?.userId ?? '')) {
            overrideCalls.push(sql`set_config('app.user_id', ${context.userId.toString()}, true)`);
        }
        if (context?.ipAddress && context.ipAddress !== store?.ipAddress) {
            overrideCalls.push(sql`set_config('app.ip_address', ${context.ipAddress}, true)`);
        }

        if (overrideCalls.length > 0) {
            await tx.execute(sql`SELECT ${sql.join(overrideCalls, sql`, `)}`);
        }

        return await operation(tx);
    });
}

const SENSITIVE_KEY_PATTERNS = [
    'password',
    'password_hash',
    'passwordhash',
    'token',
    'access_token',
    'refresh_token',
    'id_token',
    'secret',
    'totp_secret',
    'backup_codes',
];

function isSensitiveKey(key: string): boolean {
    const lower = key.toLowerCase();
    return SENSITIVE_KEY_PATTERNS.some((pattern) => lower === pattern || lower.includes(pattern));
}

/**
 * Recursively removes sensitive data (password hashes, tokens, secrets, backup codes)
 * from nested audit log objects and arrays.
 */
export function scrubData(data: unknown, depth = 0): any {
    if (data === null || data === undefined) return null;
    if (depth >= 10) return '[TRUNCATED]';
    if (Array.isArray(data)) {
        return data.map((item) => (typeof item === 'object' && item !== null ? scrubData(item, depth + 1) : item));
    }
    if (typeof data !== 'object' || data instanceof Date) {
        return data;
    }

    const cloned: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
        if (isSensitiveKey(key)) {
            continue;
        }
        cloned[key] = typeof value === 'object' && value !== null && !(value instanceof Date)
            ? scrubData(value, depth + 1)
            : value;
    }
    return cloned;
}

const BATCH_SIZE = 500;
let isProcessing = false;
let pendingRescan = false;

/**
 * Multi-replica safe background worker that atomically claims and moves audit rows
 * from `_audit_queue` into `audit_logs` using `DELETE ... FOR UPDATE SKIP LOCKED RETURNING`.
 */
export async function processAuditQueue() {
    if (isProcessing) {
        pendingRescan = true;
        return;
    }
    isProcessing = true;

    try {
        let hasMore = true;
        while (hasMore) {
            const movedCount = await adminDb.transaction(async (tx) => {
                const rawResult = await tx.execute(sql`
                    DELETE FROM "_audit_queue"
                    WHERE id IN (
                        SELECT id FROM "_audit_queue"
                        ORDER BY id ASC
                        LIMIT ${BATCH_SIZE}
                        FOR UPDATE SKIP LOCKED
                    )
                    RETURNING id, company_id, table_name, record_id, action, old_data, new_data, user_id, ip_address, created_at
                `);
                const pendingLogs = (Array.isArray(rawResult)
                    ? rawResult
                    : (rawResult as { rows?: Array<Record<string, any>> }).rows ?? []) as Array<Record<string, any>>;

                if (pendingLogs.length === 0) {
                    return 0;
                }

                const formattedLogs = pendingLogs.map((log) => ({
                    tableName: log.table_name,
                    recordId: log.record_id,
                    action: String(log.action).toUpperCase() as any,
                    oldData: scrubData(log.old_data),
                    newData: scrubData(log.new_data),
                    userId: log.user_id || null,
                    company_id: log.company_id ?? null,
                    ipAddress: log.ip_address || null,
                    createdAt: log.created_at ? new Date(log.created_at) : new Date(),
                }));

                await tx.insert(auditLogs).values(formattedLogs);
                return formattedLogs.length;
            });

            if (movedCount === 0) {
                hasMore = false;
                break;
            }

            console.log(`[Audit Worker] ${movedCount} logs successfully processed and scrubbed.`);

            // Release Event Loop slightly when draining large backlogs
            hasMore = movedCount === BATCH_SIZE;
            if (hasMore) {
                await new Promise(r => setTimeout(r, 50));
            }
        }
    } catch (error) {
        console.error("[Audit Worker] Error processing the audit queue:", error);
    } finally {
        isProcessing = false;
        if (pendingRescan && auditWorkerStarted) {
            pendingRescan = false;
            void processAuditQueue();
        }
    }
}

let debounceTimeout: ReturnType<typeof setTimeout> | null = null;
let listenerRetryTimeout: ReturnType<typeof setTimeout> | null = null;
let listenHandle: { unlisten: () => Promise<void> } | null = null;
let listenerRetryAttempt = 0;
let listenerConnecting = false;
let auditWorkerStarted = false;

const LISTENER_RETRY_BASE_MS = 1_000;
const LISTENER_RETRY_MAX_MS = 30_000;

function connectAuditListener() {
    if (listenerConnecting || listenerRetryTimeout || !auditWorkerStarted) return;

    listenerConnecting = true;
    void listener.listen('audit_queue_channel', () => {
        // Debouncer para agrupar múltiples notificaciones rápidas en un solo procesamiento
        if (debounceTimeout) {
            clearTimeout(debounceTimeout);
        }
        debounceTimeout = setTimeout(() => {
            void processAuditQueue();
        }, 250);
    }).then((handle) => {
        listenerConnecting = false;
        listenerRetryAttempt = 0;

        if (!auditWorkerStarted) {
            void handle.unlisten().catch(() => {});
            return;
        }

        listenHandle = handle;
        console.log('✅ Audit Worker PostgreSQL listener connected');

        // Procesa cualquier registro pendiente al recuperar la conexión.
        void processAuditQueue();
    }).catch((error: unknown) => {
        listenerConnecting = false;
        if (!auditWorkerStarted) return;
        const retryDelay = Math.min(
            LISTENER_RETRY_BASE_MS * 2 ** listenerRetryAttempt,
            LISTENER_RETRY_MAX_MS,
        );
        listenerRetryAttempt += 1;

        console.error(
            `[Audit Worker] PostgreSQL listener unavailable; retrying in ${retryDelay}ms`,
            error,
        );

        listenerRetryTimeout = setTimeout(() => {
            listenerRetryTimeout = null;
            connectAuditListener();
        }, retryDelay);
    });
}

export function startAuditWorker() {
    if (auditWorkerStarted) return;
    auditWorkerStarted = true;

    // PostgreSQL is a dependency of the worker, not a reason to crash the API process.
    connectAuditListener();

    // Procesar cualquier registro que haya quedado huérfano antes que reviviera el servidor
    void processAuditQueue();
}

export function stopAuditWorker() {
    if (debounceTimeout) {
        clearTimeout(debounceTimeout);
        debounceTimeout = null;
    }
    if (listenerRetryTimeout) {
        clearTimeout(listenerRetryTimeout);
        listenerRetryTimeout = null;
    }
    if (listenHandle) {
        void listenHandle.unlisten().catch(() => {});
        listenHandle = null;
    }
    pendingRescan = false;
    auditWorkerStarted = false;
    console.log("⏹️ Audit Worker suspended (connection closes with server)");
}
