import { adminDb } from '../../core/db';
import { authMenuItems, authMenuCustom } from '@app/schema/tables';
import { eq, asc, sql, isNull, and, isNotNull } from '@app/schema';
import type { MenuItemStatus, RbacModule } from '@app/schema/enums';
import { getUserAuthContext } from '../rbac/rbac.permission.service';
import { cacheService } from '../../core/cache';
import { DomainError, NotFoundError } from '../../core/errors';
import { RealtimeEvents } from '@app/schema/realtime-events';
import { broadcastToTenant } from '../../core/sse/events';
import { getTenantEntitlements, hasUsableSubscription, type TenantEntitlements } from '../saas/entitlements.service';
import { resolveAllowedModulesFromFeatures, FEATURE_TO_MODULES_MAP} from '@app/schema/backend';


// Keep backward-compatible interface
export interface ModuleConfig {
    key: string;
    label: string;
    icon?: string;
    path?: string;
    pathAlias?: string;
    permission?: string;
    status?: MenuItemStatus;
    children?: ModuleConfig[];
}

export interface DbMenuItem {
    id: number;
    key: string;
    label: string;
    icon: string | null;
    path: string | null;
    path_alias: string | null;
    parent_id: number | null;
    sort_order: number | null;
    permission_prefix: string | null;
    status: MenuItemStatus | null;
}

const RESERVED_ALIASES = new Set([
    '/api',
    '/login',
    '/register',
    '/verify-email',
    '/reset-password',
    '/forgot-password',
    '/auth',
    '/settings',
]);

export interface TenantRouteMetadata {
    aliases: Record<string, string>;
    labels: Record<string, string>;
}

/**
 * Invalidate Redis caches for menus and route aliases and broadcast SSE event
 */
export async function invalidateMenuCaches(companyId?: number | null) {
    if (companyId) {
        await cacheService.del(
            `menus:${companyId}`,
            `menus:all:${companyId}`,
            `menus:${companyId}:global`,
            `aliases:${companyId}`,
            `route_meta:${companyId}`
        );
        broadcastToTenant(companyId, RealtimeEvents.MENU.UPDATED, { companyId }, RealtimeEvents.ROOMS.MENU).catch((err) => {
            console.error('Failed to broadcast MENU.UPDATED event:', err);
        });
        return;
    }

    // Global catalog mutations are system operations and intentionally flush
    // all tenant projections. Tenant mutations use the branch above.
    await cacheService.invalidate('menus:*');
    await cacheService.invalidate('aliases:*');
    await cacheService.invalidate('route_meta:*');
}

/**
 * Validates that proposed parent_id overrides do not introduce self-parenting or cycles.
 */
function assertNoMenuCycles(
    currentItems: DbMenuItem[],
    parentOverrides: Map<number, number | null>,
): void {
    const parentById = new Map<number, number | null>();
    for (const item of currentItems) {
        parentById.set(item.id, item.parent_id ?? null);
    }
    for (const [id, parentId] of parentOverrides.entries()) {
        if (parentId !== null) {
            if (parentId === id) {
                throw new DomainError('Un elemento de menú no puede ser su propio padre.', 400, { code: 'VALIDATION_ERROR' });
            }
            if (!parentById.has(parentId)) {
                throw new DomainError('El elemento padre seleccionado no existe.', 400, { code: 'VALIDATION_ERROR' });
            }
        }
        parentById.set(id, parentId);
    }

    for (const id of parentOverrides.keys()) {
        const visited = new Set<number>([id]);
        let cursor = parentById.get(id) ?? null;
        while (cursor !== null) {
            if (visited.has(cursor)) {
                throw new DomainError('La jerarquía de menú contiene una referencia circular inválida.', 400, { code: 'VALIDATION_ERROR' });
            }
            visited.add(cursor);
            cursor = parentById.get(cursor) ?? null;
        }
    }
}

/**
 * Get menu tree for a specific user, filtered by their permissions.
 * Queries tenant-specific rows (company_id = N), falls back to global template (company_id IS NULL).
 */
