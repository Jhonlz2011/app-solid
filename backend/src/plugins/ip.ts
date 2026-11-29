import { Elysia } from 'elysia';

function safeDecodeHeader(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

export const extractIpFromHeaders = (headers: Headers | { get(name: string): string | null }) => {
  const userAgent = headers.get('user-agent') || 'Desconocido';

  // Strict trusted-proxy IP extraction aligned with Cloudflare + Caddy and Better Auth.
  // Never trust spoofable `x-client-ip`; only fall back to `x-forwarded-for` outside production.
  const isProd = process.env.NODE_ENV === 'production';
  const trustProxyHeaders = !isProd || process.env.TRUSTED_PROXY_HEADERS === 'true';
  let ipAddress = trustProxyHeaders
    ? headers.get('cf-connecting-ip') ||
      headers.get('x-real-ip') ||
      (!isProd ? headers.get('x-forwarded-for')?.split(',')[0].trim() : undefined) ||
      undefined
    : undefined;

  if (ipAddress) {
    // Strip IPv6 mapped IPv4 prefix if present (e.g., ::ffff:127.0.0.1 -> 127.0.0.1)
    if (ipAddress.startsWith('::ffff:')) {
      ipAddress = ipAddress.substring(7);
    }
    // Normalize IPv6 localhost
    if (ipAddress === '::1') {
      ipAddress = '127.0.0.1';
    }
  }

  // Fallback for local development if no headers present
  if (!ipAddress && process.env.NODE_ENV !== 'production') {
    ipAddress = '127.0.0.1';
  }

  return { ipAddress, userAgent };
};

/**
 * Extracts a human-friendly location string ("City, CC" or "CC") from Cloudflare
 * Managed Transform headers (`cf-ipcity`, `cf-region`, `cf-ipcountry`) with zero
 * local GeoIP database overhead.
 */
export const extractGeoFromHeaders = (
  headers: Headers | { get(name: string): string | null },
): string | null => {
  const trustProxyHeaders = process.env.NODE_ENV !== 'production' || process.env.TRUSTED_PROXY_HEADERS === 'true';
  if (!trustProxyHeaders) return null;

  const rawCountry = headers.get('cf-ipcountry')?.trim().toUpperCase();
  if (!rawCountry || rawCountry === 'XX' || rawCountry === 'T1') return null;

  const city = safeDecodeHeader(headers.get('cf-ipcity'));
  const region = safeDecodeHeader(headers.get('cf-region'));

  if (city) return `${city}, ${rawCountry}`;
  if (region) return `${region}, ${rawCountry}`;
  return rawCountry;
};

export const getIpAndUserAgent = (request: Request) => extractIpFromHeaders(request.headers);

export const ipPlugin = new Elysia({ name: 'ip-plugin' })
  .derive({ as: 'scoped' }, ({ request }) => {
    return getIpAndUserAgent(request);
  });
