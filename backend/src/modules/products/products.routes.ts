import { Elysia, t } from 'elysia';
import { withTenantContext } from '../../core/db';
import { companies } from '@app/schema/tables';
import { eq } from '@app/schema';
import { canUploadStorageBytes, recordTenantStorageDelta } from '../saas/entitlements.service';
import { tenantGuard } from '../../plugins/tenant-guard';
import { rbac } from '../../plugins/rbac';
import {
    createProduct,
    updateProduct,
    deactivateProduct,
    restoreProduct,
    hardDeleteProduct,
    bulkDeactivateProducts,
    bulkRestoreProducts,
} from './products.command.service';
import { listProducts,getProduct, checkProductReferences, getProductFacets,
    generateSku,
    getVariantBySkuOrBarcode,
    } from './products.query.service'
import { publicStorageService, resolveSafeR2Key } from '../../core/storage';
import { DomainError } from '../../core/errors';
import {
    ProductBodySchema,
    ProductUploadImagesBodySchema,
    ProductDeleteImageBodySchema,
    ProductListQuerySchema,
    ProductFacetsQuerySchema,
    GenerateSkuQuerySchema,
    IdParamSchema,
    BulkIdsBodySchema,
    type ProductBodyType
} from '@app/schema/backend';

export const productRoutes = new Elysia({ prefix: '/products', tags: ['Products'] })
    .use(tenantGuard)
    .use(rbac)

    // ─── LIST (cursor + offset pagination) ───────────────────────
    .get('/', ({ query, currentCompanyId }) =>
        listProducts({
            cursor: query.cursor,
            direction: query.direction,
            limit: query.limit ? Number(query.limit) : undefined,
            search: query.search,
            sortBy: query.sortBy,
            sortOrder: query.sortOrder,
            page: query.page ? Number(query.page) : undefined,
            categoryId: query.categoryId ? query.categoryId.split(',') : undefined,
            brandId: query.brandId ? query.brandId.split(',') : undefined,
            productType: query.productType ? query.productType.split(',') : undefined,
            isActive: query.isActive ? query.isActive.split(',') : undefined,
        }, currentCompanyId),
        {
            query: ProductListQuerySchema,
            permission: 'products.read',
        }
    )

    // ─── FACETS ──────────────────────────────────────────────────
    .get('/facets', ({ query, currentCompanyId }) =>
        getProductFacets(
            ['category_id', 'brand_id', 'product_type', 'is_active'],
            {
                search: query.search,
                categoryId: query.categoryId ? query.categoryId.split(',') : undefined,
                brandId: query.brandId ? query.brandId.split(',') : undefined,
                productType: query.productType ? query.productType.split(',') : undefined,
                isActive: query.isActive ? query.isActive.split(',') : undefined,
            },
            currentCompanyId
        ),
        {
            query: ProductFacetsQuerySchema,
            permission: 'products.read',
        }
    )

    // ─── GENERATE SKU ────────────────────────────────────────────
    .get('/generate-sku', ({ query, currentCompanyId }) =>
        generateSku(
            currentCompanyId,
            query.categoryId ? Number(query.categoryId) : undefined,
            query.brandId ? Number(query.brandId) : undefined,
        ),
        {
            query: GenerateSkuQuerySchema,
            permission: 'products.read',
        }
    )

    // ─── OPTIMIZED PUBLIC PRODUCT IMAGES UPLOAD (R2 PUBLIC BUCKET) ───
    .post('/upload-images', async ({ body, currentCompanyId, set }) => {
        const companySlug = await withTenantContext({ companyId: currentCompanyId }, async (tx) => {
            const [company] = await tx.select({ slug: companies.slug })
                .from(companies).where(eq(companies.id, currentCompanyId)).limit(1);
            return company?.slug ?? 'default';
        });

        const files = Array.isArray(body.files) ? body.files : [body.files];
        if (!files || files.length === 0 || !files[0]) {
            set.status = 400;
            return { message: 'No se enviaron archivos' };
        }

        const totalRawBytes = files.reduce((sum, f) => sum + (f?.size ?? 0), 0);
        const quota = await canUploadStorageBytes(currentCompanyId, totalRawBytes);
        if (!quota.allowed) {
            throw new DomainError(quota.reason || 'Espacio de almacenamiento insuficiente.', 403, { code: 'PLAN_LIMIT_EXCEEDED' });
        }

        const urls: string[] = [];
        let uploadedBytes = 0;
        const UPLOAD_BATCH_SIZE = 3;
        for (let i = 0; i < files.length; i += UPLOAD_BATCH_SIZE) {
            const batch = files.slice(i, i + UPLOAD_BATCH_SIZE);
            const batchUrls = await Promise.all(
                batch.map(async (file) => {
                    const buffer = Buffer.from(await file.arrayBuffer());
                    return publicStorageService.optimizeAndUploadProductImage({
                        slug: companySlug,
                        rawFileBuffer: buffer,
                        onUploadedBytes: (bytes) => { uploadedBytes += bytes; },
                    });
                })
            );
            urls.push(...batchUrls);
        }

        if (uploadedBytes > 0) {
            recordTenantStorageDelta(currentCompanyId, uploadedBytes).catch((err) =>
                console.warn('[SaaS] Failed to record product image storage delta:', err)
            );
        }

        return { urls };
    }, {
        body: ProductUploadImagesBodySchema,
        permission: 'products.create',
    })

    // ─── DELETE PRODUCT IMAGE (R2 cleanup) ───────────────────────
    .post('/delete-image', async ({ body, currentCompanyId }) => {
        if (body.url) {
            const company = await withTenantContext({ companyId: currentCompanyId }, async (tx) => {
                const [row] = await tx.select({ slug: companies.slug })
                    .from(companies).where(eq(companies.id, currentCompanyId)).limit(1);
                return row;
            });
            if (!company?.slug) {
                throw new DomainError('Empresa no encontrada', 404);
            }
            const expectedPrefix = `t/${company.slug}/products/`;
            if (!resolveSafeR2Key(body.url, expectedPrefix)) {
                throw new DomainError('No tienes permiso para eliminar este recurso', 403, { code: 'FORBIDDEN' });
            }
            await publicStorageService.deleteObject(body.url, { expectedPrefix });
        }
        return { success: true };
    }, {
        body: ProductDeleteImageBodySchema,
        permission: 'products.update',
    })

    // ─── LOOKUP BY SKU/BARCODE (POS/Scanner) ──────────────────────
    .get('/lookup/:code', async ({ params, currentCompanyId, set }) => {
        const variant = await getVariantBySkuOrBarcode(params.code, currentCompanyId);
        if (!variant) { set.status = 404; return { message: 'Variante no encontrada' }; }
        return variant;
    }, {
        params: t.Object({ code: t.String() }),
        permission: 'products.read',
    })

    // ─── GET BY ID ───────────────────────────────────────────────
    .get('/:id', ({ params, currentCompanyId }) => getProduct(Number(params.id), currentCompanyId),
        {
            params: IdParamSchema,
            permission: 'products.read',
        }
    )

    // ─── CAN-DELETE CHECK ────────────────────────────────────────
    .get('/:id/can-delete', ({ params, currentCompanyId }) => checkProductReferences(Number(params.id), currentCompanyId),
        {
            params: IdParamSchema,
            permission: 'products.read',
        }
    )

    // ─── CREATE ──────────────────────────────────────────────────
    .post('/', async ({ body, currentUserId, currentCompanyId, set }) => {
        const product = await createProduct(body as ProductBodyType, currentUserId, currentCompanyId);
        set.status = 201;
        return product;
    }, {
        body: ProductBodySchema,
        permission: 'products.create',
    })

    // ─── UPDATE ──────────────────────────────────────────────────
    .put('/:id', ({ params, body, currentUserId, currentCompanyId }) =>
        updateProduct(Number(params.id), body as Partial<ProductBodyType>, currentUserId, currentCompanyId),
        {
            params: IdParamSchema,
            body: t.Partial(ProductBodySchema),
            permission: 'products.update',
        }
    )

    // ─── DEACTIVATE (Soft Delete) ────────────────────────────────
    .patch('/:id/deactivate', ({ params, currentUserId, currentCompanyId }) =>
        deactivateProduct(Number(params.id), currentUserId, currentCompanyId),
        {
            params: IdParamSchema,
            permission: 'products.delete',
        }
    )

    // ─── RESTORE ─────────────────────────────────────────────────
    .patch('/:id/restore', ({ params, currentUserId, currentCompanyId }) =>
        restoreProduct(Number(params.id), currentUserId, currentCompanyId),
        {
            params: IdParamSchema,
            permission: 'products.restore',
        }
    )

    // ─── HARD DELETE ─────────────────────────────────────────────
    .delete('/:id', async ({ params, set, currentCompanyId }) => {
        await hardDeleteProduct(Number(params.id), currentCompanyId);
        set.status = 204;
    }, {
        params: IdParamSchema,
        permission: 'products.destroy',
    })

    // ─── BULK DEACTIVATE ─────────────────────────────────────────
    .delete('/bulk', ({ body, currentUserId, currentCompanyId }) =>
        bulkDeactivateProducts(body.ids, currentUserId, currentCompanyId),
        {
            body: BulkIdsBodySchema,
            permission: 'products.delete',
        }
    )
    .post('/bulk/delete', ({ body, currentUserId, currentCompanyId }) =>
        bulkDeactivateProducts(body.ids, currentUserId, currentCompanyId),
        {
            body: BulkIdsBodySchema,
            permission: 'products.delete',
        }
    )

    // ─── BULK RESTORE ────────────────────────────────────────────
    .patch('/bulk/restore', ({ body, currentUserId, currentCompanyId }) =>
        bulkRestoreProducts(body.ids, currentUserId, currentCompanyId),
        {
            body: BulkIdsBodySchema,
            permission: 'products.restore',
        }
    );
