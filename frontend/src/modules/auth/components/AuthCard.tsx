import { ParentComponent } from 'solid-js';
import { cn } from '@shared/lib/utils';
import { useBranding } from '../store/branding.store';

export interface AuthCardProps {
    width?: 'default' | 'medium' | 'wide';
    class?: string;
}

/**
 * Minimalist 2026 container shared across all authentication & onboarding views.
 * - Automatically switches to glassmorphism when tenant `loginBgUrl` is present.
 * - Sets `data-medium-step` or `data-wide-step` for smooth AuthLayout max-width transitions.
 */
export const AuthCard: ParentComponent<AuthCardProps> = (props) => {
    const branding = useBranding();
    const hasBg = () => Boolean(branding.tenant()?.loginBgUrl);

    return (
        <div
            data-medium-step={props.width === 'medium' ? '' : undefined}
            data-wide-step={props.width === 'wide' ? '' : undefined}
            class={cn(
                'w-full p-6 sm:p-8 rounded-2xl transition-all duration-300',
                hasBg()
                    ? 'bg-card/85 backdrop-blur-md shadow-2xl ring-1 ring-white/10'
                    : 'bg-card/95 border border-border/80 shadow-card',
                props.class,
            )}
        >
            {props.children}
        </div>
    );
};

export default AuthCard;
