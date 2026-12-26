import { Component, For, Show, createSignal } from 'solid-js';
import { toast } from 'solid-sonner';
import { RealtimeEvents } from '@app/schema/realtime-events';
import { useRealtimeInvalidation } from '@shared/hooks/useDataTableSSE';
import { rbacKeys } from '../../data/users.keys';
import { SessionItem } from '@/shared/ui/overlay/SessionItem';
import { DeviceIcon } from '@icons/DeviceIcon';
import { ListItemSkeleton } from '@display/SkeletonLoader';
import ErrorState from '@/shared/ui/display/ErrorState';
import ConfirmDialog from '@overlay/ConfirmDialog';
import { useUserSessions } from '../../data/users.queries';
import { useRevokeUserSession } from '../../data/users.mutations';
import { safeQueryData } from '@shared/utils/query-data';

const UserSessionsTab: Component<{ userId: string }> = (props) => {
    const sessionsQuery = useUserSessions(() => props.userId);
    const revokeMutation = useRevokeUserSession();
    const [revoking, setRevoking] = createSignal<string | null>(null);
    const [confirmRevoke, setConfirmRevoke] = createSignal<string | null>(null);

    const sessions = () => safeQueryData(sessionsQuery) ?? [];
    const isLoading = () => sessionsQuery.isLoading;

    // ── SSE: Real-time session updates (shared leak-safe hook) ──
    useRealtimeInvalidation(rbacKeys.userSessions(props.userId), [
        RealtimeEvents.USER.SESSION_REVOKED,
        RealtimeEvents.USER.SESSION_CREATED,
    ]);

    const handleRevoke = async (sessionId: string) => {
        setRevoking(sessionId);
        setConfirmRevoke(null);
        try {
            await revokeMutation.mutateAsync({ userId: props.userId, sessionId });
            toast.success('Sesión revocada correctamente');
        } catch {
            toast.error('No se pudo revocar la sesión');
        } finally {
            setRevoking(null);
        }
    };

    return (
        <div>
            <div class="flex items-center justify-between mb-4">
                <div>
                    <h3 class="text-sm font-semibold text-text">Sesiones activas</h3>
                    <p class="text-xs text-muted mt-0.5">Dispositivos donde este usuario ha iniciado sesión</p>
                </div>
                <Show when={sessions().length > 0}>
                    <span class="px-2.5 py-1 text-xs font-bold rounded-full bg-primary/10 text-primary">
                        {sessions().length} activas
                    </span>
                </Show>
            </div>

            <Show when={isLoading()}>
                <div class="space-y-3">
                    <For each={[0, 1]}>{() => <ListItemSkeleton />}</For>
                </div>
            </Show>

            <Show when={sessionsQuery.isError && !safeQueryData(sessionsQuery)}>
                <ErrorState size="sm" description="Error al cargar las sesiones" onRetry={() => sessionsQuery.refetch()} />
            </Show>

            <Show when={!isLoading() && sessions().length === 0 && !sessionsQuery.isError}>
                <div class="text-center py-10 bg-surface/30 rounded-2xl border border-dashed border-border/60">
                    <DeviceIcon class="size-8 mx-auto mb-3 opacity-20" />
                    <p class="text-muted text-sm">No hay sesiones activas</p>
                </div>
            </Show>

            <Show when={sessions().length > 0}>
                <div class="space-y-2.5">
                    <For each={sessions()}>
                        {(session) => (
                            <SessionItem
                                session={session}
                                onRevoke={(id) => setConfirmRevoke(id)}
                                isRevoking={revoking() === session.id}
                                compact
                            />
                        )}
                    </For>
                </div>
            </Show>

            <ConfirmDialog
                isOpen={!!confirmRevoke()}
                onClose={() => setConfirmRevoke(null)}
                onConfirm={() => confirmRevoke() && handleRevoke(confirmRevoke()!)}
                title="¿Cerrar sesión?"
                description="El usuario será desconectado de este dispositivo inmediatamente."
                confirmLabel="Cerrar sesión"
                variant="danger"
                isLoading={!!revoking()}
                loadingText="Cerrando sesión..."
            />
        </div>
    );
};

export default UserSessionsTab;
