/**
 * URL-triggered visual verification screenshot hook (`?shot` / `?shot=<seconds>`).
 *
 * Captures the final post-processed WebGL canvas (RenderPass -> UnrealBloomPass
 * -> CinematicPass -> OutputPass -> DisplayGradePass) without enabling
 * `preserveDrawingBuffer` globally: on the capture frame only, forces one
 * synchronous `pipeline.render(...)` immediately before `canvas.toDataURL('image/png')`
 * in the same animation frame.
 */

/** Minimum non-zero rendered frames to wait so shaders, controls, and initial queues settle. */
export const SHOT_MIN_STABLE_FRAMES = 15;

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
const OBJECT_URL_REVOKE_DELAY_MS = 10_000;

export interface ShotConfig {
    delayMs: number;
}

export interface ShotRenderTarget {
    appTime: number;
    pipeline: {
        render(appTime: number, delta: number): void;
    };
    renderer: {
        domElement: {
            width: number;
            height: number;
            toDataURL(type?: string): string;
        };
    };
}

export interface ShotHook {
    readonly config: ShotConfig;
    readonly captured: boolean;
    onFrame(target: ShotRenderTarget, nowMs?: number): boolean;
    cancel(): void;
}

export interface ShotHookOptions {
    minFrames?: number;
    onCapture?: (dataUrl: string, filename: string) => void;
    now?: () => number;
    createDate?: () => Date;
}

/**
 * Parses the `?shot` query parameter.
 * - Absent or explicitly falsy (`false`, `off`, `no`) -> `null` (disabled)
 * - `?shot`, `?shot=`, `?shot=true`, `?shot=0` -> `{ delayMs: 0 }`
 * - `?shot=<seconds>` (non-negative finite number, e.g. `?shot=1`, `?shot=2.5`) -> `{ delayMs }`
 */
export function parseShotParam(search: string): ShotConfig | null {
    const params = new URLSearchParams(search);
    if (!params.has('shot')) {
        return null;
    }

    const raw = (params.get('shot') ?? '').trim().toLowerCase();
    if (raw === 'false' || raw === 'off' || raw === 'no') {
        return null;
    }
    if (raw === '' || raw === 'true') {
        return { delayMs: 0 };
    }

    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds > 0) {
        return { delayMs: Math.round(seconds * 1000) };
    }
    return { delayMs: 0 };
}

/** Formats a filesystem-safe download filename: `aethergenesis-shot-<timestamp>.png`. */
export function formatShotFilename(date: Date = new Date()): string {
    const stamp = date.toISOString().replace(/[:.]/g, '-');
    return `aethergenesis-shot-${stamp}.png`;
}

/** Decodes a PNG data URL into a `Blob` so large high-DPI captures download via object URL. */
export function dataUrlToPngBlob(dataUrl: string): Blob | null {
    if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX) || dataUrl.length <= PNG_DATA_URL_PREFIX.length) {
        return null;
    }
    if (typeof atob !== 'function' || typeof Blob === 'undefined') {
        return null;
    }
    try {
        const binary = atob(dataUrl.slice(PNG_DATA_URL_PREFIX.length));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return new Blob([bytes], { type: 'image/png' });
    } catch {
        return null;
    }
}

/** Triggers a browser PNG file download for the captured canvas data URL. */
export function downloadPngDataUrl(dataUrl: string, filename: string): boolean {
    if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX) || dataUrl.length <= PNG_DATA_URL_PREFIX.length) {
        return false;
    }
    if (typeof document === 'undefined') {
        return false;
    }

    const blob = dataUrlToPngBlob(dataUrl);
    const useObjectUrl = Boolean(
        blob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
    );
    const href = useObjectUrl && blob ? URL.createObjectURL(blob) : dataUrl;

    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.download = filename;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);

    if (useObjectUrl) {
        setTimeout(() => {
            try {
                URL.revokeObjectURL(href);
            } catch {
                // Ignore cleanup errors
            }
        }, OBJECT_URL_REVOKE_DELAY_MS);
    }
    return true;
}

/**
 * Creates a one-shot frame-gated screenshot controller when `?shot` is present
 * in `search`, or returns `null` for normal sessions (zero runtime overhead).
 */
export function createShotHook(
    search: string,
    options: ShotHookOptions = {}
): ShotHook | null {
    const config = parseShotParam(search);
    if (!config) {
        return null;
    }

    const minFrames = Math.max(1, Math.floor(options.minFrames ?? SHOT_MIN_STABLE_FRAMES));
    const nowFn =
        options.now ??
        (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    const createDate = options.createDate ?? (() => new Date());
    const onCapture =
        options.onCapture ??
        ((dataUrl: string, filename: string) => {
            downloadPngDataUrl(dataUrl, filename);
        });

    let renderedFrames = 0;
    let firstFrameMs: number | null = null;
    let captured = false;
    let cancelled = false;

    return {
        config,
        get captured() {
            return captured;
        },
        onFrame(target: ShotRenderTarget, nowMs?: number): boolean {
            if (captured || cancelled) {
                return false;
            }

            const canvas = target.renderer?.domElement;
            if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
                return false;
            }
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
                return false;
            }

            const currentMs = nowMs ?? nowFn();
            if (firstFrameMs === null) {
                firstFrameMs = currentMs;
            }
            renderedFrames += 1;

            if (renderedFrames < minFrames) {
                return false;
            }
            if (currentMs - firstFrameMs < config.delayMs) {
                return false;
            }

            // Latch before capture so a readback/download error never retries every frame.
            captured = true;
            try {
                // Force one explicit render of the full post-processing composer
                // immediately before synchronous canvas readback in the same frame.
                target.pipeline.render(target.appTime, 0);
                const dataUrl = canvas.toDataURL('image/png');
                if (
                    !dataUrl.startsWith(PNG_DATA_URL_PREFIX) ||
                    dataUrl.length <= PNG_DATA_URL_PREFIX.length
                ) {
                    console.warn('[shot] Canvas returned an empty PNG; skipping download.');
                    return false;
                }
                const filename = formatShotFilename(createDate());
                onCapture(dataUrl, filename);
                console.info(
                    `[shot] Captured ${filename} (${canvas.width}x${canvas.height} after ${renderedFrames} frames)`
                );
                return true;
            } catch (err) {
                console.warn('[shot] Failed to capture screenshot:', err);
                return false;
            }
        },
        cancel() {
            cancelled = true;
        },
    };
}
