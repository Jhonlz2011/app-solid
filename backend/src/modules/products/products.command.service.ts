import { and, eq, sql, inArray } from '@app/schema';
import { db, withTenantContext, type Tx } from '../../core/db';
import { products, productVariants, productComponents } from '@app/schema/tables';
import { DomainError } from '../../core/errors';
import { cacheService } from '../../core/cache';
import { broadcastToTenant } from '../../core/sse/events';
import { RealtimeEvents } from '@app/schema/realtime-events';
import type { ProductBodyType } from '@app/schema/backend';
import { publicStorageService } from '../../core/storage';
import { checkProductReferences } from './products.query.service';
import { canCreateProduct } from '../saas/entitlements.service';

// =============================================================================
// Validation & Error Helpers
// =============================================================================

function extractSkuFromDetail(detail?: string): string {
    if (!detail) return '(desconocido)';
    const match = detail.match(/\(company_id, sku\)=\(\d+, (.+?)\)/);
    return match?.[1] ?? detail;
}

function rethrowProductConstraintError(err: unknown): never {
    const raw = err as { cause?: Record<string, unknown>; code?: string; constraint_name?: string; constraint?: string; detail?: string };
    const pgErr = (raw?.cause && typeof raw.cause === 'object' && 'code' in raw.cause ? raw.cause : raw) as {
        code?: string;
        constraint_name?: string;
        constraint?: string;
        detail?: string;
    };
    if (pgErr?.code === '23505') {
        const constraint = pgErr.constraint_name ?? pgErr.constraint;
        if (constraint === 'unq_variant_sku_company') {
            throw new DomainError(`SKU duplicado: ${extractSkuFromDetail(pgErr.detail)}`, 409);
        }
        if (constraint === 'unq_variant_default') {
            throw new DomainError('Debe haber solo una variante predeterminada por producto', 409);
        }
        if (constraint === 'unq_prod_component') {
            throw new DomainError('Componente duplicado en la lista de materiales', 409);
        }
    }
    throw err;
}

export function validateProductPayload(payload: ProductBodyType, productId?: number) {
    if (!payload.variants?.length) {
        throw new DomainError('El producto debe tener al menos una variante', 400);
    }
    const defaultCount = payload.variants.filter(v => v.is_default).length;
    if (defaultCount !== 1) {
        throw new DomainError('Debe haber exactamente una variante marcada como predeterminada', 400);
    }
    if (payload.product_type === 'SERVICIO' && payload.product_subtype != null) {
        throw new DomainError('Un servicio no puede tener subtipo de producto', 400);
    }
    if (payload.product_type === 'PRODUCTO' && !payload.product_subtype) {
        throw new DomainError('Un producto debe tener subtipo (SIMPLE, COMPUESTO o FABRICADO)', 400);
    }
    if (payload.components?.length && !['COMPUESTO', 'FABRICADO'].includes(payload.product_subtype ?? '')) {
        throw new DomainError('Solo productos COMPUESTO o FABRICADO pueden tener componentes', 400);
    }
    if (productId && payload.components?.some(c => c.component_product_id === productId)) {
        throw new DomainError('Un producto no puede contenerse a sí mismo como componente', 400);
    }
}

async function checkVariantReferences(tx: Tx, variantId: number): Promise<boolean> {
    const [result] = await tx
        .select({
            hasRefs: sql<boolean>`EXISTS(
                SELECT 1 FROM inventory_stock WHERE variant_id = ${variantId}
                UNION ALL SELECT 1 FROM inventory_movements WHERE variant_id = ${variantId}
                UNION ALL SELECT 1 FROM inventory_dimensional_items WHERE variant_id = ${variantId}
                UNION ALL SELECT 1 FROM purchase_order_items WHERE variant_id = ${variantId}
                UNION ALL SELECT 1 FROM invoice_items WHERE variant_id = ${variantId}
                UNION ALL SELECT 1 FROM manufacturing_orders WHERE output_variant_id = ${variantId}
                UNION ALL SELECT 1 FROM manufacturing_order_inputs WHERE variant_id = ${variantId}
                UNION ALL SELECT 1 FROM manufacturing_log WHERE variant_id = ${variantId}
                UNION ALL SELECT 1 FROM supplier_products WHERE variant_id = ${variantId}
                UNION ALL SELECT 1 FROM goods_receipt_items WHERE variant_id = ${variantId}
                UNION ALL SELECT 1 FROM material_request_items WHERE variant_id = ${variantId}
                UNION ALL SELECT 1 FROM material_request_dispatches WHERE variant_id = ${variantId}
                UNION ALL SELECT 1 FROM request_return_items WHERE variant_id = ${variantId}
            )`,
        })
        .from(sql`(SELECT 1) as dummy`);
    return result.hasRefs;
}

