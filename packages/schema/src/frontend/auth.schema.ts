import { pipe, string, minLength, maxLength, trim, object, email, picklist, boolean, optional, regex, union, literal, check, forward, partialCheck, type InferInput } from 'valibot';
import { SAAS_PLAN_IDS, TAX_REGIME_TYPES } from '../enums';
import { RESERVED_SUBDOMAINS } from '../utils/resolve-slug';

const VALID_EC_PROVINCES = new Set([
    '01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12',
    '13', '14', '15', '16', '17', '18', '19', '20', '21', '22', '23', '24', '30',
]);

export function isValidEcuadorianCedulaStructure(value: string): boolean {
    if (!/^\d{10}$/.test(value)) return false;
    if (!VALID_EC_PROVINCES.has(value.slice(0, 2))) return false;
    const thirdDigit = Number(value[2]);
    return thirdDigit >= 0 && thirdDigit <= 6;
}

export function isValidEcuadorianRucStructure(value: string): boolean {
    if (!/^\d{13}$/.test(value)) return false;
    if (!VALID_EC_PROVINCES.has(value.slice(0, 2))) return false;
    const thirdDigit = Number(value[2]);
    const validThird = (thirdDigit >= 0 && thirdDigit <= 6) || thirdDigit === 9;
    return validThird && value.slice(10) !== '000';
}

export function suggestTenantSlug(source: string): string {
    const cleaned = source
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\b(cia\.?\s*ltda\.?|s\.?\s*a\.?\s*s\.?|s\.?\s*a\.?|c\.?\s*a\.?|ltda\.?)\b/gi, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 28)
        .replace(/-+$/g, '');

    if (cleaned.length < 3 || RESERVED_SUBDOMAINS.has(cleaned)) return '';
    return cleaned;
}

export function suggestUsername(fullName: string, emailVal?: string): string {
    const baseSource = fullName.trim().length >= 3
        ? fullName
        : (emailVal?.split('@')[0] || '');

    const cleaned = baseSource
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '.')
        .replace(/^\.+|\.+$/g, '')
        .replace(/\.{2,}/g, '.')
        .slice(0, 26)
        .replace(/\.+$/g, '');

    return cleaned.length >= 3 ? cleaned : '';
}

// --- BASE FORMAT SCHEMAS (Used across Auth, Profile, RBAC & Pre-flight Availability Checks) ---
export const UsernameFormatSchema = pipe(
    string('Usuario requerido'),
    trim(),
    minLength(3, 'Mínimo 3 caracteres'),
    maxLength(30, 'Máximo 30 caracteres'),
    regex(/^[a-z0-9._-]+$/, 'Solo minúsculas, números, . _ -')
);

export const EmailFormatSchema = pipe(
    string('Correo requerido'),
    trim(),
    minLength(1, 'Correo requerido'),
    email('Correo electrónico inválido')
);

export const CedulaFormatSchema = pipe(
    string('Cédula requerida'),
    trim(),
    regex(/^\d{10}$/, 'Debe tener 10 dígitos'),
    check(isValidEcuadorianCedulaStructure, 'Cédula ecuatoriana inválida')
);

export const SlugFormatSchema = pipe(
    string('Subdominio requerido'),
    trim(),
    minLength(3, 'Mínimo 3 caracteres'),
    maxLength(30, 'Máximo 30 caracteres'),
    regex(/^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])?$/, 'Solo minúsculas, números y guiones'),
    check((val) => !RESERVED_SUBDOMAINS.has(val.toLowerCase()), 'Subdominio reservado')
);

export const RucFormatSchema = pipe(
    string('RUC requerido'),
    trim(),
    regex(/^\d{13}$/, 'Debe tener 13 dígitos'),
    check(isValidEcuadorianRucStructure, 'RUC ecuatoriano inválido')
);

// --- AUTH LOGIN ---
export const AuthLoginSchema = object({
    email: pipe(string(), minLength(1, 'Usuario o correo requerido')),
    password: pipe(
        string(),
        minLength(8, 'Mínimo 8 caracteres'),
        maxLength(128, 'Máximo 128 caracteres')
    ),
});

export const ForgotPasswordSchema = object({
    email: EmailFormatSchema,
});

export const ResetPasswordSchema = pipe(
    object({
        password: pipe(
            string(),
            minLength(8, 'Mínimo 8 caracteres'),
            maxLength(128, 'Máximo 128 caracteres')
        ),
        confirmPassword: pipe(string(), minLength(1, 'Confirma tu contraseña')),
    }),
    forward(
        partialCheck(
            [['password'], ['confirmPassword']],
            (input) => input.password === input.confirmPassword,
            'Las contraseñas no coinciden'
        ),
        ['confirmPassword']
    )
);

// --- REGISTRATION STEP SCHEMAS ---
export const RegisterStep1Schema = object({
    fullName: pipe(string(), trim(), minLength(3, 'Mínimo 3 caracteres')),
    username: UsernameFormatSchema,
    cedula: CedulaFormatSchema,
    email: EmailFormatSchema,
    password: pipe(
        string(),
        minLength(8, 'Mínimo 8 caracteres'),
        maxLength(128, 'Máximo 128 caracteres')
    ),
    phone: optional(union([pipe(string(), regex(/^09\d{8}$/, 'Celular inválido (09XXXXXXXX)')), literal('')])),
});

export const RegisterStep2Schema = object({
    slug: SlugFormatSchema,
    ruc: RucFormatSchema,
    businessName: pipe(string(), trim(), minLength(3, 'Mínimo 3 caracteres')),
    tradeName: optional(string()),
    businessType: pipe(string(), minLength(1, 'Seleccione tipo de negocio')),
    mainAddress: optional(string()),
    taxRegimeType: optional(picklist(TAX_REGIME_TYPES, 'Seleccione régimen tributario')),
    obligadoContabilidad: optional(boolean()),
    contribuyenteEspecial: optional(string()),
    planId: optional(picklist(SAAS_PLAN_IDS, 'Selecciona un plan válido')),
});

export type AuthLoginFormData = InferInput<typeof AuthLoginSchema>;
export type ForgotPasswordFormData = InferInput<typeof ForgotPasswordSchema>;
export type ResetPasswordFormData = InferInput<typeof ResetPasswordSchema>;
export type RegisterStep1Data = InferInput<typeof RegisterStep1Schema>;
export type RegisterStep2Data = InferInput<typeof RegisterStep2Schema>;
