import { Elysia, t } from 'elysia';
import { tenantGuard } from '../../plugins/tenant-guard';
import { listForPicker } from './entities.query.service';
import {
    EntityBodySchema,
    EntityUpdateBodySchema,
    ContactBodySchema,
    AddressBodySchema,
    EntityPickerQuerySchema,
    EntityListQuerySchema,
    EntityFacetsQuerySchema,
    EntityReferencesResponseSchema,
    DepartmentBodySchema,
    JobTitleBodySchema,
    DepartmentResponseSchema,
    JobTitleResponseSchema,
    BulkStringIdsBodySchema,
    IdStringParamSchema,
    EntityDetailResponseSchema,
    EntityLookupResponseSchema,
    EntityListResponseSchema,
} from '@app/schema/backend';
import type { EntityBodyType, EntityAddressType, EntityContactType, DepartmentType, JobTitleType, EntityType, EntityListResponseType } from '@app/schema/dto';
import type { PersonType, TaxIdType } from '@app/schema/enums';
import type { CursorDirection } from '../../core/db/paginator';
import { rbac } from '../../plugins/rbac';
import { createEntityService } from './entities.service';
import { addAddress, addContact, updateContact, deleteContact, createDepartment, createJobTitle } from './entities.command.service';
import { getAddresses, getContacts, listDepartments, listJobTitles, lookupEntityByTaxId } from './entities.query.service';

/**
 * Entities routes — lightweight endpoints for entity picker/autocomplete, departments, job-titles, and taxId lookup.
 * Mounted at /api/entities via server.ts.
 */
export const entityRoutes = new Elysia({ prefix: '/entities', tags: ['Entities'] })
    .use(tenantGuard)
    .use(rbac)
    .get(
        '/',
        ({ query, currentCompanyId }) => {
            return listForPicker(
                currentCompanyId,
                {
                    search: query.search,
                    limit: query.limit ? Number(query.limit) : 200,
                    type: query.type,
                    isClient: query.isClient,
                    isSupplier: query.isSupplier,
                    isEmployee: query.isEmployee,
                    isCarrier: query.isCarrier,
                    isActive: query.isActive,
                }
            );
        },
        {
            query: EntityPickerQuerySchema,
            permission: [
                'clients.read',
                'suppliers.read',
                'employees.read',
                'users.read',
                'tool_loans.read',
                'invoices.read',
                'orders.read',
                'pos_sell.read',
                'visits.read',
                'budgets.read',
            ],
        }
    )
    .get('/lookup/:taxId', async ({ params, currentCompanyId }) => {
        return lookupEntityByTaxId(params.taxId, currentCompanyId);
    }, {
        params: t.Object({ taxId: t.String() }),
        response: EntityLookupResponseSchema,
        permission: ['clients.read', 'clients.create', 'suppliers.read', 'suppliers.create', 'employees.read', 'employees.create'],
    })
    .get('/departments', ({ currentCompanyId }) => {
        return listDepartments(currentCompanyId);
    }, {
        response: t.Array(DepartmentResponseSchema),
        permission: ['employees.read', 'employees.create', 'employees.update'],
    })
    .post('/departments', async ({ body, set, currentCompanyId }) => {
        const dept = await createDepartment(body as DepartmentType, currentCompanyId);
        set.status = 201;
        return dept;
    }, {
        body: DepartmentBodySchema,
        response: DepartmentResponseSchema,
        permission: ['employees.create', 'employees.update'],
    })
    .get('/job-titles', ({ currentCompanyId, query }) => {
        const deptId = query.departmentId ? Number(query.departmentId) : undefined;
        return listJobTitles(currentCompanyId, deptId);
    }, {
        query: t.Object({ departmentId: t.Optional(t.Numeric()) }),
        response: t.Array(JobTitleResponseSchema),
        permission: ['employees.read', 'employees.create', 'employees.update'],
    })
    .post('/job-titles', async ({ body, set, currentCompanyId }) => {
        const job = await createJobTitle(body as JobTitleType, currentCompanyId);
        set.status = 201;
        return job;
    }, {
        body: JobTitleBodySchema,
        response: JobTitleResponseSchema,
        permission: ['employees.create', 'employees.update'],
    });