// =============================================================================
// =============================================================================
// Create Product
// =============================================================================

export async function createProduct(payload: ProductBodyType, userId: string, companyId: number) {
    validateProductPayload(payload);

    const effectiveHandle = payload.handle || payload.title.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

    const created = await withTenantContext({ companyId, userId }, async (tx: Tx) => {
        try {
            const quota = await canCreateProduct(companyId, tx);
            if (!quota.allowed) {
                throw new DomainError(
                    quota.reason || 'Has alcanzado el límite de productos de tu plan actual.',
                    403,
                    { code: 'PLAN_LIMIT_EXCEEDED' },
                );
            }

            const { variants, image_urls, components, ...productData } = payload;

            const [newProduct] = await tx
                .insert(products)
                .values({
                    company_id: companyId,
                    product_type: productData.product_type,
                    product_subtype: productData.product_subtype ?? null,
                    category_id: productData.category_id,
                    brand_id: productData.brand_id ?? null,
                    title: productData.title,
                    handle: effectiveHandle,
                    description: productData.description ?? null,
                    attributes: productData.attributes ?? {},
                    options: productData.options ?? [],
                    has_variants: productData.has_variants ?? (variants && variants.length > 1),
                    image_urls: image_urls ?? [],
                    uom_inventory_id: productData.uom_inventory_id,
                    has_dimensional_tracking: productData.has_dimensional_tracking,
                    min_stock_alert: productData.min_stock_alert?.toString() ?? '0',
                    default_unit_price: productData.default_unit_price.toString(),
                    iva_rate_code: productData.iva_rate_code,
                    is_active: productData.is_active,
                    created_by: userId,
                    updated_by: userId,
                })
                .returning();

            if (variants && variants.length > 0) {
                await tx.insert(productVariants).values(
                    variants.map((v, idx) => ({
                        company_id: companyId,
                        product_id: newProduct.id,
                        sku: v.sku,
                        variant_name: v.variant_name ?? null,
                        variant_attributes: v.variant_attributes ?? {},
                        content_quantity: v.content_quantity.toString(),
                        sale_uom_id: v.sale_uom_id ?? null,
                        unit_price: v.unit_price?.toString() ?? null,
                        last_cost: v.last_cost?.toString() ?? '0',
                        barcode: v.barcode ?? null,
                        barcode_type: v.barcode_type ?? 'CUSTOM',
                        image_urls: v.image_urls ?? null,
                        std_length_cm: v.std_length_cm?.toString() ?? null,
                        std_width_cm: v.std_width_cm?.toString() ?? null,
                        is_default: v.is_default,
                        is_active: v.is_active,
                        sort_order: v.sort_order ?? idx,
                    }))
                );
            }

            if (components && components.length > 0) {
                if (components.some(c => c.component_product_id === newProduct.id)) {
                    throw new DomainError('Un producto no puede contenerse a sí mismo como componente', 400);
                }
                await tx.insert(productComponents).values(
                    components.map(c => ({
                        company_id: companyId,
                        parent_product_id: newProduct.id,
                        component_product_id: c.component_product_id,
                        quantity_per_parent: c.quantity_per_parent.toString(),
                        is_reversible: c.is_reversible ?? true,
                        notes: c.notes ?? null,
                    }))
                );
            }

            return newProduct;
        } catch (err) {
            rethrowProductConstraintError(err);
        }
    });

    // POST-COMMIT HOOKS
    await cacheService.bumpNamespaceVersion(`products:c${companyId}`);
    broadcastToTenant(companyId, RealtimeEvents.ENTITY.CREATED, { type: 'product', id: created.id, entity: created }, 'products');

    return created;
}

