import { Type, type Static } from '@sinclair/typebox';

// ============================================================================
// Error Codes — Single source of truth for API error classification
// ============================================================================

export const API_ERROR_CODES = {
    VALIDATION_ERROR: 'VALIDATION_ERROR',
    DUPLICATE_ENTRY: 'DUPLICATE_ENTRY',
    NOT_FOUND: 'NOT_FOUND',
    FORBIDDEN: 'FORBIDDEN',
    UNAUTHORIZED: 'UNAUTHORIZED',
    CONFLICT: 'CONFLICT',
    TOO_MANY_REQUESTS: 'TOO_MANY_REQUESTS',
    INTERNAL_ERROR: 'INTERNAL_ERROR',
    PLAN_LIMIT_EXCEEDED: 'PLAN_LIMIT_EXCEEDED',
    FEATURE_NOT_IN_PLAN: 'FEATURE_NOT_IN_PLAN',
    SUBSCRIPTION_BLOCKED: 'SUBSCRIPTION_BLOCKED',
    PAYMENT_REQUIRED: 'PAYMENT_REQUIRED',
    PASSWORD_CHANGE_REQUIRED: 'PASSWORD_CHANGE_REQUIRED',
    MEMBERSHIP_SUSPENDED: 'MEMBERSHIP_SUSPENDED',
    EMAIL_ALREADY_EXISTS: 'EMAIL_ALREADY_EXISTS',
    EMAIL_NOT_VERIFIED: 'EMAIL_NOT_VERIFIED',
    MFA_STEP_UP_REQUIRED: 'MFA_STEP_UP_REQUIRED',
} as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[keyof typeof API_ERROR_CODES];

// ============================================================================
// Spanish Error Dictionary — Enterprise-grade translation for Auth, DB & Network
// ============================================================================

