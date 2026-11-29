import { Elysia } from 'elysia';
import { DomainError } from '../core/errors';
import { translateError } from '@app/schema/errors';

// PG column name -> camelCase form field mapping
const PG_COLUMN_TO_FIELD: Record<string, string> = {
  tax_id: 'taxId',
  business_name: 'businessName',
  email_billing: 'emailBilling',
  trade_name: 'tradeName',
  tax_id_type: 'taxIdType',
  person_type: 'personType',
  email: 'email',
  username: 'username',
  phone: 'phone',
};

/** Extract field name from PG constraint detail string: "Key (tax_id)=(xxx) already exists" */
function extractConstraintField(detail?: string): string | null {
  if (!detail) return null;
  const match = detail.match(/Key \((\w+)\)/);
  if (!match) return null;
  return PG_COLUMN_TO_FIELD[match[1]] || match[1];
}

interface AuthApiError {
  name?: string;
  status?: number;
  code?: string;
  body?: { code?: string; message?: string };
  message?: string;
}

interface PostgresDatabaseError {
  code?: string;
  detail?: string;
  constraint?: string;
  constraint_name?: string;
  column?: string;
  column_name?: string;
}

export const errorHandlerPlugin = new Elysia({ name: 'error-handler' })
  .onError({ as: 'global' }, ({ code, error, set }) => {
    // 1. Domain errors (DomainError & AuthError if it extends DomainError)
    if (error instanceof DomainError) {
      set.status = error.status;
      return {
        code: error.code,
        message: translateError(error.code, error.message),
        ...(error.fieldErrors.length > 0 ? { errors: error.fieldErrors } : {}),
      };
    }

    // 2. Route not found (must run before generic error.status 4xx check since Elysia NotFoundError has status=404)
    if (code === 'NOT_FOUND') {
      set.status = 404;
      return { code: 'NOT_FOUND', message: 'Ruta no encontrada' };
    }

    // 3. Elysia TypeBox validation errors (must run before generic error.status 4xx check since ValidationError has status=422)
    if (code === 'VALIDATION') {
      set.status = 400;
      const fieldErrors: { field: string; message: string }[] = [];

      try {
        const parsed = JSON.parse(error.message);
        if (parsed?.type === 'validation') {
          const details = Array.isArray(parsed.errors) ? parsed.errors : [parsed];
          for (const detail of details) {
            const path = detail.path?.replace(/^\//, '').replace(/\//g, '.') || 'unknown';
            const rawMsg = detail.message || detail.summary || 'Valor inválido';
            const msg = translateError(undefined, rawMsg);
            fieldErrors.push({ field: path, message: msg });
          }
        }
      } catch {
        const rawMsg = error.message || 'Datos inválidos';
        fieldErrors.push({ field: 'form', message: translateError(undefined, rawMsg) });
      }

      return {
        code: 'VALIDATION_ERROR',
        message: 'Los datos enviados no son válidos',
        ...(fieldErrors.length > 0 ? { errors: fieldErrors } : {}),
      };
    }

    // 4. Better-Auth APIError / HTTP status errors
    const anyErr = error as unknown as AuthApiError;
    if (anyErr?.name === 'APIError' || (typeof anyErr?.status === 'number' && anyErr.status >= 400 && anyErr.status < 500)) {
      set.status = anyErr.status;
      const errCode = anyErr.code || anyErr.body?.code || 'AUTH_ERROR';
      const rawMsg = anyErr.body?.message || anyErr.message || 'Error de autenticación';
      return {
        code: errCode,
        message: translateError(errCode, rawMsg),
      };
    }

    // 5. PostgreSQL / Drizzle DB errors (Bubble up — supports both direct and cause-wrapped errors)
    const rawErr = error as { cause?: unknown };
    const pgError = ((rawErr?.cause && typeof rawErr.cause === 'object' && 'code' in rawErr.cause)
      ? rawErr.cause
      : error) as unknown as PostgresDatabaseError;
    if (pgError?.code === '23505') {
      set.status = 409;
      const field = extractConstraintField(pgError.detail);
      return {
        code: 'DUPLICATE_ENTRY',
        message: 'Ya existe un registro con estos datos',
        errors: field ? [{ field, message: 'Este valor ya está registrado' }] : [],
      };
    }
    if (pgError?.code === '23503') {
      set.status = 409;
      return {
        code: 'CONFLICT',
        message: 'No se puede completar la operación: existen registros relacionados',
      };
    }
    if (pgError?.code === '23502') {
      set.status = 400;
      const column = pgError.column_name || pgError.column || 'unknown';
      return {
        code: 'VALIDATION_ERROR',
        message: `El campo '${column}' es obligatorio`,
        errors: [{ field: column, message: 'Este campo es obligatorio' }],
      };
    }

    console.error('[ErrorHandler] Unhandled error:', error);
    set.status = 500;
    return {
      code: 'INTERNAL_ERROR',
      message: 'Ocurrió un error inesperado en el servidor. Por favor, intenta de nuevo.',
    };
  });