// =============================================================================
// Update Product
// =============================================================================

export async function updateProduct(productId: number, payload: Partial<ProductBodyType>, userId: string, companyId: number) {
    if (payload.variants !== undefined && payload.product_type !== undefined) {
        validateProductPayload(payload as ProductBodyType, productId);
    }

    const { variants, image_urls, components, ...productData } = payload;
    let oldImageUrls: string[] = [];

    const updated = await withTenantContext({ companyId, userId }, async (tx: Tx) => {
        try {
            const updateValues: Partial<typeof products.$inferInsert> = {
                updated_at: new Date(),
                updated_by: userId,
            };

            if (productData.product_type !== undefined) updateValues.product_type = productData.product_type;
            if (productData.product_subtype !== undefined) updateValues.product_subtype = productData.product_subtype;
            if (productData.category_id !== undefined) updateValues.category_id = productData.category_id;
            if (productData.brand_id !== undefined) updateValues.brand_id = productData.brand_id;
            if (productData.title !== undefined) updateValues.title = productData.title;
            if (productData.handle !== undefined) updateValues.handle = productData.handle;
            if (productData.description !== undefined) updateValues.description = productData.description;
            if (productData.attributes !== undefined) updateValues.attributes = productData.attributes;
            if (productData.options !== undefined) updateValues.options = productData.options;
            if (productData.has_variants !== undefined) updateValues.has_variants = productData.has_variants;
            if (image_urls !== undefined) updateValues.image_urls = image_urls;
            if (productData.uom_inventory_id !== undefined) updateValues.uom_inventory_id = productData.uom_inventory_id;
            if (productData.has_dimensional_tracking !== undefined) updateValues.has_dimensional_tracking = productData.has_dimensional_tracking;
            if (productData.min_stock_alert !== undefined) updateValues.min_stock_alert = productData.min_stock_alert?.toString();
            if (productData.default_unit_price !== undefined) updateValues.default_unit_price = productData.default_unit_price.toString();
            if (productData.iva_rate_code !== undefined) updateValues.iva_rate_code = productData.iva_rate_code;
            if (productData.is_active !== undefined) updateValues.is_active = productData.is_active;

            const [currentProduct] = await tx
                .select({ image_urls: products.image_urls })
                .from(products)
                .where(and(eq(products.id, productId), eq(products.company_id, companyId)));
            oldImageUrls = (currentProduct?.image_urls as string[] | null) ?? [];

            const [updatedProduct] = await tx
                .update(products)
                .set(updateValues)
                .where(and(eq(products.id, productId), eq(products.company_id, companyId)))
                .returning();

            if (!updatedProduct) throw new DomainError('Producto no encontrado', 404);

            if (variants !== undefined) {
                const existingVariants = await tx
                    .select({ id: productVariants.id })
                    .from(productVariants)
                    .where(and(
                        eq(productVariants.product_id, productId),
                        eq(productVariants.company_id, companyId)
                    ));

                const existingIds = new Set(existingVariants.map(v => v.id));
                const incomingIds = new Set(
                    variants.filter(v => v.id != null).map(v => v.id!)
                );

                const toDelete = [...existingIds].filter(id => !incomingIds.has(id));
                for (const variantId of toDelete) {
                    const hasRefs = await checkVariantReferences(tx, variantId);
                    if (hasRefs) {
                        await tx.update(productVariants)
                            .set({ is_active: false })
                            .where(and(
                                eq(productVariants.id, variantId),
                                eq(productVariants.company_id, companyId)
                            ));
                    } else {
                        await tx.delete(productVariants)
                            .where(and(
                                eq(productVariants.id, variantId),
                                eq(productVariants.company_id, companyId)
                            ));
                    }
                }

                for (const v of variants) {
                    const values = {
                        company_id: companyId,
                        product_id: productId,
                        sku: v.sku,
                        variant_name: v.variant_name ?? null,
                        variant_attributes: v.variant_attributes ?? {},
                        content_quantity: v.content_quantity.toString(),
                        sale_uom_id: v.sale_uom_id ?? null,
                        unit_price: v.unit_price?.toString() ?? null,
                        last_cost: v.last_cost?.toString() ?? '0',
                        barcode: v.barcode ?? null,
                        barcode_type: v.barcode_type ?? 'CUSTOM',
                        image_urls: v.image_urls ?? null,
                        std_length_cm: v.std_length_cm?.toString() ?? null,
                        std_width_cm: v.std_width_cm?.toString() ?? null,
                        is_default: v.is_default,
                        is_active: v.is_active,
                        sort_order: v.sort_order ?? 0,
                    };

                    if (v.id != null && existingIds.has(v.id)) {
                        await tx.update(productVariants)
                            .set(values)
                            .where(and(
                                eq(productVariants.id, v.id),
                                eq(productVariants.company_id, companyId)
                            ));
                    } else {
                        await tx.insert(productVariants).values(values);
                    }
                }
            }

            if (components !== undefined) {
                if (components.some(c => c.component_product_id === productId)) {
                    throw new DomainError('Un producto no puede contenerse a sí mismo como componente', 400);
                }

                await tx.delete(productComponents)
                    .where(and(
                        eq(productComponents.parent_product_id, productId),
                        eq(productComponents.company_id, companyId)
                    ));

                if (components.length > 0) {
                    await tx.insert(productComponents).values(
                        components.map(c => ({
                            company_id: companyId,
                            parent_product_id: productId,
                            component_product_id: c.component_product_id,
                            quantity_per_parent: c.quantity_per_parent.toString(),
                            is_reversible: c.is_reversible ?? true,
                            notes: c.notes ?? null,
                        }))
                    );
                }
            }

            return updatedProduct;
        } catch (err) {
            rethrowProductConstraintError(err);
        }
    });

    // POST-COMMIT HOOKS
    await cacheService.bumpNamespaceVersion(`products:c${companyId}`);
    broadcastToTenant(companyId, RealtimeEvents.ENTITY.UPDATED, { type: 'product', id: updated.id, entity: updated }, 'products');

    if (image_urls !== undefined && oldImageUrls.length > 0) {
        const newUrls = new Set(image_urls ?? []);
        const removedUrls = oldImageUrls.filter(url => !newUrls.has(url));
        if (removedUrls.length > 0) {
            Promise.allSettled(
                removedUrls.map(url => publicStorageService.deleteObject(url))
            ).catch(err => console.warn('[R2] Deferred image cleanup on update failed:', err));
        }
    }

    return updated;
}