export async function getTenantMenuItems(companyId?: number | null): Promise<DbMenuItem[]> {
    if (companyId) {
        const rows = await adminDb
            .select({
                id: authMenuItems.id,
                company_id: sql<number | null>`${companyId}`,
                key: authMenuItems.key,
                label: sql<string>`COALESCE(${authMenuCustom.label}, ${authMenuItems.label})`,
                icon: sql<string | null>`COALESCE(${authMenuCustom.icon}, ${authMenuItems.icon})`,
                path: authMenuItems.path,
                path_alias: sql<string | null>`COALESCE(${authMenuCustom.path_alias}, ${authMenuItems.path_alias})`,
                parent_id: sql<number | null>`COALESCE(${authMenuCustom.parent_id}, ${authMenuItems.parent_id})`,
                sort_order: sql<number | null>`COALESCE(${authMenuCustom.sort_order}, ${authMenuItems.sort_order})`,
                permission_prefix: authMenuItems.permission_prefix,
                status: authMenuItems.status,
            })
            .from(authMenuItems)
            .leftJoin(
                authMenuCustom,
                and(
                    eq(authMenuCustom.menu_item_id, authMenuItems.id),
                    eq(authMenuCustom.company_id, companyId)
                )
            )
            .orderBy(
                asc(sql`COALESCE(${authMenuCustom.parent_id}, ${authMenuItems.parent_id})`),
                asc(sql`COALESCE(${authMenuCustom.sort_order}, ${authMenuItems.sort_order})`)
            );

        return rows as DbMenuItem[];
    }

    // Global template items
    return adminDb
        .select()
        .from(authMenuItems)
        .orderBy(asc(authMenuItems.parent_id), asc(authMenuItems.sort_order)) as Promise<DbMenuItem[]>;
}

/**
 * Filters flat menu items by the modules allowed in the tenant's plan.
 * Retains ancestors (folders) only if they contain at least one accessible module.
 */
function filterMenusByPlan(menus: DbMenuItem[], allowedModules: Set<RbacModule>): DbMenuItem[] {
    const allowedMenuIds = new Set<number>();

    for (const menu of menus) {
        if (menu.status && menu.status !== 'active') continue;

        if (menu.permission_prefix) {
            if (allowedModules.has(menu.permission_prefix as RbacModule)) {
                allowedMenuIds.add(menu.id);
            }
        } else if (menu.path) {
            const isDisallowed = Object.entries(FEATURE_TO_MODULES_MAP).some(([_, mods]) => {
                return mods.includes(menu.key as RbacModule) && !mods.some(m => allowedModules.has(m));
            });
            if (!isDisallowed) {
                allowedMenuIds.add(menu.id);
            }
        }
    }

    // Retain ancestors of allowed items (with cycle guard)
    const menuMap = new Map(menus.map(m => [m.id, m]));
    const finalIds = new Set<number>(allowedMenuIds);
    for (const id of allowedMenuIds) {
        const visited = new Set<number>([id]);
        let currentParentId = menuMap.get(id)?.parent_id;
        while (currentParentId && !visited.has(currentParentId)) {
            visited.add(currentParentId);
            finalIds.add(currentParentId);
            currentParentId = menuMap.get(currentParentId)?.parent_id;
        }
    }

    const filtered = menus.filter(m => finalIds.has(m.id));

    // Remove empty parents with no path
    return filtered.filter(menu => {
        if (menu.path) return true;
        return filtered.some(m => m.parent_id === menu.id);
    });
}

/**
 * Get menu tree for a specific user, filtered by their permissions and company plan.
 * Integrates tenant customizations over global system catalog.
 */
export async function getMenuForUser(
    userId: string | number,
    companyId: number,
    prefetched?: {
        roles?: string[];
        permissions?: string[];
        entitlements?: TenantEntitlements | null;
    },
): Promise<ModuleConfig[]> {
    const [authCtx, allMenus, entitlements] = await Promise.all([
        prefetched?.roles && prefetched?.permissions
            ? Promise.resolve({ roles: prefetched.roles, permissions: prefetched.permissions })
            : getUserAuthContext(userId, companyId),
        cacheService.getOrSet(`menus:${companyId}`, () => getTenantMenuItems(companyId), 86400),
        prefetched?.entitlements !== undefined
            ? Promise.resolve(prefetched.entitlements)
            : getTenantEntitlements(companyId),
    ]);

    const { roles, permissions } = authCtx;

    // Step 1: Filter by company's plan features (Tenant Entitlement)
    let planFilteredMenus = allMenus;
    if (entitlements) {
        if (!hasUsableSubscription(entitlements)) {
            return [];
        }
        const allowedModules = resolveAllowedModulesFromFeatures(entitlements.features);
        planFilteredMenus = filterMenusByPlan(planFilteredMenus, allowedModules);
    }

    // Step 2: Superadmin bypasses user RBAC, but strictly respects company plan entitlements
    const isAdmin = roles.includes('superadmin');
    if (isAdmin) return buildMenuTree(planFilteredMenus);

    // Step 3: Regular users are filtered by their role permissions within allowed modules
    return buildMenuTree(filterByPermissions(planFilteredMenus, permissions));
}

