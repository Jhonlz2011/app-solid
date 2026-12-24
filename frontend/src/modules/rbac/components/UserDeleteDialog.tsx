import { Component, createSignal } from 'solid-js';
import { toast } from 'solid-sonner';
import { useAuth } from '@/modules/auth/store/auth.store';
import { useCheckUserReferences } from '../data/users.queries';
import {
    useDeactivateUser,
    useHardDeleteUser,
} from '../data/users.mutations';

import type { UserListItemType, UserReferencesType } from '@app/schema/dto';

import DeleteDialog from '@overlay/DeleteDialog';
import { isSuperadminUser } from '../utils/rbac.helpers';

export interface UserDeleteDialogProps {
    user: UserListItemType | null;
    onClose: () => void;
    onSuccess?: (mode: 'soft' | 'hard') => void;
}

const UserDeleteDialog: Component<UserDeleteDialogProps> = (props) => {
    const auth = useAuth();
    const canDestroy = () => auth.hasPermission('users.destroy');

    const [mode, setMode] = createSignal<'soft' | 'hard'>('soft');

    const checkEnabled = () => canDestroy() && mode() === 'hard' && props.user !== null;

    const refsQuery = useCheckUserReferences(
        () => props.user?.id ?? null,
        checkEnabled
    );

    const deactivateMutation = useDeactivateUser();
    const hardDeleteMutation = useHardDeleteUser();

    const isLoading = () => deactivateMutation.isPending || hardDeleteMutation.isPending;
    const isHardDeleteBlocked = () => {
        if (refsQuery.isPending) return false;
        return refsQuery.data?.canDelete === false;
    };

    const handleConfirm = (confirmedMode: 'soft' | 'hard') => {
        if (!props.user) return;
        if (props.user.id === auth.user()?.id || isSuperadminUser(props.user)) {
            props.onClose();
            return;
        }
        const id = props.user.id;
        const willPurgeStub = Boolean((refsQuery.data as UserReferencesType | undefined)?.willPurgeStubAccount);
        if (confirmedMode === 'hard') {
            hardDeleteMutation.mutate(id, {
                onSuccess: () => {
                    toast.success(willPurgeStub ? 'Invitación cancelada' : 'Usuario eliminado');
                    props.onSuccess?.('hard');
                    props.onClose();
                },
                onError: (err: any) => toast.error(err?.message || 'Error al eliminar usuario'),
            });
        } else {
            deactivateMutation.mutate(id, {
                onSuccess: () => {
                    toast.success('Usuario desactivado');
                    props.onSuccess?.('soft');
                    props.onClose();
                },
                onError: (err: any) => toast.error(err?.message || 'Error al desactivar usuario'),
            });
        }
    };

    const referenceLines = () => {
        if (refsQuery.isPending) return [];
        const data = refsQuery.data as UserReferencesType | undefined;
        if (!data) return [];
        const lines: string[] = [];
        if (data.roles > 0) lines.push(`${data.roles} rol(es) asignado(s)`);
        if (data.activeSessions > 0) lines.push(`${data.activeSessions} sesión(es) activa(s)`);
        return lines;
    };

    const hardDeleteDescription = () => {
        if (refsQuery.isPending) {
            return 'Quita al usuario y sus roles de esta empresa sin afectar su cuenta global.';
        }
        const data = refsQuery.data as UserReferencesType | undefined;
        if (data?.willPurgeStubAccount) {
            return 'Cancelará la invitación pendiente de forma definitiva.';
        }
        return 'Quita al usuario y sus roles de esta empresa sin afectar su cuenta global.';
    };

    return (
        <DeleteDialog
            isOpen={!!props.user}
            onClose={props.onClose}
            onConfirm={handleConfirm}
            onModeChange={setMode}
            title="Eliminar usuario"
            description={props.user?.username}
            allowHardDelete={canDestroy()}
            isLoading={isLoading()}
            softDeleteTitle="Desactivar"
            softDeleteDesc="Quedará inactivo y podrá restaurarse conservando sus roles."
            hardDeleteTitle="Eliminar"
            hardDeleteDesc={hardDeleteDescription()}
            softLoadingText="Desactivando..."
            hardLoadingText="Eliminando..."
            isCheckingDependencies={refsQuery.isFetching}
            hasDependencies={isHardDeleteBlocked()}
            dependencyWarnings={referenceLines()}
            preventHardDeleteText="No se puede eliminar permanentemente"
            preventHardDeleteReason="Restricciones que lo impiden:"
            preventHardDeleteSuggestion={<>Usa <strong class="text-muted font-semibold">Desactivar</strong> para suspender al usuario conservando sus roles.</>}
        />
    );
};

export default UserDeleteDialog;