// =============================================================================
// Deactivate / Restore / Hard Delete
// =============================================================================

export async function deactivateProduct(productId: number, userId: string, companyId: number) {
    await withTenantContext({ companyId, userId }, async (tx) => {
        const [updated] = await tx
            .update(products)
            .set({ is_active: false, updated_at: new Date(), updated_by: userId })
            .where(and(eq(products.id, productId), eq(products.company_id, companyId)))
            .returning();

        if (!updated) throw new DomainError('Producto no encontrado', 404);

        await tx.update(productVariants)
            .set({ is_active: false })
            .where(and(eq(productVariants.product_id, productId), eq(productVariants.company_id, companyId)));
    });

    await cacheService.bumpNamespaceVersion(`products:c${companyId}`);
    broadcastToTenant(companyId, RealtimeEvents.ENTITY.UPDATED, { type: 'product', id: productId, is_active: false }, 'products');
    return { success: true };
}

export async function restoreProduct(productId: number, userId: string, companyId: number) {
    await withTenantContext({ companyId, userId }, async (tx) => {
        const [updated] = await tx
            .update(products)
            .set({ is_active: true, updated_at: new Date(), updated_by: userId })
            .where(and(eq(products.id, productId), eq(products.company_id, companyId)))
            .returning();

        if (!updated) throw new DomainError('Producto no encontrado', 404);

        await tx.update(productVariants)
            .set({ is_active: true })
            .where(and(eq(productVariants.product_id, productId), eq(productVariants.company_id, companyId)));
    });

    await cacheService.bumpNamespaceVersion(`products:c${companyId}`);
    broadcastToTenant(companyId, RealtimeEvents.ENTITY.UPDATED, { type: 'product', id: productId, is_active: true }, 'products');
    return { success: true };
}