/**
 * Get full menu tree for admin panel (filtered by plan if companyId is provided)
 */
export async function getFullMenuTree(companyId: number): Promise<ModuleConfig[]> {
    const [allMenus, entitlements] = await Promise.all([
        cacheService.getOrSet(`menus:all:${companyId}`, () => getTenantMenuItems(companyId), 86400),
        getTenantEntitlements(companyId),
    ]);

    let planFilteredMenus = allMenus;
    if (entitlements) {
        if (!hasUsableSubscription(entitlements)) {
            return [];
        }
        const allowedModules = resolveAllowedModulesFromFeatures(entitlements.features);
        planFilteredMenus = filterMenusByPlan(planFilteredMenus, allowedModules);
    }

    return buildMenuTree(planFilteredMenus);
}

/**
 * Backward compatibility alias for getAllMenuItems
 */
export async function getAllMenuItems(companyId?: number | null) {
    return getTenantMenuItems(companyId);
}

/**
 * Update a tenant-scoped menu item (label, path_alias, icon, sort_order, status)
 */
export async function updateTenantMenuItem(
    id: number,
    companyId: number,
    data: {
        label?: string;
        path_alias?: string | null;
        icon?: string | null;
        sort_order?: number;
        parent_id?: number | null;
        status?: MenuItemStatus;
    }
) {
    if (!Number.isInteger(companyId) || companyId <= 0) {
        throw new DomainError('Empresa requerida para modificar el menú.', 400);
    }

    // Validate path_alias if provided
    let cleanAlias: string | null | undefined = undefined;
    if (data.path_alias !== undefined) {
        if (data.path_alias === null || data.path_alias.trim() === '') {
            cleanAlias = null;
        } else {
            let alias = data.path_alias.trim();
            if (!alias.startsWith('/')) {
                alias = `/${alias}`;
            }
            if (alias.length > 1 && alias.endsWith('/')) {
                alias = alias.slice(0, -1);
            }
            const lower = alias.toLowerCase();
            if (RESERVED_ALIASES.has(lower)) {
                throw new DomainError(`El alias "${alias}" es una ruta reservada del sistema y no puede ser utilizada.`, 400, { code: 'VALIDATION_ERROR' });
            }
            cleanAlias = alias;
        }
    }

    // Handle tenant-scoped update (UPSERT in authMenuCustom)
    if (companyId) {
        // Verify master item exists
        const masterItem = await adminDb
            .select()
            .from(authMenuItems)
            .where(eq(authMenuItems.id, id))
            .limit(1);

        if (masterItem.length === 0) {
            throw new NotFoundError('Elemento de menú no encontrado en el catálogo maestro');
        }

        if (data.parent_id !== undefined) {
            const existingItems = await getTenantMenuItems(companyId);
            assertNoMenuCycles(existingItems, new Map([[id, data.parent_id]]));
        }

        const cleanLabel = data.label !== undefined ? data.label.trim() : null;

        await adminDb
            .insert(authMenuCustom)
            .values({
                company_id: companyId,
                menu_item_id: id,
                label: cleanLabel,
                icon: data.icon !== undefined ? data.icon : null,
                path_alias: cleanAlias !== undefined ? cleanAlias : null,
                sort_order: data.sort_order !== undefined ? data.sort_order : null,
                parent_id: data.parent_id !== undefined ? data.parent_id : null,
            })
            .onConflictDoUpdate({
                target: [authMenuCustom.company_id, authMenuCustom.menu_item_id],
                set: {
                    ...(data.label !== undefined ? { label: cleanLabel } : {}),
                    ...(cleanAlias !== undefined ? { path_alias: cleanAlias } : {}),
                    ...(data.icon !== undefined ? { icon: data.icon } : {}),
                    ...(data.sort_order !== undefined ? { sort_order: data.sort_order } : {}),
                    ...(data.parent_id !== undefined ? { parent_id: data.parent_id } : {}),
                    updatedAt: new Date(),
                },
            });

        await invalidateMenuCaches(companyId);
        const allItems = await getTenantMenuItems(companyId);
        return allItems.filter(m => m.id === id);
    }

    // Superadmin editing global template
    const globalPayload: Record<string, any> = {};
    if (data.label !== undefined) globalPayload.label = data.label.trim();
    if (cleanAlias !== undefined) globalPayload.path_alias = cleanAlias;
    if (data.icon !== undefined) globalPayload.icon = data.icon;
    if (data.sort_order !== undefined) globalPayload.sort_order = data.sort_order;
    if (data.parent_id !== undefined) globalPayload.parent_id = data.parent_id;
    if (data.status !== undefined) globalPayload.status = data.status;

    const result = await adminDb
        .update(authMenuItems)
        .set(globalPayload)
        .where(eq(authMenuItems.id, id))
        .returning();

    await invalidateMenuCaches(null);
    return result as DbMenuItem[];
}

