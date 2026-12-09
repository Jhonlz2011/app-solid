import { pipe, string, minLength, object, email, picklist, boolean, union, literal, array, number, optional, nullable, forward, check, type InferInput } from 'valibot';
import { TAX_ID_TYPES, TAX_ID_TYPES_FORM, PERSON_TYPES, TAX_REGIME_TYPES, SALARY_TYPES, CONTRACT_TYPES, BANK_ACCOUNT_TYPES } from '../enums';
import { isValidEcuadorianCedulaStructure, isValidEcuadorianRucStructure } from './auth.schema';
import type { EntityBodyType } from '../backend/entities.dto';

// --- REUSABLE ENUM SCHEMAS ---
export const TaxIdTypeSchema = picklist(TAX_ID_TYPES);
export const TaxIdTypeFormSchema = picklist(TAX_ID_TYPES_FORM);
export const PersonTypeSchema = picklist(PERSON_TYPES);
export const TaxRegimeTypeSchema = picklist(TAX_REGIME_TYPES);
export const SalaryTypeSchema = picklist(SALARY_TYPES);
export const ContractTypeSchema = picklist(CONTRACT_TYPES);
export const BankAccountTypeSchema = picklist(BANK_ACCOUNT_TYPES);

// --- SUB-SCHEMAS ---
export const ContactFormSchema = object({
    name: pipe(string(), minLength(1, 'El nombre es requerido')),
    position: string(),
    email: union([pipe(string(), email('Correo inválido')), literal('')]),
    phone: string(),
    isPrimary: boolean(),
});

export const AddressFormSchema = object({
    addressLine: pipe(string(), minLength(1, 'La dirección es requerida')),
    city: string(),
    country: string(),
    countryCode: string(),
    postalCode: string(),
    isMain: boolean(),
});

export const DepartmentFormSchema = object({
    name: pipe(string(), minLength(1, 'El nombre es requerido')),
    code: optional(string()),
});

export const JobTitleFormSchema = object({
    name: pipe(string(), minLength(1, 'El nombre es requerido')),
    departmentId: optional(nullable(number())),
});

export const EmployeeDetailsFormSchema = object({
    departmentId: optional(nullable(number())),
    jobTitleId: optional(nullable(number())),
    reportsTo: optional(nullable(string())),
    hireDate: optional(nullable(string())),
    terminationDate: optional(nullable(string())),
    contractType: optional(ContractTypeSchema),
    salaryType: optional(SalaryTypeSchema),
    salaryBase: optional(nullable(number())),
    costPerHour: optional(nullable(number())),
    accumulateThirteenth: optional(boolean()),
    accumulateFourteenth: optional(boolean()),
    accumulateReserveFunds: optional(boolean()),
    iessCode: optional(nullable(string())),
    dependentsCount: optional(nullable(number())),
    bankName: optional(nullable(string())),
    bankAccountType: optional(nullable(BankAccountTypeSchema)),
    bankAccountNumber: optional(nullable(string())),
    notes: optional(nullable(string())),
});

export const CarrierVehicleFormSchema = object({
    licensePlate: pipe(string(), minLength(1, 'La placa es requerida')),
    description: optional(string()),
    isActive: boolean(),
});

export const CarrierDriverFormSchema = object({
    identificationNumber: pipe(string(), minLength(1, 'La identificación es requerida')),
    fullName: pipe(string(), minLength(1, 'El nombre es requerido')),
    phone: optional(string()),
    isActive: boolean(),
});

// Complete Entity form validation schema
export const EntityFormSchema = pipe(
    object({
        taxId: pipe(string(), minLength(1, 'La identificación es requerida')),
        taxIdType: TaxIdTypeSchema,
        personType: PersonTypeSchema,
        businessName: pipe(string(), minLength(3, 'Razón social requerida')),
        tradeName: string(),
        emailBilling: union([pipe(string(), email('Correo inválido')), literal('')]),
        phone: string(),
        isClient: boolean(),
        isSupplier: boolean(),
        isEmployee: boolean(),
        isCarrier: boolean(),
        taxRegimeType: optional(TaxRegimeTypeSchema),
        obligadoContabilidad: boolean(),
        isRetentionAgent: boolean(),
        isSpecialContributor: boolean(),
        employeeDetails: optional(EmployeeDetailsFormSchema),
        contacts: array(ContactFormSchema),
        addresses: array(AddressFormSchema),
        vehicles: array(CarrierVehicleFormSchema),
        drivers: array(CarrierDriverFormSchema),
    }),
    forward(
        check((input) => {
            if (input.taxIdType === 'CEDULA') return isValidEcuadorianCedulaStructure(input.taxId);
            return true;
        }, 'Cédula ecuatoriana inválida (10 dígitos)'),
        ['taxId']
    ),
    forward(
        check((input) => {
            if (input.taxIdType === 'RUC') return isValidEcuadorianRucStructure(input.taxId);
            return true;
        }, 'RUC ecuatoriano inválido (13 dígitos)'),
        ['taxId']
    ),
    forward(
        check((input) => {
            if (input.taxIdType === 'PASAPORTE') return /^[A-Za-z0-9]+$/.test(input.taxId);
            return true;
        }, 'El Pasaporte debe ser alfanumérico'),
        ['taxId']
    )
);

export type EntityFormData = InferInput<typeof EntityFormSchema>;
export type EmployeeDetailsFormData = InferInput<typeof EmployeeDetailsFormSchema>;
export type ContactFormData = InferInput<typeof ContactFormSchema>;
export type AddressFormData = InferInput<typeof AddressFormSchema>;
export type CarrierVehicleFormData = InferInput<typeof CarrierVehicleFormSchema>;
export type CarrierDriverFormData = InferInput<typeof CarrierDriverFormSchema>;

// Compile-Time Assertion: Ensures Valibot schema matches exactly the E2E contract interface
type AssertValibot<T extends EntityBodyType> = T;
const _checkEntityFormData: AssertValibot<EntityFormData> = {} as unknown as EntityFormData;
void _checkEntityFormData;