export async function hardDeleteProduct(productId: number, companyId: number) {
    const refs = await checkProductReferences(productId, companyId);
    if (!refs.canDelete) {
        const details: string[] = [];
        if (refs.inventoryStock > 0) details.push(`stock: ${refs.inventoryStock}`);
        if (refs.inventoryMovements > 0) details.push(`movimientos: ${refs.inventoryMovements}`);
        if (refs.purchaseOrderItems > 0) details.push(`órdenes de compra: ${refs.purchaseOrderItems}`);
        if (refs.invoiceItems > 0) details.push(`facturas: ${refs.invoiceItems}`);
        if (refs.workOrderItems > 0) details.push(`órdenes de trabajo: ${refs.workOrderItems}`);
        if (refs.manufacturingOrders > 0) details.push(`órdenes de manufactura: ${refs.manufacturingOrders}`);
        if (refs.supplierProducts > 0) details.push(`proveedores: ${refs.supplierProducts}`);
        if (refs.materialRequestItems > 0) details.push(`solicitudes: ${refs.materialRequestItems}`);
        throw new DomainError(
            `No se puede eliminar: el producto tiene ${refs.total} referencia(s) en el sistema (${details.join(', ')})`,
            409
        );
    }

    const { productImages, variantImages } = await withTenantContext({ companyId }, async (tx) => {
        const pImages = await tx
            .select({ image_urls: products.image_urls })
            .from(products)
            .where(and(eq(products.id, productId), eq(products.company_id, companyId)));
        
        const vImages = await tx
            .select({ image_urls: productVariants.image_urls })
            .from(productVariants)
            .where(and(eq(productVariants.product_id, productId), eq(productVariants.company_id, companyId)));

        const [deleted] = await tx
            .delete(products)
            .where(and(eq(products.id, productId), eq(products.company_id, companyId)))
            .returning();

        if (!deleted) throw new DomainError('Producto no encontrado', 404);
        return { productImages: pImages, variantImages: vImages };
    });

    const allUrls: string[] = [];
    if (productImages[0]?.image_urls) {
        allUrls.push(...(productImages[0].image_urls as string[]));
    }
    for (const v of variantImages) {
        if (v.image_urls && Array.isArray(v.image_urls)) {
            allUrls.push(...(v.image_urls as string[]));
        }
    }
    if (allUrls.length > 0) {
        Promise.allSettled(
            allUrls.map(url => publicStorageService.deleteObject(url))
        ).catch(err => console.warn('[R2] Deferred product image cleanup failed:', err));
    }

    await cacheService.bumpNamespaceVersion(`products:c${companyId}`);
    broadcastToTenant(companyId, RealtimeEvents.ENTITY.DELETED, { type: 'product', id: productId }, 'products');
    return { success: true };
}

// =============================================================================
// Bulk Operations
// =============================================================================

export async function bulkDeactivateProducts(ids: number[], userId: string, companyId: number) {
    await withTenantContext({ companyId, userId }, async (tx) => {
        await tx
            .update(products)
            .set({ is_active: false, updated_at: new Date(), updated_by: userId })
            .where(and(inArray(products.id, ids), eq(products.company_id, companyId)));

        await tx
            .update(productVariants)
            .set({ is_active: false })
            .where(and(inArray(productVariants.product_id, ids), eq(productVariants.company_id, companyId)));
    });

    await cacheService.bumpNamespaceVersion(`products:c${companyId}`);
    broadcastToTenant(companyId, RealtimeEvents.ENTITY.UPDATED, { type: 'product', ids, is_active: false }, 'products');
    return { affected: ids.length };
}

export async function bulkRestoreProducts(ids: number[], userId: string, companyId: number) {
    await withTenantContext({ companyId, userId }, async (tx) => {
        await tx
            .update(products)
            .set({ is_active: true, updated_at: new Date(), updated_by: userId })
            .where(and(inArray(products.id, ids), eq(products.company_id, companyId)));

        await tx
            .update(productVariants)
            .set({ is_active: true })
            .where(and(inArray(productVariants.product_id, ids), eq(productVariants.company_id, companyId)));
    });

    await cacheService.bumpNamespaceVersion(`products:c${companyId}`);
    broadcastToTenant(companyId, RealtimeEvents.ENTITY.UPDATED, { type: 'product', ids, is_active: true }, 'products');
    return { affected: ids.length };
}