/**
 * Backward compatibility alias
 */
export async function updateMenuItem(
    id: number,
    data: { label?: string; path_alias?: string | null; icon?: string | null; sort_order?: number; parent_id?: number | null; status?: MenuItemStatus },
    companyId: number
) {
    return updateTenantMenuItem(id, companyId, data);
}

/**
 * Reorder multiple menu items for a tenant (and optionally reparent)
 */
export async function reorderTenantMenuItems(
    companyId: number,
    items: { id: number; sort_order: number; parent_id?: number | null }[]
) {
    if (!Number.isInteger(companyId) || companyId <= 0) {
        throw new DomainError('Empresa requerida para reordenar el menú.', 400);
    }

    if (items.length === 0) return [];

    const parentOverrides = new Map<number, number | null>();
    for (const item of items) {
        if (item.parent_id !== undefined) {
            parentOverrides.set(item.id, item.parent_id);
        }
    }
    if (parentOverrides.size > 0) {
        const existingItems = await getTenantMenuItems(companyId);
        assertNoMenuCycles(existingItems, parentOverrides);
    }

    if (companyId) {
        for (const item of items) {
            await adminDb
                .insert(authMenuCustom)
                .values({
                    company_id: companyId,
                    menu_item_id: item.id,
                    sort_order: item.sort_order,
                    parent_id: item.parent_id ?? null,
                })
                .onConflictDoUpdate({
                    target: [authMenuCustom.company_id, authMenuCustom.menu_item_id],
                    set: {
                        sort_order: item.sort_order,
                        ...(item.parent_id !== undefined ? { parent_id: item.parent_id } : {}),
                        updatedAt: new Date(),
                    },
                });
        }
    } else {
        const hasParentId = items.some(i => i.parent_id !== undefined);
        const sortCases = items.map(i => sql`WHEN ${i.id} THEN ${i.sort_order}`);
        const parentCases = hasParentId
            ? items.map(i => i.parent_id !== undefined ? sql`WHEN ${i.id} THEN ${i.parent_id}` : sql`WHEN ${i.id} THEN parent_id`)
            : [];
        const ids = items.map(i => i.id);

        await adminDb.execute(sql`
            UPDATE auth_menu_items SET
                sort_order = CASE id
                    ${sql.join(sortCases, sql` `)}
                END
                ${hasParentId ? sql`, parent_id = CASE id ${sql.join(parentCases, sql` `)} END` : sql``}
            WHERE id IN (${sql.join(ids.map(id => sql`${id}`), sql`, `)})
              AND company_id IS NULL
        `);
    }

    await invalidateMenuCaches(companyId);
    return items;
}

/**
 * Backward compatibility alias
 */
export async function reorderMenuItems(items: { id: number; sort_order: number; parent_id?: number | null }[], companyId: number) {
    return reorderTenantMenuItems(companyId, items);
}

/**
 * Reset tenant menu back to system default template (atomic DELETE)
 */
export async function resetTenantMenuToDefault(companyId: number) {
    await adminDb
        .delete(authMenuCustom)
        .where(eq(authMenuCustom.company_id, companyId));

    await invalidateMenuCaches(companyId);
    return { success: true };
}

/**
 * Filter menus based on user permissions using permission_prefix.
 * User must explicitly have the specific {prefix}.read permission to see a leaf menu,
 * and we must include all parent menus of accessible children to preserve the tree structure.
 * Items with status === 'development' are preserved so all users see locked features.
 */
