import { type AnySaasPlanId, type RbacModule, type SaasSubscriptionStatus } from '../enums';

export const USABLE_SUBSCRIPTION_STATUSES = new Set<string>([
    'ACTIVE',
    'TRIAL',
    'GRACE_PERIOD',
]);

export function isUsableSubscriptionStatus(status?: SaasSubscriptionStatus | string | null): boolean {
    if (!status) return true;
    return USABLE_SUBSCRIPTION_STATUSES.has(status);
}

/**
 * Módulos Core disponibles en TODOS los planes (incluso Freemium)
 */
export const CORE_MODULES: readonly RbacModule[] = [
    'dashboard',
    'audit',
    'companies',
    'config',
    'users',
    'roles',
    'permissions',
    'menu',
    'clients',
    'suppliers',
    'products',
    'services',
    'categories',
    'brands',
    'uom',
    'attributes',
    'inventory',
    'movements',
    'orders',
    'reception_materials',
    'locations',
    'purchase_quotes',
    'purchase_orders',
    'purchase_invoices',
    'documents',
    'invoices',
] as const;

/**
 * Mapeo oficial entre Códigos de Feature comercial y Módulos RBAC técnicos
 */
export const FEATURE_TO_MODULES_MAP: Record<string, readonly RbacModule[]> = {
    'modules.invoicing_sri': ['invoices', 'documents'],
    'modules.retentions': ['retentions'],
    'modules.remission_guides': ['remission_guides'],
    'modules.pos': ['pos', 'pos_sell', 'pos_sessions', 'pos_history'],
    'modules.accounting': ['receivable', 'payable'],
    'modules.hr_payroll': ['hr', 'employees', 'schedules', 'hours'],
    'modules.manufacturing': ['manufacturing', 'bom', 'work_orders', 'materials', 'production', 'operations', 'planning', 'dispatch_requests', 'schedule', 'projects'],
    'modules.tools': ['tools', 'tool_loans'],
    'modules.crm': ['crm', 'visits', 'budgets'],
    // sri_received_sync no mapea a módulos RBAC directos — es un feature flag de sistema
    // que habilita el cron de sincronización. Se incluye aquí para que resolveAllowedModulesFromFeatures
    // lo reconozca aunque no agregue módulos adicionales al set.
} as const;

/**
 * Mapa estático de features habilitadas por plan estándar (Zero round-trip fallback)
 */
export const PLAN_DEFAULT_ENABLED_FEATURES: Record<string, readonly string[]> = {
    free: [
        'modules.invoicing_sri',
    ],
    starter_monthly: [
        'modules.invoicing_sri',
        'modules.retentions',
        'modules.remission_guides',
        'modules.pos',
    ],
    starter_yearly: [
        'modules.invoicing_sri',
        'modules.retentions',
        'modules.remission_guides',
        'modules.pos',
    ],
    pro_monthly: [
        'modules.invoicing_sri',
        'modules.retentions',
        'modules.remission_guides',
        'modules.pos',
        'modules.accounting',
        'modules.hr_payroll',
        'modules.sri_received_sync',
    ],
    pro_yearly: [
        'modules.invoicing_sri',
        'modules.retentions',
        'modules.remission_guides',
        'modules.pos',
        'modules.accounting',
        'modules.hr_payroll',
        'modules.sri_received_sync',
    ],
    enterprise_monthly: [
        'modules.invoicing_sri',
        'modules.retentions',
        'modules.remission_guides',
        'modules.pos',
        'modules.accounting',
        'modules.hr_payroll',
        'modules.manufacturing',
        'modules.tools',
        'modules.crm',
        'modules.sri_received_sync',
    ],
    enterprise_yearly: [
        'modules.invoicing_sri',
        'modules.retentions',
        'modules.remission_guides',
        'modules.pos',
        'modules.accounting',
        'modules.hr_payroll',
        'modules.manufacturing',
        'modules.tools',
        'modules.crm',
        'modules.sri_received_sync',
    ],
    platform_unlimited: [
        'modules.invoicing_sri',
        'modules.retentions',
        'modules.remission_guides',
        'modules.pos',
        'modules.accounting',
        'modules.hr_payroll',
        'modules.manufacturing',
        'modules.tools',
        'modules.crm',
        'modules.sri_received_sync',
    ],
};

/**
 * Resuelve el conjunto de módulos RBAC permitidos a partir de una lista de features activas
 */
export function resolveAllowedModulesFromFeatures(activeFeatures: string[] | Record<string, boolean | number>): Set<RbacModule> {
    const allowed = new Set<RbacModule>(CORE_MODULES);

    const isFeatureActive = (code: string): boolean => {
        if (Array.isArray(activeFeatures)) {
            return activeFeatures.includes(code);
        }
        return Boolean(activeFeatures[code]);
    };

    for (const [featureCode, modules] of Object.entries(FEATURE_TO_MODULES_MAP)) {
        if (isFeatureActive(featureCode)) {
            for (const mod of modules) {
                allowed.add(mod);
            }
        }
    }

    return allowed;
}

/**
 * Resuelve los módulos RBAC permitidos para un plan determinado (O(1), en memoria pura)
 */
export function resolveAllowedModulesForPlan(planId: AnySaasPlanId = 'free'): Set<RbacModule> {
    const features = PLAN_DEFAULT_ENABLED_FEATURES[planId] || PLAN_DEFAULT_ENABLED_FEATURES.free;
    return resolveAllowedModulesFromFeatures(features as string[]);
}
