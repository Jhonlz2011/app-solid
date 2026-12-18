import { Component, Show, createSignal } from 'solid-js';
import { useNavigate, useSearch } from '@tanstack/solid-router';
import { toast } from 'solid-sonner';
import { SAAS_PLAN_IDS, type SaasPlanId } from '@app/schema/enums';
import { isGlobalPortalHost } from '@app/schema/utils';
import { actions, useAuth } from '@modules/auth/store/auth.store';
import CompanyOnboardingWizard from '../components/CompanyOnboardingWizard';
import Button from '@form/Button';
import { LogoutIcon } from '@icons/LogoutIcon';

export const CreateCompany: Component = () => {
    const navigate = useNavigate();
    const search = useSearch({ from: '/auth-layout/create-company' });
    const auth = useAuth();
    const [loggingOut, setLoggingOut] = createSignal(false);

    const hasActiveCompany = () => Boolean(auth.user()?.companySlug || (auth.user()?.companyId && auth.user()?.companyId !== 0));
    const isGlobalPortal = () => typeof window !== 'undefined' && isGlobalPortalHost(window.location.hostname);

    const initialPlanId = (): SaasPlanId => {
        const raw = search()?.plan;
        return raw && SAAS_PLAN_IDS.includes(raw as SaasPlanId) ? (raw as SaasPlanId) : 'free';
    };

    const cancelLabel = () => {
        if (hasActiveCompany() && !isGlobalPortal()) return 'Volver al panel';
        if (hasActiveCompany() && isGlobalPortal()) return 'Volver a mis empresas';
        return 'Volver';
    };

    const handleCancel = () => {
        if (hasActiveCompany() && !isGlobalPortal()) {
            navigate({ to: '/dashboard' });
            return;
        }
        navigate({ to: '/login', search: { redirect: undefined } });
    };

    const handleLogout = async () => {
        setLoggingOut(true);
        try {
            await actions.logout(true);
            toast.info('Sesión cerrada.');
            navigate({ to: '/login', search: { redirect: undefined }, replace: true });
        } catch {
            toast.error('Error al cerrar la sesión');
        } finally {
            setLoggingOut(false);
        }
    };

    return (
        <CompanyOnboardingWizard
            title={hasActiveCompany() ? 'Registrar nueva empresa' : 'Configura tu primera empresa'}
            subtitle={
                hasActiveCompany()
                    ? 'Crea y aprovisiona un nuevo espacio de trabajo independiente para tu cuenta.'
                    : 'Completa los datos fiscales y comerciales para activar tu espacio en Zelys.'
            }
            initialPlanId={initialPlanId()}
            cancelLabel={cancelLabel()}
            onCancel={handleCancel}
            headerActions={
                <Show when={!hasActiveCompany()}>
                    <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        radius="xl"
                        loading={loggingOut()}
                        icon={<LogoutIcon class="size-3.5" />}
                        onClick={handleLogout}
                    >
                        Salir
                    </Button>
                </Show>
            }
        />
    );
};

export default CreateCompany;