export const ERROR_MESSAGES_ES: Record<string, string> = {
    // Better Auth & Authentication (Email, Username, Password)
    INVALID_USERNAME_OR_PASSWORD: 'Usuario o contraseña incorrectos',
    INVALID_EMAIL_OR_PASSWORD: 'Correo electrónico o contraseña incorrectos',
    INVALID_CREDENTIALS: 'Credenciales incorrectas',
    INVALID_IDENTIFIER_OR_PASSWORD: 'Credenciales incorrectas',
    USER_NOT_FOUND: 'No se encontró ninguna cuenta con estos datos',
    USERNAME_NOT_FOUND: 'No se encontró ningún usuario con este nombre',
    EMAIL_NOT_FOUND: 'No se encontró ninguna cuenta con este correo',
    EMAIL_NOT_VERIFIED: 'Debes verificar tu correo electrónico antes de iniciar sesión.',
    EMAIL_ALREADY_EXISTS: 'Este correo electrónico ya está registrado',
    USER_ALREADY_EXISTS: 'Este correo electrónico ya está registrado',
    USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: 'Este correo electrónico ya está registrado. Inicia sesión o utiliza otro correo.',
    CHANGE_EMAIL_IS_DISABLED: 'El cambio de correo electrónico no está habilitado.',
    USERNAME_IS_ALREADY_TAKEN: 'Este nombre de usuario ya está en uso',
    USERNAME_ALREADY_EXISTS: 'Este nombre de usuario ya está en uso',
    USERNAME_TAKEN: 'Este nombre de usuario ya está en uso',
    INVALID_USERNAME: 'Nombre de usuario inválido',
    INVALID_EMAIL: 'Correo electrónico inválido',
    USERNAME_TOO_SHORT: 'El nombre de usuario debe tener al menos 3 caracteres',
    USERNAME_TOO_LONG: 'El nombre de usuario es demasiado largo',
    INVALID_USERNAME_CHARACTERS: 'El nombre de usuario contiene caracteres no permitidos',
    INVALID_PASSWORD: 'La contraseña ingresada es incorrecta',
    PASSWORD_TOO_SHORT: 'La contraseña debe tener al menos 8 caracteres',
    PASSWORD_TOO_LONG: 'La contraseña excede la longitud máxima permitida',
    INVALID_TOKEN: 'El enlace de verificación es inválido o ya fue utilizado',
    TOKEN_EXPIRED: 'El enlace de verificación ha expirado. Por favor, solicita uno nuevo.',
    FAILED_TO_CREATE_USER: 'No se pudo crear la cuenta de usuario',
    FAILED_TO_CREATE_SESSION: 'No se pudo iniciar la sesión',
    ORGANIZATION_NOT_FOUND: 'La empresa solicitada no existe o no tienes acceso',
    ORGANIZATION_INACTIVE: 'La empresa solicitada no existe o se encuentra inactiva.',
    ORGANIZATION_ALREADY_EXISTS: 'Ya existe una empresa registrada con estos datos',
    ENDPOINT_DISABLED: 'Esta operación no está disponible desde este punto de acceso.',
    TURNSTILE_VERIFICATION_FAILED: 'No se pudo completar la verificación de seguridad. Inténtalo nuevamente.',
    MFA_STEP_UP_REQUIRED: 'Confirma tu identidad con tu código de verificación (2FA) para continuar.',
    TWO_FACTOR_NOT_ENABLED: 'La verificación en dos pasos no está habilitada en esta cuenta.',
    INVALID_BACKUP_CODE: 'El código de respaldo ingresado no es válido.',
    TOO_MANY_ATTEMPTS: 'Demasiados intentos fallidos. Espera unos minutos antes de volver a intentarlo.',
    USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION: 'Acceso denegado a este inquilino.',
    USER_ALREADY_MEMBER: 'El usuario ya es miembro de esta empresa',
    SIGNUP_DISABLED: 'No encontramos una cuenta registrada con este proveedor. Si eres nuevo, regístrate primero.',
    ACCOUNT_NOT_LINKED: 'Ya existe una cuenta con este correo usando otro método de acceso. Inicia sesión con tu contraseña y vincula tu proveedor desde Perfil.',
    TWO_FACTOR_LINKING_REQUIRED: 'Tu cuenta tiene 2FA activo. Inicia sesión con tu contraseña y vincula este proveedor desde Perfil.',
    ACCESS_DENIED: 'Inicio de sesión cancelado.',
    UNABLE_TO_CREATE_USER: 'No se pudo crear la cuenta con este proveedor. Intenta nuevamente.',
    STATE_MISMATCH: 'La sesión de autenticación expiró o es inválida. Intenta nuevamente.',
    INVALID_CODE: 'La sesión de autenticación expiró o es inválida. Intenta nuevamente.',
    PLEASE_RESTART_THE_PROCESS: 'La sesión de autenticación expiró o es inválida. Intenta nuevamente.',
    EMAIL_DOESNT_MATCH: 'El correo del proveedor no coincide con el de tu cuenta.',
    OAUTH_PROVIDER_NOT_FOUND: 'Este proveedor de inicio de sesión no está habilitado.',
    BANNED: 'Tu cuenta se encuentra suspendida. Contacta al administrador.',
    TENANT_ACCESS_DENIED: 'Acceso denegado a este inquilino.',
    MEMBERSHIP_SUSPENDED: 'La membresía de este usuario está suspendida en la empresa.',
    SUBSCRIPTION_BLOCKED: 'La suscripción de la empresa requiere regularización para continuar.',
    PAYMENT_REQUIRED: 'Se requiere completar el pago para activar este plan.',
    PASSWORD_CHANGE_REQUIRED: 'Debes actualizar tu contraseña temporal antes de continuar.',
    YOU_ARE_NOT_ALLOWED_TO_INVITE_USER: 'No tienes permisos para invitar a otros usuarios',
    INVITATION_EXPIRED: 'La invitación ha expirado',
    INVALID_INVITATION: 'La invitación es inválida',
    TWO_FACTOR_REQUIRED: 'Se requiere código de autenticación de dos factores',
    INVALID_TWO_FACTOR_CODE: 'El código de autenticación es incorrecto',
    INVALID_OTP: 'El código de verificación es incorrecto',
    TOO_MANY_REQUESTS: 'Demasiadas peticiones. Por favor, espera un momento antes de volver a intentar.',
    SESSION_EXPIRED: 'Tu sesión ha expirado. Por favor, inicia sesión nuevamente.',
    UNAUTHORIZED: 'Debes iniciar sesión para realizar esta acción',
    FORBIDDEN: 'No tienes permisos suficientes para realizar esta acción',
    VALIDATION_ERROR: 'Los datos proporcionados no son válidos',
    DUPLICATE_ENTRY: 'Ya existe un registro con estos datos',
    NOT_FOUND: 'El recurso solicitado no fue encontrado',
    CONFLICT: 'No se puede completar la operación debido a un conflicto con otros registros',
    INTERNAL_ERROR: 'Ocurrió un error inesperado en el servidor',
};

