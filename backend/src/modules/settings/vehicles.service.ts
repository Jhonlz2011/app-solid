import { and, eq, isNull, desc } from '@app/schema';
import { db, withTenantContext } from '../../core/db';
import { carrierVehicles } from '@app/schema/tables';
import { DomainError } from '../../core/errors';
import { withAuditTransaction, type AuditContext } from '../audit/audit.service';
import { broadcastToTenant } from '../../core/sse/events';
import { RealtimeEvents } from '@app/schema/realtime-events';
import type { CarrierVehicleType } from '@app/schema/dto';

export const vehiclesService = {
    async list(companyId: number) {
        return withTenantContext({ companyId }, async (tx) => {
            return await tx
                .select()
                .from(carrierVehicles)
                .where(
                    and(
                        eq(carrierVehicles.company_id, companyId),
                        isNull(carrierVehicles.carrier_id)
                    )
                )
                .orderBy(desc(carrierVehicles.id));
        });
    },

    async get(companyId: number, id: number) {
        return withTenantContext({ companyId }, async (tx) => {
            const [vehicle] = await tx
                .select()
                .from(carrierVehicles)
                .where(
                    and(
                        eq(carrierVehicles.id, id),
                        eq(carrierVehicles.company_id, companyId),
                        isNull(carrierVehicles.carrier_id)
                    )
                );

            if (!vehicle) throw new DomainError('Vehículo no encontrado', 404);
            return vehicle;
        });
    },

    async create(companyId: number, data: CarrierVehicleType, audit?: AuditContext) {
        return withTenantContext({ companyId, userId: audit?.userId ?? undefined, ipAddress: audit?.ipAddress ?? undefined }, async () => {
            return await withAuditTransaction(audit, async (tx) => {
                const [created] = await tx
                    .insert(carrierVehicles)
                    .values({
                        company_id: companyId,
                        carrier_id: null,
                        license_plate: data.licensePlate.toUpperCase().trim(),
                        description: data.description || null,
                        is_active: data.isActive ?? true,
                    })
                    .returning();

                broadcastToTenant(companyId, RealtimeEvents.VEHICLE.CREATED, {
                    id: created.id,
                    vehicle: created,
                    clientId: audit?.clientId,
                });

                return created;
            });
        });
    },

    async update(companyId: number, id: number, data: Partial<CarrierVehicleType>, audit?: AuditContext) {
        return withTenantContext({ companyId, userId: audit?.userId ?? undefined, ipAddress: audit?.ipAddress ?? undefined }, async () => {
            return await withAuditTransaction(audit, async (tx) => {
                const updateSet: Record<string, unknown> = {};
                if (data.licensePlate !== undefined) updateSet.license_plate = data.licensePlate.toUpperCase().trim();
                if (data.description !== undefined) updateSet.description = data.description || null;
                if (data.isActive !== undefined) updateSet.is_active = data.isActive;

                const [updated] = await tx
                    .update(carrierVehicles)
                    .set(updateSet)
                    .where(
                        and(
                            eq(carrierVehicles.id, id),
                            eq(carrierVehicles.company_id, companyId),
                            isNull(carrierVehicles.carrier_id)
                        )
                    )
                    .returning();

                if (!updated) throw new DomainError('Vehículo no encontrado', 404);

                broadcastToTenant(companyId, RealtimeEvents.VEHICLE.UPDATED, {
                    id: updated.id,
                    vehicle: updated,
                    clientId: audit?.clientId,
                });

                return updated;
            });
        });
    },

    async delete(companyId: number, id: number, audit?: AuditContext) {
        return withTenantContext({ companyId, userId: audit?.userId ?? undefined, ipAddress: audit?.ipAddress ?? undefined }, async () => {
            return await withAuditTransaction(audit, async (tx) => {
                const [deleted] = await tx
                    .delete(carrierVehicles)
                    .where(
                        and(
                            eq(carrierVehicles.id, id),
                            eq(carrierVehicles.company_id, companyId),
                            isNull(carrierVehicles.carrier_id)
                        )
                    )
                    .returning();

                if (!deleted) throw new DomainError('Vehículo no encontrado', 404);

                broadcastToTenant(companyId, RealtimeEvents.VEHICLE.DELETED, {
                    id,
                    clientId: audit?.clientId,
                });

                return { success: true };
            });
        });
    },
};
