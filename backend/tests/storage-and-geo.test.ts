import { describe, expect, it } from 'bun:test';
import sharp from 'sharp';
import { extractGeoFromHeaders } from '../src/plugins/ip';
import { publicStorageService, resolveSafeR2Key } from '../src/core/storage';
import { DomainError } from '../src/core/errors';

const UUID_V7_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('Cloudflare GeoIP headers, Bun.randomUUIDv7, and Sharp 0.35.5 validation', () => {
  it('parses Cloudflare location headers (cf-ipcity, cf-region, cf-ipcountry) safely', () => {
    expect(
      extractGeoFromHeaders(new Headers({ 'cf-ipcity': 'Bogot%C3%A1', 'cf-ipcountry': 'co' })),
    ).toBe('Bogotá, CO');

    expect(
      extractGeoFromHeaders(new Headers({ 'cf-ipcity': 'Quito', 'cf-ipcountry': 'EC' })),
    ).toBe('Quito, EC');

    expect(
      extractGeoFromHeaders(new Headers({ 'cf-region': 'Pichincha', 'cf-ipcountry': 'EC' })),
    ).toBe('Pichincha, EC');

    expect(extractGeoFromHeaders(new Headers({ 'cf-ipcountry': 'US' }))).toBe('US');

    // Unknown / Tor country codes ignored
    expect(extractGeoFromHeaders(new Headers({ 'cf-ipcountry': 'XX', 'cf-ipcity': 'Nowhere' }))).toBeNull();
    expect(extractGeoFromHeaders(new Headers({ 'cf-ipcountry': 'T1' }))).toBeNull();
    expect(extractGeoFromHeaders(new Headers())).toBeNull();

    // Malformed percent encoding does not throw
    expect(
      extractGeoFromHeaders(new Headers({ 'cf-ipcity': '%E0%A4%A', 'cf-ipcountry': 'EC' })),
    ).toBe('%E0%A4%A, EC');
  });

  it('generates RFC 9562 UUIDv7 natively via Bun.randomUUIDv7() without uuid package', () => {
    const generated = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const id = Bun.randomUUIDv7();
      expect(id).toMatch(UUID_V7_REGEX);
      generated.add(id);
    }
    expect(generated.size).toBe(500);
  });

  it('processes valid PNG -> WebP with sharp@0.35.5 (resize withoutEnlargement + rotate + integer crop)', async () => {
    const pngBuffer = await sharp({
      create: {
        width: 120,
        height: 80,
        channels: 4,
        background: { r: 37, g: 99, b: 235, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    const webpBuffer = await sharp(pngBuffer, { limitInputPixels: 40_000_000 })
      .rotate()
      .resize({ width: 400, withoutEnlargement: true })
      .webp({ quality: 95 })
      .toBuffer();

    const meta = await sharp(webpBuffer).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBe(120);
    expect(meta.height).toBe(80);

    // Rotate 90deg + integer extract
    const rotatedCropped = await sharp(pngBuffer, { limitInputPixels: 40_000_000 })
      .rotate(90)
      .extract({ left: 10, top: 10, width: 50, height: 60 })
      .webp({ quality: 90 })
      .toBuffer();

    const rotMeta = await sharp(rotatedCropped).metadata();
    expect(rotMeta.format).toBe('webp');
    expect(rotMeta.width).toBe(50);
    expect(rotMeta.height).toBe(60);
  });

  it('rejects oversized and corrupted image buffers with DomainError(400) before R2 upload', async () => {
    // 1. Oversized logo (> 5MB)
    const hugeBuffer = Buffer.alloc(5 * 1024 * 1024 + 10);
    let oversizedErr: unknown;
    try {
      await publicStorageService.optimizeAndUploadLogo({ slug: 'test', rawFileBuffer: hugeBuffer });
    } catch (err) {
      oversizedErr = err;
    }
    expect(oversizedErr).toBeInstanceOf(DomainError);
    expect((oversizedErr as DomainError).status).toBe(400);
    expect((oversizedErr as DomainError).code).toBe('VALIDATION_ERROR');

    // 2. Corrupt non-image bytes
    let corruptErr: unknown;
    try {
      await publicStorageService.optimizeAndUploadLogo({
        slug: 'test',
        rawFileBuffer: Buffer.from('this-is-not-a-valid-image'),
      });
    } catch (err) {
      corruptErr = err;
    }
    expect(corruptErr).toBeInstanceOf(DomainError);
    expect((corruptErr as DomainError).status).toBe(400);
    expect((corruptErr as DomainError).code).toBe('VALIDATION_ERROR');
  });

  it('offloads or strips OAuth data:image base64 avatars while preserving HTTPS URLs and rejecting oversized avatars', async () => {
    // 1. Lightweight external HTTPS avatar URLs (e.g. Google / R2 CDN) pass through untouched
    const googleUrl = 'https://lh3.googleusercontent.com/a/example-photo=s96-c';
    expect(
      await publicStorageService.offloadOAuthAvatarIfNeeded({ userId: 'user-1', image: googleUrl }),
    ).toBe(googleUrl);

    // 2. Unsafe schemes (javascript:, invalid data:) are stripped to null
    expect(
      await publicStorageService.offloadOAuthAvatarIfNeeded({ userId: 'user-1', image: 'javascript:alert(1)' }),
    ).toBeNull();
    expect(
      await publicStorageService.offloadOAuthAvatarIfNeeded({ userId: 'user-1', image: 'data:text/html;base64,PHNjcmlwdD4=' }),
    ).toBeNull();

    // 3. Valid inline Microsoft Graph base64 avatar never leaks raw data: URI into DB when R2 is unconfigured
    const pngBuffer = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 37, g: 99, b: 235, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const dataUri = `data:image/png;base64,${pngBuffer.toString('base64')}`;
    const result = await publicStorageService.offloadOAuthAvatarIfNeeded({ userId: 'user-1', image: dataUri });
    expect(result === null || (typeof result === 'string' && result.startsWith('https://'))).toBe(true);

    // 4. Direct avatar upload enforces 5MB max size before Sharp/R2
    const hugeAvatar = Buffer.alloc(5 * 1024 * 1024 + 10);
    let avatarErr: unknown;
    try {
      await publicStorageService.optimizeAndUploadUserAvatar({ userId: 'user-1', rawFileBuffer: hugeAvatar });
    } catch (err) {
      avatarErr = err;
    }
    expect(avatarErr).toBeInstanceOf(DomainError);
    expect((avatarErr as DomainError).status).toBe(400);
  });

  it('enforces CDN origin, tenant prefix, and traversal protection in resolveSafeR2Key', () => {
    const cdn = (process.env.NEXT_PUBLIC_CDN_URL || 'https://cdn.zelys.app').replace(/\/$/, '');

    // Valid tenant product key
    expect(resolveSafeR2Key(`${cdn}/t/acme/products/123-abc.webp`, 't/acme/products/')).toBe('t/acme/products/123-abc.webp');
    expect(resolveSafeR2Key(`${cdn}/t/acme/logo-123.webp?v=2`, 't/acme/')).toBe('t/acme/logo-123.webp');

    // Cross-tenant deletion attempts rejected
    expect(resolveSafeR2Key(`${cdn}/t/victim/products/123-abc.webp`, 't/acme/products/')).toBeNull();
    expect(resolveSafeR2Key(`${cdn}/t/acme-evil/products/123-abc.webp`, 't/acme/')).toBeNull();
    expect(resolveSafeR2Key(`${cdn}/t/acme/logo-123.webp`, 't/acme/products/')).toBeNull();

    // Path traversal / encoding / origin spoofing rejected
    expect(resolveSafeR2Key(`${cdn}/t/acme/products/../secret.webp`, 't/acme/products/')).toBeNull();
    expect(resolveSafeR2Key(`${cdn}/t/acme/products/%2e%2e/victim/a.webp`, 't/acme/products/')).toBeNull();
    expect(resolveSafeR2Key(`${cdn}/t/acme/products/a%00b.webp`, 't/acme/products/')).toBeNull();
    expect(resolveSafeR2Key(`${cdn}/t/acme/products/a\\b.webp`, 't/acme/products/')).toBeNull();
    expect(resolveSafeR2Key(`https://evil.example/t/acme/products/123.webp`, 't/acme/products/')).toBeNull();
    expect(resolveSafeR2Key(`not-a-url`, 't/acme/products/')).toBeNull();
  });
});
