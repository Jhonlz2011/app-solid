/**
 * Test preload for `bun test` — provides safe fallback env vars so unit tests
 * can import backend modules cleanly even in CI environments without a .env file.
 * Existing env vars (from .env or shell) always take precedence.
 */
process.env.NODE_ENV ??= 'test';
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:5432/zelys_test';
process.env.REF_DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:5432/zelys_ref_test';
process.env.FRONTEND_URL ??= 'http://localhost:5173';
process.env.REDIS_URL ??= 'redis://127.0.0.1:6379';
process.env.R2_ENDPOINT_PUBLIC ??= 'https://test.r2.cloudflarestorage.com';
process.env.R2_ACCESS_KEY_ID_PUBLIC ??= 'test-access-key';
process.env.R2_SECRET_ACCESS_KEY_PUBLIC ??= 'test-secret-key';
process.env.R2_BUCKET_NAME_PUBLIC ??= 'zelys-test-public';
