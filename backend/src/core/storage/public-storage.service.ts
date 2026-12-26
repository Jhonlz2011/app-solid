import sharp, { type Sharp } from 'sharp';
import { env } from '../../config/env';
import { DomainError } from '../errors';

// Protect Droplet RAM: bound Sharp's libvips cache explicitly
sharp.cache({ memory: 50, files: 0 });

const r2Client = new Bun.S3Client({
  endpoint: env.R2_ENDPOINT_PUBLIC,
  accessKeyId: env.R2_ACCESS_KEY_ID_PUBLIC,
  secretAccessKey: env.R2_SECRET_ACCESS_KEY_PUBLIC,
  bucket: env.R2_BUCKET_NAME_PUBLIC,
  region: 'auto',
});

const MAX_LOGO_SIZE = 5 * 1024 * 1024; // 5MB
const MAX_AVATAR_SIZE = 5 * 1024 * 1024; // 5MB
const MAX_BG_SIZE = 10 * 1024 * 1024; // 10MB
// Prevent decompression bombs (~6300x6300 px max) on RAM-constrained Droplets
const MAX_INPUT_PIXELS = 40_000_000;
const DATA_IMAGE_BASE64_RE = /^data:image\/(?:jpeg|jpg|png|webp|gif|avif);base64,([A-Za-z0-9+/=\s]+)$/i;

/**
 * Validates and extracts a safe R2 object key from a public CDN URL.
 * Enforces exact CDN origin, rejects path traversal/null bytes/backslashes/malformed encodings,
 * and optionally enforces a strict normalized tenant/resource prefix (e.g. `t/{slug}/products/`).
 */
