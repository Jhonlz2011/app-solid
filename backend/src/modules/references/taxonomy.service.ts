import { eq, ilike, inArray, lte, or, sql } from '@app/schema';
import { referenceDb } from '../../core/db';
import { taxonomyCategories, taxonomyAttributes, taxonomyAttributeValues, taxonomyCategoryAttributes } from '@app/schema/tables';

const MAX_VALUES_PER_ATTRIBUTE = 50;

export const taxonomyService = {
    /**
     * Búsqueda instantánea de categorías en el diccionario global de referenceDb
     */
    async searchCategories(query: string, limit = 15) {
        const clean = query.trim();
        if (!clean) return [];

        const pattern = `%${clean}%`;
        return await referenceDb
            .select({
                id: taxonomyCategories.id,
                code: taxonomyCategories.code,
                name: taxonomyCategories.name,
                fullPath: taxonomyCategories.full_path,
                depth: taxonomyCategories.depth,
            })
            .from(taxonomyCategories)
            .where(or(
                ilike(taxonomyCategories.full_path, pattern),
                ilike(taxonomyCategories.name, pattern)
            ))
            .limit(limit);
    },

    /**
     * Obtiene los metacampos sugeridos y sus valores canónicos para una categoría
     * en 2 queries (sin N+1) usando ROW_NUMBER() OVER (PARTITION BY attribute_id).
     */
    async getCategoryAttributes(categoryId: number) {
        const attrs = await referenceDb
            .select({
                id: taxonomyAttributes.id,
                name: taxonomyAttributes.name,
                handle: taxonomyAttributes.handle,
                dataType: taxonomyAttributes.data_type,
            })
            .from(taxonomyCategoryAttributes)
            .innerJoin(taxonomyAttributes, eq(taxonomyCategoryAttributes.attribute_id, taxonomyAttributes.id))
            .where(eq(taxonomyCategoryAttributes.category_id, categoryId));

        if (attrs.length === 0) return [];

        const attrIds = attrs.map((attr) => attr.id);
        const rankedValues = referenceDb
            .select({
                id: taxonomyAttributeValues.id,
                attributeId: taxonomyAttributeValues.attribute_id,
                name: taxonomyAttributeValues.name,
                handle: taxonomyAttributeValues.handle,
                metadata: taxonomyAttributeValues.metadata,
                rowNum: sql<number>`row_number() over (partition by ${taxonomyAttributeValues.attribute_id} order by ${taxonomyAttributeValues.id})`.as('row_num'),
            })
            .from(taxonomyAttributeValues)
            .where(inArray(taxonomyAttributeValues.attribute_id, attrIds))
            .as('ranked_values');

        const allValues = await referenceDb
            .select({
                id: rankedValues.id,
                attributeId: rankedValues.attributeId,
                name: rankedValues.name,
                handle: rankedValues.handle,
                metadata: rankedValues.metadata,
            })
            .from(rankedValues)
            .where(lte(rankedValues.rowNum, MAX_VALUES_PER_ATTRIBUTE));

        type AttributeValueMetadata = (typeof allValues)[number]['metadata'];
        const valuesByAttr = new Map<number, Array<{ id: number; name: string; handle: string; metadata: AttributeValueMetadata }>>();
        for (const v of allValues) {
            const list = valuesByAttr.get(v.attributeId);
            const item = {
                id: v.id,
                name: v.name,
                handle: v.handle,
                metadata: v.metadata ?? null,
            };
            if (list) list.push(item);
            else valuesByAttr.set(v.attributeId, [item]);
        }

        return attrs.map((attr) => ({
            ...attr,
            values: valuesByAttr.get(attr.id) ?? [],
        }));
    }
};
