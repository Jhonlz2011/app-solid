import { Component, JSX, splitProps, Show } from 'solid-js';
import { cn } from '../../lib/utils';
import { UI_RADII, type UiRadius } from '../tokens';
import { EntityType } from '@app/schema/enums';
import { RBAC_ACTION_LABELS, ROLE_DISPLAY_META, getRoleDisplayLabel } from '@app/schema/utils';

export const BADGE_SIZES = {
    sm: "text-[10px] px-1.5 py-0.5 gap-1",
    md: "text-xs px-2 py-0.5 gap-1",
    lg: "text-sm px-2.5 py-1 gap-1.5",
    none: "",
} as const;

export const BADGE_RADII = UI_RADII;

export type BadgeSize = keyof typeof BADGE_SIZES;
export type BadgeRadius = UiRadius;

export type BadgeVariant = 'success' | 'warning' | 'danger' | 'destructive' | 'info' | 'default' | 'primary' | 'secondary' | 'purple' | 'pink' | 'orange' | 'teal' | 'cyan' | 'indigo' | 'none';

// 1. OPTIMIZACIÓN: Extender atributos HTML nativos para mayor flexibilidad
export interface BadgeProps extends JSX.HTMLAttributes<HTMLSpanElement> {
    variant?: BadgeVariant;
    size?: BadgeSize;
    radius?: BadgeRadius;
    children?: JSX.Element | string;
    class?: string;
}

const variantStyles: Record<BadgeVariant, string> = {
    success: 'badge-tone badge-tone-success',
    warning: 'badge-tone badge-tone-warning',
    danger: 'badge-tone badge-tone-danger',
    destructive: 'badge-tone badge-tone-destructive',
    info: 'badge-tone badge-tone-info',
    primary: 'badge-tone badge-tone-primary',
    secondary: 'badge-tone badge-tone-secondary',
    purple: 'badge-tone badge-tone-purple',
    pink: 'badge-tone badge-tone-pink',
    orange: 'badge-tone badge-tone-orange',
    teal: 'badge-tone badge-tone-teal',
    cyan: 'badge-tone badge-tone-cyan',
    indigo: 'badge-tone badge-tone-indigo',
    default: 'bg-surface text-muted border-border',
    none: '',
};

export const Badge: Component<BadgeProps> = (props) => {
    const [local, rest] = splitProps(props, ['variant', 'size', 'radius', 'children', 'onClick', 'class']);

    // 2. OPTIMIZACIÓN: Manejador de eventos más limpio
    const handleClick: JSX.EventHandlerUnion<HTMLSpanElement, MouseEvent> = (e) => {
        if (local.onClick) {
            e.stopPropagation();
            if (typeof local.onClick === 'function') local.onClick(e);
        }
    };

    return (
        <span
            class={cn(
                "font-medium border inline-flex items-center select-none",
                BADGE_SIZES[local.size ?? 'md'],
                BADGE_RADII[local.radius ?? 'full'],
                variantStyles[local.variant ?? 'default'], // Reactivo automáticamente dentro del JSX
                local.onClick && "cursor-pointer hover:opacity-80 transition-opacity",
                local.class
            )}
            onClick={local.onClick ? handleClick : undefined}
            {...rest}
        >
            {local.children}
        </span>
    );
};

// ── Counter Badge ──
export type CounterVariant = 'primary' | 'secondary' | 'danger' | 'success' | 'warning' | 'default' | 'purple' | 'pink' | 'orange' | 'teal' | 'cyan' | 'indigo' | 'tab' | 'tab-pill';

interface CounterBadgeProps extends JSX.HTMLAttributes<HTMLSpanElement> {
    count?: number;
    variant?: CounterVariant;
    class?: string;
}

