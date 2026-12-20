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
import { BanIcon } from '@icons/BanIcon';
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
        if (props.user.id === auth.user()?.id) {
            props.onClose();
            return;
        }
        if (isSuperadminUser(props.user)) {
            props.onClose();
            return;
        }
        const id = props.user.id;
        const willPurgeStub = Boolean((refsQuery.data as UserReferencesType | undefined)?.willPurgeStubAccount);
        if (confirmedMode === 'hard') {
            hardDeleteMutation.mutate(id, {
                onSuccess: () => {
                    toast.success(willPurgeStub ? 'Invitación cancelada correctamente' : 'Usuario desvinculado de la empresa');
                    props.onSuccess?.('hard');
                    props.onClose();
                },
                onError: (err: any) => toast.error(err?.message || 'Error al desvincular usuario'),
            });
        } else {
            deactivateMutation.mutate(id, {
                onSuccess: () => {
                    toast.success('Acceso del usuario desactivado');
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
        const data = refsQuery.data as UserReferencesType | undefined;
        if (data?.willPurgeStubAccount) {
            return 'Cancelará la invitación pendiente (nunca activada) y eliminará sus roles y registro temporal.';
        }
        return 'Desvinculará al usuario de esta empresa, eliminando sus roles y sesiones aquí. Su historial operativo/fiscal y su cuenta global Zelys permanecerán intactos, y podrás volver a invitarlo más adelante.';
    };

    return (
        <DeleteDialog
            isOpen={!!props.user}
            onClose={props.onClose}
            onConfirm={handleConfirm}
            onModeChange={setMode}
            title="Gestionar acceso del usuario"
            description={props.user?.username}
            icon={<BanIcon class="size-4 sm:size-5 text-danger" />}
            softDeleteIcon={<BanIcon class="size-4 text-danger" />}
            allowHardDelete={canDestroy()}
            isLoading={isLoading()}
            softDeleteTitle="Desactivar acceso"
            softDeleteDesc="El usuario quedará suspendido en esta empresa y podrá restaurarse en 1 clic conservando sus roles."
            hardDeleteTitle="Desvincular de esta empresa"
            hardDeleteDesc={hardDeleteDescription()}
            softLoadingText="Desactivando..."
            hardLoadingText="Desvinculando..."
            isCheckingDependencies={refsQuery.isFetching}
            hasDependencies={isHardDeleteBlocked()}
            dependencyWarnings={referenceLines()}
            preventHardDeleteText="No se puede desvincular este usuario"
            preventHardDeleteReason="Restricciones que lo impiden:"
            preventHardDeleteSuggestion={<>Usa <strong class="text-muted font-semibold">Desactivar acceso</strong> para inhabilitar al usuario en esta empresa conservando el historial.</>}
        />
    );
};

export default UserDeleteDialog;