function normalizeErrorKey(value: string): string {
    return value
        .trim()
        .replace(/['’]/g, '')
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_|_$/g, '');
}

/**
 * Normaliza y traduce códigos o mensajes de error en inglés hacia español fluido.
 */
export function translateError(code?: string | null, rawMessage?: string | null): string {
    // 1. Coincidencia directa o normalizada por código (soporta snake_case minúsculas de Better Auth OAuth)
    if (code) {
        const direct = ERROR_MESSAGES_ES[code] ?? ERROR_MESSAGES_ES[normalizeErrorKey(code)];
        if (direct) return direct;
    }

    if (!rawMessage) {
        return ERROR_MESSAGES_ES.INTERNAL_ERROR;
    }

    const msg = rawMessage.trim();
    const byMessageKey = ERROR_MESSAGES_ES[msg] ?? ERROR_MESSAGES_ES[normalizeErrorKey(msg)];
    if (byMessageKey) {
        return byMessageKey;
    }

    const lower = msg.toLowerCase();

    // 2. Coincidencias comunes de Better Auth y servicios
    if (lower.includes('invalid username or password')) {
        return ERROR_MESSAGES_ES.INVALID_USERNAME_OR_PASSWORD;
    }
    if (lower.includes('invalid email or password') || lower.includes('invalid credentials') || lower.includes('invalid identifier or password')) {
        return ERROR_MESSAGES_ES.INVALID_EMAIL_OR_PASSWORD;
    }
    if (lower.includes('username is already taken') || lower.includes('username already exists') || lower.includes('username taken')) {
        return ERROR_MESSAGES_ES.USERNAME_IS_ALREADY_TAKEN;
    }
    if (lower.includes('username not found')) {
        return ERROR_MESSAGES_ES.USERNAME_NOT_FOUND;
    }
    if (lower.includes('username is too short') || lower.includes('username too short')) {
        return ERROR_MESSAGES_ES.USERNAME_TOO_SHORT;
    }
    if (lower.includes('invalid username characters') || lower.includes('invalid username')) {
        return ERROR_MESSAGES_ES.INVALID_USERNAME;
    }
    if (lower.includes('user not found')) {
        return ERROR_MESSAGES_ES.USER_NOT_FOUND;
    }
    if (lower.includes('email already exists') || lower.includes('user already exists')) {
        return ERROR_MESSAGES_ES.EMAIL_ALREADY_EXISTS;
    }
    if (lower.includes('invalid password')) {
        return ERROR_MESSAGES_ES.INVALID_PASSWORD;
    }
    if (lower.includes('password is too short') || lower.includes('password too short')) {
        return ERROR_MESSAGES_ES.PASSWORD_TOO_SHORT;
    }
    if (lower.includes('email is not verified') || lower.includes('email not verified') || lower.includes('please verify your email')) {
        return ERROR_MESSAGES_ES.EMAIL_NOT_VERIFIED;
    }
    if (lower.includes('invalid backup code')) {
        return ERROR_MESSAGES_ES.INVALID_BACKUP_CODE;
    }
    if (lower.includes('invalid two factor') || lower.includes('invalid totp')) {
        return ERROR_MESSAGES_ES.INVALID_TWO_FACTOR_CODE;
    }
    if (lower.includes('invalid token')) {
        return ERROR_MESSAGES_ES.INVALID_TOKEN;
    }
    if (lower.includes('token expired') || lower.includes('expired token')) {
        return ERROR_MESSAGES_ES.TOKEN_EXPIRED;
    }
    if (lower.includes('too many requests') || lower.includes('rate limit')) {
        return ERROR_MESSAGES_ES.TOO_MANY_REQUESTS;
    }
    if (lower.includes('failed to fetch') || lower.includes('networkerror') || lower.includes('econnrefused')) {
        return 'Error de conexión. Verifica tu conexión a internet o el estado del servidor.';
    }
    if (lower.includes('abort') || lower.includes('user aborted')) {
        return 'La operación fue cancelada';
    }

    // 3. Coincidencias de validación TypeBox
    if (lower.includes('expected required property') || lower.includes('required')) {
        return 'Este campo es obligatorio';
    }
    if (lower.includes('expected string') || lower.includes('expected type string')) {
        return 'Debe ingresar un texto válido';
    }
    if (lower.includes('expected number') || lower.includes('expected integer') || lower.includes('expected type number')) {
        return 'Debe ingresar un número válido';
    }
    if (lower.includes('expected boolean')) {
        return 'Debe ser verdadero o falso';
    }
    if (lower.includes('expected format: email') || lower.includes('format: email')) {
        return 'El formato del correo electrónico no es válido';
    }

    // Si ya es un mensaje en español o no coincide con patrones en inglés, conservarlo
    return msg;
}


// ============================================================================
// TypeBox schemas (for Elysia response validation)
// ============================================================================

export const ApiFieldErrorSchema = Type.Object({
    field: Type.String(),
    message: Type.String(),
});

export const ApiErrorResponseSchema = Type.Object({
    code: Type.String(),
    message: Type.String(),
    errors: Type.Optional(Type.Array(ApiFieldErrorSchema)),
});

// ============================================================================
// TypeScript types (for frontend consumption — no TypeBox dependency needed)
// ============================================================================

export type ApiFieldError = Static<typeof ApiFieldErrorSchema>;
export type ApiErrorResponse = Static<typeof ApiErrorResponseSchema>;

/** Type guard to check if an unknown value is an ApiErrorResponse */
export function isApiError(value: unknown): value is ApiErrorResponse {
    return (
        typeof value === 'object' &&
        value !== null &&
        'code' in value &&
        'message' in value &&
        typeof (value as any).code === 'string' &&
        typeof (value as any).message === 'string'
    );
}
