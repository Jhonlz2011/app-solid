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
const MAX_BG_SIZE = 10 * 1024 * 1024; // 10MB
// Prevent decompression bombs (~6300x6300 px max) on RAM-constrained Droplets
const MAX_INPUT_PIXELS = 40_000_000;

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
  optimizeAndUploadLogo: async ({ slug, rawFileBuffer }: { slug: string; rawFileBuffer: Buffer }) => {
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
    return uploadPublicWebp(key, optimizedBuffer);
  },

  optimizeAndUploadLoginBg: async ({
    slug,
    rawFileBuffer,
    crop,
    transforms,
  }: {
    slug: string;
    rawFileBuffer: Buffer;
    crop?: { left: number; top: number; width: number; height: number };
    transforms?: { rotate?: number; flipX?: boolean; flipY?: boolean };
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
    return uploadPublicWebp(key, optimizedBuffer);
  },

  optimizeAndUploadProductImage: async ({ slug, rawFileBuffer }: { slug: string; rawFileBuffer: Buffer }) => {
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
    return uploadPublicWebp(key, optimizedBuffer);
  },

  deleteObject: async (url: string) => {
    const cdnUrl = env.NEXT_PUBLIC_CDN_URL;
    if (!url || !url.startsWith(cdnUrl)) return;
    const key = url.replace(`${cdnUrl}/`, '').split('?')[0];
    try {
      await r2Client.delete(key);
    } catch (err) {
      console.warn('[R2] Failed to delete object:', key, err);
    }
  },
};