function filterByPermissions(menus: DbMenuItem[], permissions: string[]): DbMenuItem[] {
    const permissionSet = new Set(permissions);
    const accessibleMenuIds = new Set<number>();

    // Step 1: Identify explicitly accessible menus
    for (const menu of menus) {
        // Items in development are visible in the UI with a lock icon for all authenticated users
        if (menu.status === 'development') {
            accessibleMenuIds.add(menu.id);
        } else if (!menu.permission_prefix) {
            // Leaf menus without permission prefixes are accessible if they have a path
            if (menu.path) {
                accessibleMenuIds.add(menu.id);
            }
        } else {
            // Strict .read check for explicit access
            if (permissionSet.has(`${menu.permission_prefix}.read`)) {
                accessibleMenuIds.add(menu.id);
            }
        }
    }

    // Step 2: Ensure all ancestors (parents) of accessible menus are also included (with cycle guard)
    const menuMap = new Map(menus.map(m => [m.id, m]));
    const finalMenuIds = new Set<number>(accessibleMenuIds);

    for (const id of accessibleMenuIds) {
        const visited = new Set<number>([id]);
        let currentParentId = menuMap.get(id)?.parent_id;
        while (currentParentId && !visited.has(currentParentId)) {
            visited.add(currentParentId);
            finalMenuIds.add(currentParentId);
            currentParentId = menuMap.get(currentParentId)?.parent_id;
        }
    }

    // Step 3: Filter the original list
    const result = menus.filter(menu => finalMenuIds.has(menu.id));

    // Step 4: Final cleanup — remove any parent menus that ended up with no accessible children and have no path
    return result.filter(menu => {
        if (menu.path) return true;
        // Check if this menu acts as a parent to any other menu in the final result
        return result.some(m => m.parent_id === menu.id);
    });
}

/**
 * Build hierarchical tree from flat menu list
 */
function buildMenuTree(menus: DbMenuItem[]): ModuleConfig[] {
    const menuMap = new Map<number, ModuleConfig & { _id: number }>();

    // First pass: create all nodes
    for (const menu of menus) {
        menuMap.set(menu.id, {
            _id: menu.id,
            key: menu.key,
            label: menu.label,
            icon: menu.icon ?? undefined,
            path: menu.path ?? undefined,
            pathAlias: menu.path_alias ?? undefined,
            permission: menu.permission_prefix ? `${menu.permission_prefix}.read` : undefined,
            status: menu.status ?? undefined,
            children: [],
        });
    }

    // Second pass: build tree
    const roots: ModuleConfig[] = [];

    for (const menu of menus) {
        const node = menuMap.get(menu.id)!;

        if (menu.parent_id === null) {
            roots.push(node);
        } else {
            const parent = menuMap.get(menu.parent_id);
            if (parent) {
                parent.children = parent.children || [];
                parent.children.push(node);
            }
        }
    }

    // Clean up: remove _id and empty children arrays
    const cleanNode = (node: ModuleConfig & { _id?: number }): ModuleConfig => {
        const { _id, ...rest } = node;
        if (rest.children && rest.children.length === 0) {
            delete rest.children;
        } else if (rest.children) {
            rest.children = rest.children.map(cleanNode);
        }
        return rest;
    };

    return roots.map(cleanNode);
}

/**
 * Returns route metadata (aliases and dynamic labels) for a tenant.
 * Used by SPA Renderer to pre-inject route-aliases and route-labels for 0ms cold start.
 */
export async function getTenantRouteMetadata(companyId: number): Promise<TenantRouteMetadata> {
    return cacheService.getOrSet(`route_meta:${companyId}`, async () => {
        const items = await adminDb
            .select({
                path: authMenuItems.path,
                path_alias: sql<string | null>`COALESCE(${authMenuCustom.path_alias}, ${authMenuItems.path_alias})`,
                label: sql<string>`COALESCE(${authMenuCustom.label}, ${authMenuItems.label})`,
            })
            .from(authMenuItems)
            .leftJoin(
                authMenuCustom,
                and(
                    eq(authMenuCustom.menu_item_id, authMenuItems.id),
                    eq(authMenuCustom.company_id, companyId)
                )
            )
            .where(isNotNull(authMenuItems.path));

        const aliases: Record<string, string> = {};
        const labels: Record<string, string> = {};

        for (const m of items) {
            if (m.path) {
                if (m.label) {
                    labels[m.path] = m.label;
                }
                if (m.path_alias && m.path !== m.path_alias) {
                    aliases[m.path_alias] = m.path;
                    if (m.label) {
                        labels[m.path_alias] = m.label;
                    }
                }
            }
        }

        return { aliases, labels };
    }, 86400);
}

/**
 * Returns the route alias map for a tenant (alias → real path).
 * Used by SPA Renderer to inject pre-boot script for 100% alias mitigation.
 */
export async function getRouteAliases(companyId: number): Promise<Record<string, string>> {
    const meta = await getTenantRouteMetadata(companyId);
    return meta.aliases;
}
