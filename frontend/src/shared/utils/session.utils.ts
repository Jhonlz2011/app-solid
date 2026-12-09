/**
 * session.utils.ts — Shared session utilities
 *
 * Extracted from profile/SessionItem and users/UserShowPanel to eliminate duplication.
 * Used by both the profile session list and the admin user sessions panel.
 */

const DESKTOP_ICON_PATH = 'M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z';
const MOBILE_ICON_PATH = 'M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z';

/**
 * Parse a User-Agent string into human-readable browser/OS info and a device icon SVG path.
 */
export const parseUserAgent = (ua?: string | null): { browser: string; os: string; icon: string } => {
    if (!ua) return { browser: 'Desconocido', os: 'Desconocido', icon: DESKTOP_ICON_PATH };

    let browser = 'Navegador Web';
    if (/Edg(?:e|A|iOS)?\//i.test(ua)) browser = 'Edge';
    else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
    else if (/SamsungBrowser\//i.test(ua)) browser = 'Samsung Internet';
    else if (/Firefox\/|FxiOS\//i.test(ua)) browser = 'Firefox';
    else if (/Chrome\/|CriOS\//i.test(ua)) browser = 'Chrome';
    else if (/Safari\//i.test(ua)) browser = 'Safari';

    let os = 'Desconocido';
    if (/iPhone/i.test(ua)) os = 'iPhone (iOS)';
    else if (/iPad/i.test(ua)) os = 'iPad (iPadOS)';
    else if (/Android/i.test(ua)) os = 'Android';
    else if (/Windows/i.test(ua)) os = 'Windows';
    else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
    else if (/CrOS/i.test(ua)) os = 'ChromeOS';
    else if (/Linux/i.test(ua)) os = 'Linux';

    const isMobile = /Mobi|Android|iPhone|iPad|iPod|Tablet/i.test(ua);
    return {
        browser,
        os,
        icon: isMobile ? MOBILE_ICON_PATH : DESKTOP_ICON_PATH,
    };
};

/**
 * Format a date string for session display.
 * Uses es-EC locale with abbreviated month.
 */
export const formatSessionDate = (date: string | Date | null | undefined): string => {
    if (!date) return 'Nunca';
    const d = typeof date === 'string' ? new Date(date) : date;
    return d.toLocaleDateString('es-EC', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    });
};