const counterPresentations: Record<CounterVariant, string> = {
    primary: "badge-counter-tone badge-tone-primary",
    secondary: "badge-counter-tone badge-tone-secondary",
    danger: "badge-counter-tone badge-tone-danger",
    success: "badge-counter-tone badge-tone-success",
    warning: "badge-counter-tone badge-tone-warning",
    purple: "badge-counter-tone badge-tone-purple",
    pink: "badge-counter-tone badge-tone-pink",
    orange: "badge-counter-tone badge-tone-orange",
    teal: "badge-counter-tone badge-tone-teal",
    cyan: "badge-counter-tone badge-tone-cyan",
    indigo: "badge-counter-tone badge-tone-indigo",
    default: "bg-muted/15 text-muted",
    tab: "bg-surface/50 text-muted border border-border/50 group-hover:bg-primary/10 group-hover:text-text/80 group-data-[selected]:bg-primary/15 group-data-[selected]:text-text",
    "tab-pill": "bg-surface/50 text-muted border border-border group-hover:bg-card-alt group-hover:border-border-strong group-hover:text-heading group-data-[selected]:bg-white/60 group-data-[selected]:border-transparent group-data-[selected]:text-primary-strong",
};

export const CounterBadge: Component<CounterBadgeProps> = (props) => {
    const [local, rest] = splitProps(props, ['count', 'variant', 'class']);
    
    return (
        <Show when={local.count !== undefined}>
            <span 
                class={cn(
                    "px-1.5 py-0.5 text-xs font-semibold rounded-full", 
                    counterPresentations[local.variant ?? 'default'],
                    local.class
                )}
                {...rest}
            >
                {local.count?.toLocaleString()}
            </span>
        </Show>
    );
};

// ── Role & Status Badges ──
export const RoleBadge: Component<{ name: string; onClick?: () => void }> = (props) => {
    const meta = () => ROLE_DISPLAY_META[props.name.toLowerCase()];
    return (
        <Badge variant={meta()?.variant || 'info'} onClick={props.onClick}>
            {getRoleDisplayLabel(props.name)}
        </Badge>
    );
};

export const StatusBadge: Component<{ isActive: boolean | null; membershipStatus?: string | null }> = (props) => {
    const isPending = () => props.membershipStatus === 'PENDING';
    const variant = (): BadgeVariant => {
        if (isPending()) return 'warning';
        return props.isActive ? 'success' : 'danger';
    };
    const label = () => {
        if (isPending()) return 'Invitación pendiente';
        return props.isActive ? 'Activo' : 'Inactivo';
    };
    return <Badge variant={variant()}>{label()}</Badge>;
};

// ── Action Badge ──
const ACTION_LABELS: Record<string, string> = {
    ...RBAC_ACTION_LABELS,
    add: 'Agregar',
    edit: 'Editar',
    approve: 'Aprobar',
    audit: 'Auditar',
};

// 3. OPTIMIZACIÓN: Se reemplazó el Switch por un diccionario constante
const ACTION_VARIANTS: Record<string, BadgeVariant> = {
    read: 'info', create: 'success', add: 'success',
    update: 'warning', edit: 'warning', approve: 'warning',
    delete: 'danger', destroy: 'destructive', restore: 'primary',
    assign: 'primary', unassign: 'warning', export: 'info', import: 'success',
};

export const ActionBadge: Component<{ action: string }> = (props) => {
    const variant = () => ACTION_VARIANTS[props.action] ?? 'default';
    const label = () => ACTION_LABELS[props.action] ?? (props.action.charAt(0).toUpperCase() + props.action.slice(1));

    return <Badge variant={variant()}>{label()}</Badge>;
};

const ENTITY_TYPE_CONFIG: Record<EntityType, { label: string; colors: string }> = {
    employee: { label: 'Empleado', colors: 'badge-counter-tone badge-tone-primary' },
    client: { label: 'Cliente', colors: 'badge-counter-tone badge-tone-success' },
    supplier: { label: 'Proveedor', colors: 'badge-counter-tone badge-tone-warning' },
    carrier: { label: 'Transportista', colors: 'badge-counter-tone badge-tone-info' },
};

export const EntityTypeBadge: Component<{ type: EntityType; class?: string }> = (props) => {
    const cfg = () => ENTITY_TYPE_CONFIG[props.type];
    return (
        <Badge size="sm" radius="md" variant="none" class={cn('border-transparent font-medium', cfg().colors, props.class)}>
            {cfg().label}
        </Badge>
    );
};

export default Badge;