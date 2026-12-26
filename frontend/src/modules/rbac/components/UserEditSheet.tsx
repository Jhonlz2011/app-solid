import { Component, Show } from 'solid-js';
import { useParams, Outlet } from '@tanstack/solid-router';
import { useSheetNavigation } from '@shared/hooks/useSheetNavigation';
import { executeFormMutation } from '@shared/utils/form.utils';
import { toast } from 'solid-sonner';
import type { UserUpdateData } from '@app/schema/frontend';
import Sheet from '@overlay/Sheet';
import Button from '@form/Button';
import { FloppyDiskIcon } from '@icons/FloppyDiskIcon';
import { InfoIcon } from '@icons/InfoIcon';
import { BanIcon } from '@icons/BanIcon';
import { RotateCcwIcon } from '@icons/RotateCcwIcon';
import { SkeletonLoader } from '@display/SkeletonLoader';
import { useUser, useRoles } from '../data/users.queries';
import { useTenantSubscription } from '@modules/saas/data/saas.queries';
import { safeQueryData } from '@shared/utils/query-data';
import {
    useUpdateUser,
    useDeactivateUser, useRestoreUser,
} from '../data/users.mutations';
import { useAuth } from '@modules/auth/store/auth.store';
import { isAccountantRole, isSuperadminUser } from '../utils/rbac.helpers';
import { UserEditForm } from './UserEditForm';

interface UserEditSheetProps {
    userId?: string;
    onClose?: () => void;
}

const UserEditSheet: Component<UserEditSheetProps> = (props) => {
    const params = useParams({ strict: false }) as () => { userId?: string };
    const { bindDismiss, close, navigateAway } = useSheetNavigation(props);
    const auth = useAuth();
    const initialUserId = props.userId ?? params()?.userId;
    const userId = () => props.userId ?? params()?.userId ?? initialUserId;

    const userQuery = useUser(userId);
    const rolesQuery = useRoles();
    const subscriptionQuery = useTenantSubscription();
    const updateMutation = useUpdateUser();
    const deactivateMut = useDeactivateUser();
    const restoreMut = useRestoreUser();

    const userData = () => safeQueryData(userQuery);
    const subData = () => safeQueryData(subscriptionQuery);

    const isCurrentUser = () => {
        const myId = auth.user()?.id;
        const targetId = userData()?.id;
        return Boolean(myId && targetId && myId === targetId);
    };

    const isSuperadmin = () => isSuperadminUser(userData());

    const canDeactivate = () => !isCurrentUser() && !isSuperadmin() && (
        (userData()?.isActive ?? true) ? auth.canDelete('users') : auth.canRestore('users')
    );

    const handleSubmit = async (values: UserUpdateData) => {
        const targetId = userId();
        if (!targetId) return;

        const initialIsActive = userData()?.isActive ?? true;
        const statusChanged = !isCurrentUser() && !isSuperadmin() && values.isActive !== initialIsActive;

        try {
            // Only transmit isActive when explicitly toggled to prevent unintended status transitions
            await updateMutation.mutateAsync({
                id: targetId,
                ...(statusChanged ? { isActive: values.isActive } : {}),
                roleIds: values.roleIds,
                entityId: values.entityId,
            });

            toast.success('Usuario actualizado correctamente');
            close();
        } catch (err: any) {
            toast.error(err?.message || 'Error al actualizar usuario');
        }
    };

    const handleToggleActive = () => {
        const u = userData();
        if (!u) return;
        const isActive = u.isActive ?? true;
        const mut = isActive ? deactivateMut : restoreMut;

        executeFormMutation({
            mutation: mut,
            variables: u.id,
            successMessage: isActive ? 'Usuario desactivado' : 'Usuario restaurado',
            onComplete: close,
        });
    };

    const isPending = () =>
        updateMutation.isPending ||
        deactivateMut.isPending || restoreMut.isPending;

    return (
        <Sheet
            bindDismiss={bindDismiss}
            isOpen={true}
            onClose={navigateAway}
            title="Editar Usuario"
            description="Modifica los datos de la cuenta"
            size="lg"
            footer={
                <>
                    <Show when={userData() && canDeactivate()}>
                        <Button
                            variant={(userData()?.isActive ?? true) ? 'danger' : 'success'}
                            onClick={handleToggleActive}
                            icon={(userData()?.isActive ?? true) ? <BanIcon class="size-4" /> : <RotateCcwIcon class="size-4" />}
                            loading={deactivateMut.isPending || restoreMut.isPending}
                            loadingText={(userData()?.isActive ?? true) ? 'Desactivando...' : 'Restaurando...'}
                            disabled={isPending()}
                        >
                            {(userData()?.isActive ?? true) ? 'Desactivar' : 'Restaurar'}
                        </Button>
                    </Show>
                    <div class="flex-1" />
                    <Button variant="outline" onClick={close} disabled={isPending()}>
                        Cancelar
                    </Button>
                    <Button
                        type="submit"
                        form="user-edit-form"
                        loading={updateMutation.isPending}
                        loadingText="Guardando..."
                        icon={<FloppyDiskIcon />}
                        disabled={isPending()}
                    >
                        Guardar
                    </Button>
                </>
            }
        >
            <Show
                when={!userQuery.isLoading}
                fallback={
                    <div class="space-y-4 py-4">
                        <SkeletonLoader type="text" count={3} />
                        <SkeletonLoader type="text" count={2} />
                    </div>
                }
            >
                <Show
                    when={userData()}
                    keyed
                    fallback={
                        <div class="flex-col items-center justify-center py-12 text-center">
                            <InfoIcon class="size-10 text-muted/30 mb-3" />
                            <p class="text-muted text-sm">No se encontró el usuario</p>
                        </div>
                    }
                >
                    {(user) => (
                        <UserEditForm
                            formId="user-edit-form"
                            username={user.username}
                            email={user.email}
                            defaultValues={{
                                isActive: user.isActive ?? true,
                                roleIds: user.roles?.map((r: { id: number }) => r.id) ?? [],
                                entityId: user.entityId ?? null,
                            }}
                            roles={safeQueryData(rolesQuery) ?? []}
                            rolesLoading={rolesQuery.isPending}
                            initialEntity={user.entity}
                            isGlobalUser={user.isGlobalUser}
                            isSelf={isCurrentUser()}
                            isSuperadmin={isSuperadmin()}
                            freeAccountantAvailable={Boolean(
                                subData()?.users.hasFreeAccountantSeat && (
                                    !subData()?.users.accountantAssigned ||
                                    (user.roles?.length === 1 && isAccountantRole(user.roles[0]?.name))
                                )
                            )}
                            onSubmit={handleSubmit}
                            isSubmitting={isPending()}
                        />
                    )}
                </Show>
            </Show>
            {/* Nested role creation dialogs render here */}
            <Outlet />
        </Sheet>
    );
};

export default UserEditSheet;