export function resolveSafeR2Key(url: string, expectedPrefix?: string): string | null {
  if (typeof url !== 'string') return null;
  const trimmedUrl = url.trim();
  if (!trimmedUrl) return null;

  // Reject raw backslashes, null bytes, encoded traversal/backslashes, or raw dot-dot segments
  // BEFORE new URL() silently normalizes `\` -> `/` or collapses `..`.
  const rawBeforeQuery = trimmedUrl.split(/[?#]/, 1)[0];
  if (
    trimmedUrl.includes('\\') ||
    trimmedUrl.includes('\0') ||
    /%5c|%00/i.test(rawBeforeQuery) ||
    rawBeforeQuery.includes('/../') ||
    rawBeforeQuery.endsWith('/..') ||
    /\/%2e%2e(\/|$)/i.test(rawBeforeQuery)
  ) {
    return null;
  }

  const rawCdnUrl = (env.NEXT_PUBLIC_CDN_URL || 'https://cdn.zelys.app').trim();
  let cdnBase: URL;
  let targetUrl: URL;
  try {
    cdnBase = new URL(rawCdnUrl);
    targetUrl = new URL(trimmedUrl);
  } catch {
    return null;
  }

  if (targetUrl.origin !== cdnBase.origin) return null;

  const basePath = cdnBase.pathname.endsWith('/') ? cdnBase.pathname : `${cdnBase.pathname}/`;
  if (!targetUrl.pathname.startsWith(basePath)) return null;

  const rawKey = targetUrl.pathname.slice(basePath.length);
  if (!rawKey) return null;

  let decodedKey: string;
  try {
    decodedKey = decodeURIComponent(rawKey);
  } catch {
    return null;
  }

  if (
    !decodedKey ||
    decodedKey.startsWith('/') ||
    decodedKey.includes('\0') ||
    decodedKey.includes('\\') ||
    decodedKey.includes('//')
  ) {
    return null;
  }

  const segments = decodedKey.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    return null;
  }

  if (expectedPrefix !== undefined) {
    const normalizedPrefix = expectedPrefix.trim();
    if (
      !normalizedPrefix ||
      normalizedPrefix.startsWith('/') ||
      normalizedPrefix.includes('\0') ||
      normalizedPrefix.includes('\\') ||
      normalizedPrefix.includes('..') ||
      !decodedKey.startsWith(normalizedPrefix)
    ) {
      return null;
    }
  }

  return decodedKey;
}

function isPublicR2Configured(): boolean {
  return Boolean(
    env.R2_ENDPOINT_PUBLIC &&
    env.R2_ACCESS_KEY_ID_PUBLIC &&
    env.R2_SECRET_ACCESS_KEY_PUBLIC &&
    env.R2_BUCKET_NAME_PUBLIC,
  );
}

function openSharp(rawFileBuffer: Buffer): Sharp {
  return sharp(rawFileBuffer, { limitInputPixels: MAX_INPUT_PIXELS });
}

function wrapSharpError(err: unknown): never {
  if (err instanceof DomainError) throw err;
  console.warn('[Sharp] Image processing failed:', err);
  throw new DomainError('Formato de imagen inválido, corrupto o excede las dimensiones permitidas', 400, {
    code: 'VALIDATION_ERROR',
  });
}

async function uploadPublicWebp(key: string, buffer: Buffer): Promise<string> {
  // Cache-Control: public, max-age=31536000, immutable is enforced at the edge
  // via Cloudflare Cache Rule + Response Header Transform Rule (200 OK) on cdn.zelys.app.
  await r2Client.write(key, buffer, { type: 'image/webp' });
  const cdnUrl = env.NEXT_PUBLIC_CDN_URL || 'https://cdn.zelys.app';
  return `${cdnUrl}/${key}`;
}

export const publicStorageService = {
  optimizeAndUploadLogo: async ({
    slug,
    rawFileBuffer,
    onUploadedBytes,
  }: {
    slug: string;
    rawFileBuffer: Buffer;
    onUploadedBytes?: (bytes: number) => void;
  }) => {
    if (rawFileBuffer.length > MAX_LOGO_SIZE) {
      throw new DomainError('El archivo del logo excede el límite de 5MB', 400, { code: 'VALIDATION_ERROR' });
    }

    let optimizedBuffer: Buffer;
    try {
      optimizedBuffer = await openSharp(rawFileBuffer)
        .rotate() // Auto-orient based on EXIF metadata
        .resize({
          width: 400,
          withoutEnlargement: true,
        })
        .webp({ quality: 95 })
        .toBuffer();
    } catch (err) {
      wrapSharpError(err);
    }

    const key = `t/${slug}/logo-${Date.now()}.webp`;
    const url = await uploadPublicWebp(key, optimizedBuffer);
    onUploadedBytes?.(optimizedBuffer.length);
    return url;
  },

  optimizeAndUploadLoginBg: async ({
    slug,
    rawFileBuffer,
    crop,
    transforms,
    onUploadedBytes,
  }: {
    slug: string;
    rawFileBuffer: Buffer;
    crop?: { left: number; top: number; width: number; height: number };
    transforms?: { rotate?: number; flipX?: boolean; flipY?: boolean };
    onUploadedBytes?: (bytes: number) => void;
  }) => {
    if (rawFileBuffer.length > MAX_BG_SIZE) {
      throw new DomainError('La imagen de fondo excede el límite de 10MB', 400, { code: 'VALIDATION_ERROR' });
    }

    let optimizedBuffer: Buffer;
    try {
      let pipeline = openSharp(rawFileBuffer);
      const metadata = await pipeline.metadata();
      let imgW = metadata.width ?? 0;
      let imgH = metadata.height ?? 0;

      if (transforms?.flipX) pipeline = pipeline.flop();
      if (transforms?.flipY) pipeline = pipeline.flip();
      if (transforms?.rotate && Number.isFinite(transforms.rotate)) {
        pipeline = pipeline.rotate(transforms.rotate);
        if (transforms.rotate % 180 !== 0) {
          [imgW, imgH] = [imgH, imgW];
        }
      }

      if (crop && imgW > 0 && imgH > 0) {
        const safeLeft = Math.max(0, Math.min(Math.trunc(crop.left), imgW - 1));
        const safeTop = Math.max(0, Math.min(Math.trunc(crop.top), imgH - 1));
        const safeWidth = Math.max(0, Math.min(Math.trunc(crop.width), imgW - safeLeft));
        const safeHeight = Math.max(0, Math.min(Math.trunc(crop.height), imgH - safeTop));

        if (safeWidth >= 1 && safeHeight >= 1) {
          pipeline = pipeline.extract({ left: safeLeft, top: safeTop, width: safeWidth, height: safeHeight });
        }
      }

      optimizedBuffer = await pipeline.webp({ quality: 90 }).toBuffer();
    } catch (err) {
      wrapSharpError(err);
    }

    const key = `t/${slug}/login-bg-${Date.now()}.webp`;
    const url = await uploadPublicWebp(key, optimizedBuffer);
    onUploadedBytes?.(optimizedBuffer.length);
    return url;
  },

  optimizeAndUploadProductImage: async ({
    slug,
    rawFileBuffer,
    onUploadedBytes,
  }: {
    slug: string;
    rawFileBuffer: Buffer;
    onUploadedBytes?: (bytes: number) => void;
  }) => {
    if (rawFileBuffer.length > MAX_BG_SIZE) {
      throw new DomainError('La imagen excede el límite de 10MB', 400, { code: 'VALIDATION_ERROR' });
    }

    let optimizedBuffer: Buffer;
    try {
      optimizedBuffer = await openSharp(rawFileBuffer)
        .rotate() // Auto-orient based on EXIF metadata
        .resize({
          width: 800,
          height: 800,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: 85 })
        .toBuffer();
    } catch (err) {
      wrapSharpError(err);
    }

    const randomSuffix = Bun.randomUUIDv7().slice(-12);
    const key = `t/${slug}/products/${Date.now()}-${randomSuffix}.webp`;
    const url = await uploadPublicWebp(key, optimizedBuffer);
    onUploadedBytes?.(optimizedBuffer.length);
    return url;
  },

  /**
   * Optimizes and uploads a user profile avatar (256x256 WebP) to Cloudflare R2 (`u/{userId}/avatar-{ts}.webp`).
   * Shared by both OAuth photo offloading (Microsoft Graph base64) and future /profile avatar uploads.
   */
  optimizeAndUploadUserAvatar: async ({
    userId,
    rawFileBuffer,
  }: {
    userId: string;
    rawFileBuffer: Buffer;
  }) => {
    if (rawFileBuffer.length === 0 || rawFileBuffer.length > MAX_AVATAR_SIZE) {
      throw new DomainError('La foto de perfil excede el límite de 5MB o está vacía', 400, { code: 'VALIDATION_ERROR' });
    }

    let optimizedBuffer: Buffer;
    try {
      optimizedBuffer = await openSharp(rawFileBuffer)
        .rotate() // Auto-orient based on EXIF metadata
        .resize({
          width: 256,
          height: 256,
          fit: 'cover',
          position: 'attention',
          withoutEnlargement: true,
        })
        .webp({ quality: 88 })
        .toBuffer();
    } catch (err) {
      wrapSharpError(err);
    }

    const safeUserId = userId.replace(/[^a-zA-Z0-9_-]/g, '');
    const key = `u/${safeUserId}/avatar-${Date.now()}.webp`;
    return uploadPublicWebp(key, optimizedBuffer);
  },

  /**
   * Converts an OAuth inline base64 avatar (`data:image/...;base64,...`, e.g. from Microsoft Graph)
   * into an optimized WebP hosted on Cloudflare R2.
   * Never persists raw base64 blobs into PostgreSQL — falls back to `null` if R2 is unavailable or decoding fails.
   */
  offloadOAuthAvatarIfNeeded: async ({
    userId,
    image,
  }: {
    userId: string;
    image?: string | null;
  }): Promise<string | null | undefined> => {
    if (image === undefined) return undefined;
    if (image === null) return null;

    const trimmed = image.trim();
    if (!trimmed) return null;

    // Keep lightweight external HTTPS URLs (e.g. Google profile photo or existing CDN URL) as-is
    if (trimmed.startsWith('https://')) {
      return trimmed;
    }

    // Offload inline base64 data URIs (Microsoft Graph) to Cloudflare R2 WebP
    const match = DATA_IMAGE_BASE64_RE.exec(trimmed);
    if (!match) {
      return null;
    }

    if (!isPublicR2Configured()) {
      console.warn('[R2] Public R2 bucket not configured; skipping OAuth base64 avatar upload.');
      return null;
    }

    try {
      const rawBuffer = Buffer.from(match[1], 'base64');
      if (rawBuffer.length === 0 || rawBuffer.length > MAX_AVATAR_SIZE) {
        return null;
      }
      return await publicStorageService.optimizeAndUploadUserAvatar({
        userId,
        rawFileBuffer: rawBuffer,
      });
    } catch (err) {
      console.warn('[R2] Failed to offload OAuth base64 avatar; falling back to initials:', err);
      return null;
    }
  },

  deleteObject: async (url: string, options?: { expectedPrefix?: string }): Promise<boolean> => {
    const key = resolveSafeR2Key(url, options?.expectedPrefix);
    if (!key) {
      if (url?.trim()) {
        console.warn('[R2] Rejected unsafe or cross-tenant deleteObject URL:', {
          expectedPrefix: options?.expectedPrefix,
        });
      }
      return false;
    }
    try {
      await r2Client.delete(key);
      return true;
    } catch (err) {
      console.warn('[R2] Failed to delete object:', key, err);
      return false;
    }
  },
};
