/**
 * Security: Robust regex for matching safe dev origins (localhost, 127.0.0.1, and RFC 1918 / Tailscale private ranges).
 * Anchored with ^ and : to prevent subdomain bypasses like "http://localhost.evil.com".
 */
export const SAFE_DEV_ORIGIN_REGEX = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]|100\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2[0-9]|3[0-1])\.\d+\.\d+)(:\d+)?$/;

export const DEFAULT_DEV_ORIGINS = ['http://localhost:3000', 'http://localhost:5173'];

/**
 * Normalizes an HTTP(S) URL or origin string to its canonical origin (scheme + host + optional port),
 * stripping any trailing slash or path so origin comparisons never fail on formatting differences.
 */
export function normalizeOrigin(raw: string | undefined): string | null {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        return parsed.origin;
    } catch {
        return null;
    }
}

/**
 * Builds the deduplicated list of allowed HTTP/WebSocket origins from environment variables.
 * Automatically includes Render's built-in RENDER_EXTERNAL_URL alongside APP_URL and ALLOWED_ORIGINS.
 * Falls back to DEFAULT_DEV_ORIGINS only outside production (NODE_ENV !== 'production') so
 * production CORS, CSP, and WebSocket checks fail closed instead of allowlisting localhost.
 */
export function buildAllowedOrigins(env: {
    ALLOWED_ORIGINS?: string;
    APP_URL?: string;
    RENDER_EXTERNAL_URL?: string;
    NODE_ENV?: string;
}): string[] {
    const isProduction = env.NODE_ENV === 'production';
    const explicitList = (env.ALLOWED_ORIGINS || '')
        .split(',')
        .map(o => o.trim())
        .filter(Boolean);
    const rawList = explicitList.length > 0
        ? explicitList
        : (isProduction ? [] : DEFAULT_DEV_ORIGINS);

    const origins: string[] = [];
    const add = (candidate: string | undefined) => {
        const normalized = normalizeOrigin(candidate);
        if (normalized && !origins.includes(normalized)) {
            origins.push(normalized);
        }
    };

    for (const item of rawList) {
        add(item);
    }
    add(env.APP_URL);
    add(env.RENDER_EXTERNAL_URL);

    return origins;
}

/**
 * Validates if an origin is allowed based on explicit allowed list and dev environment rules.
 * Centralized to ensure consistent security across Express and WebSocket servers.
 */
export function isOriginAllowed(origin: string | undefined, allowedOrigins: string[], isDev: boolean): boolean {
    if (!origin) return false;

    // 1. Check explicit allowed list
    if (allowedOrigins.includes(origin)) return true;

    // 2. In dev mode, allow localhost and private network ranges using robust regex
    if (isDev && SAFE_DEV_ORIGIN_REGEX.test(origin)) {
        return true;
    }

    return false;
}