/**
 * Generic route factory that builds standard CRUD endpoints for any Entity type.
 * Mounted at: /api/clients, /api/suppliers, /api/employees.
 */
type EntityPermissionModule = 'clients' | 'suppliers' | 'employees';

interface EntityRouteConfig<TPrefix extends string> {
    prefix: TPrefix;
    type: EntityType;
    permission: EntityPermissionModule;
    tag: string;
}

const parseArray = (val?: string) => val?.split(',').filter(Boolean);

export function createEntityRoutes<const TPrefix extends string>(config: EntityRouteConfig<TPrefix>) {
    const service = createEntityService(config.type);
    const perm = config.permission;

    return new Elysia({ prefix: config.prefix, tags: [config.tag] })
        .use(tenantGuard)
        .use(rbac)
        // List with cursor pagination
        .get(
            '/',
            async ({ query, currentCompanyId }) => {
                const result = await service.list({
                    cursor: query.cursor,
                    direction: query.direction as CursorDirection | undefined,
                    limit: query.limit !== undefined ? Number(query.limit) : undefined,
                    search: query.search,
                    sortBy: query.sortBy,
                    sortOrder: query.sortOrder as 'asc' | 'desc' | undefined,
                    page: query.page !== undefined ? Number(query.page) : undefined,
                    personType: parseArray(query.personType) as PersonType[] | undefined,
                    taxIdType: parseArray(query.taxIdType) as TaxIdType[] | undefined,
                    isActive: parseArray(query.isActive),
                    businessName: parseArray(query.businessName),
                }, currentCompanyId);
                return result as EntityListResponseType;
            },
            {
                query: EntityListQuerySchema,
                response: EntityListResponseSchema,
                permission: `${perm}.read`,
            }
        )
        // Get faceted filter values + counts (with cross-filtering)
        .get(
            '/facets',
            ({ query, currentCompanyId }) => {
                return service.facets({
                    search: query.search,
                    personType: parseArray(query.personType) as PersonType[] | undefined,
                    taxIdType: parseArray(query.taxIdType) as TaxIdType[] | undefined,
                    isActive: parseArray(query.isActive),
                    businessName: parseArray(query.businessName),
                }, currentCompanyId);
            },
            {
                query: EntityFacetsQuerySchema,
                permission: `${perm}.read`,
            }
        )
        .get(
            '/:id',
            ({ params, currentCompanyId }) => service.get(params.id, currentCompanyId),
            {
                params: IdStringParamSchema,
                response: EntityDetailResponseSchema,
                permission: `${perm}.read`,
            }
        )
        .post(
            '/',
            async ({ body, set, headers, currentUserId, currentCompanyId, clientIp }) => {
                const entity = await service.create(
                    body as EntityBodyType,
                    { userId: currentUserId, ipAddress: clientIp, clientId: headers['x-client-id'] },
                    currentCompanyId
                );
                set.status = 201;
                return entity;
            },
            {
                body: EntityBodySchema,
                response: EntityDetailResponseSchema,
                permission: `${perm}.create`,
            }
        )
        .put(
            '/:id',
            ({ params, body, headers, currentUserId, currentCompanyId, clientIp }) => {
                return service.update(
                    params.id,
                    body as Partial<EntityBodyType>,
                    { userId: currentUserId, ipAddress: clientIp, clientId: headers['x-client-id'] },
                    currentCompanyId
                );
            },
            {
                params: IdStringParamSchema,
                body: EntityUpdateBodySchema,
                response: EntityDetailResponseSchema,
                permission: `${perm}.update`,
            }
        )
        // Bulk deactivate (soft delete)
        .delete(
            '/bulk',
            async ({ body, headers, currentUserId, currentCompanyId, clientIp }) => {
                return service.bulkDelete(
                    body.ids,
                    { userId: currentUserId, ipAddress: clientIp, clientId: headers['x-client-id'] },
                    currentCompanyId
                );
            },
            {
                body: BulkStringIdsBodySchema,
                permission: `${perm}.delete`,
            }
        )
        // Bulk restore
        .patch(
            '/bulk/restore',
            async ({ body, headers, currentUserId, currentCompanyId, clientIp }) => {
                return service.bulkRestore(
                    body.ids,
                    { userId: currentUserId, ipAddress: clientIp, clientId: headers['x-client-id'] },
                    currentCompanyId
                );
            },
            {
                body: BulkStringIdsBodySchema,
                permission: `${perm}.restore`,
            }
        )
        // Pre-flight: check references
        .get(
            '/:id/can-delete',
            ({ params, currentCompanyId }) => service.checkReferences(params.id, currentCompanyId),
            {
                params: IdStringParamSchema,
                response: EntityReferencesResponseSchema,
                permission: `${perm}.read`,
            }
        )
        // Soft delete
        .patch(
            '/:id/deactivate',
            async ({ params, set, headers, currentUserId, currentCompanyId, clientIp }) => {
                await service.softDelete(
                    params.id,
                    undefined,
                    { userId: currentUserId, ipAddress: clientIp, clientId: headers['x-client-id'] },
                    currentCompanyId
                );
                set.status = 204;
            },
            {
                params: IdStringParamSchema,
                permission: `${perm}.delete`,
            }
        )
        // Restore
        .patch(
            '/:id/restore',
            async ({ params, headers, currentUserId, currentCompanyId, clientIp }) => {
                return service.restore(
                    params.id,
                    { userId: currentUserId, ipAddress: clientIp, clientId: headers['x-client-id'] },
                    currentCompanyId
                );
            },
            {
                params: IdStringParamSchema,
                permission: `${perm}.restore`,
            }
        )
        // Hard delete
        .delete(
            '/:id',
            async ({ params, set, headers, currentUserId, currentCompanyId, clientIp }) => {
                await service.hardDelete(
                    params.id,
                    { userId: currentUserId, ipAddress: clientIp, clientId: headers['x-client-id'] },
                    currentCompanyId
                );
                set.status = 204;
            },
            {
                params: IdStringParamSchema,
                permission: `${perm}.destroy`,
            }
        )
        // Addresses
        .get(
            '/:id/addresses',
            ({ params, currentCompanyId }) => getAddresses(params.id, currentCompanyId),
            {
                params: IdStringParamSchema,
                permission: `${perm}.read`,
            }
        )
        .post(
            '/:id/addresses',
            async ({ params, body, currentCompanyId, set }) => {
                const address = await addAddress(params.id, body as EntityAddressType, currentCompanyId);
                set.status = 201;
                return address;
            },
            {
                params: IdStringParamSchema,
                body: AddressBodySchema,
                permission: `${perm}.update`,
            }
        )
        // Contacts
        .get(
            '/:id/contacts',
            ({ params, currentCompanyId }) => getContacts(params.id, currentCompanyId),
            {
                params: IdStringParamSchema,
                permission: `${perm}.read`,
            }
        )
        .post(
            '/:id/contacts',
            async ({ params, body, currentCompanyId, set }) => {
                const contact = await addContact(params.id, body as EntityContactType, currentCompanyId);
                set.status = 201;
                return contact;
            },
            {
                params: IdStringParamSchema,
                body: ContactBodySchema,
                permission: `${perm}.update`,
            }
        )
        .put(
            '/contacts/:contactId',
            ({ params, body, currentCompanyId }) => updateContact(Number(params.contactId), body as Partial<EntityContactType>, currentCompanyId),
            {
                params: t.Object({ contactId: t.Numeric() }),
                body: t.Partial(ContactBodySchema),
                permission: `${perm}.update`,
            }
        )
        .delete(
            '/contacts/:contactId',
            async ({ params, currentCompanyId, set }) => {
                await deleteContact(Number(params.contactId), currentCompanyId);
                set.status = 204;
            },
            {
                params: t.Object({ contactId: t.Numeric() }),
                permission: `${perm}.update`,
            }
        );
}

/**
 * Concrete domain entity routes instantiated directly from the factory.
 */
export const clientRoutes = createEntityRoutes({
    prefix: '/clients',
    type: 'client',
    permission: 'clients',
    tag: 'Clients',
});

export const supplierRoutes = createEntityRoutes({
    prefix: '/suppliers',
    type: 'supplier',
    permission: 'suppliers',
    tag: 'Suppliers',
});

export const employeeRoutes = createEntityRoutes({
    prefix: '/employees',
    type: 'employee',
    permission: 'employees',
    tag: 'Employees',
});
