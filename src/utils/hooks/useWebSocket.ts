import { useEffect, useRef } from 'react';
import type { Engine } from '../../core/engine';
import type { HeroStarSystem } from '../../rendering/systems/HeroStarSystem';

interface UseWebSocketProps {
    engineRef: React.MutableRefObject<Engine | null>;
    selectedStarRef: React.MutableRefObject<HeroStarSystem | null>;
}

export const WS_INITIAL_RECONNECT_DELAY_MS = 1000;
export const WS_MAX_RECONNECT_DELAY_MS = 60000;
export const WS_MAX_RECONNECT_FAILURES = 5;
export const WS_OFFLINE_MESSAGE = 'WS unavailable — running offline';

/**
 * Exponential backoff delay (1s, 2s, 4s, 8s... capped at 60s) for consecutive
 * WebSocket connection failures. Returns null once the failure limit is reached.
 */
export function nextReconnectDelayMs(
    consecutiveFailures: number,
    maxFailures: number = WS_MAX_RECONNECT_FAILURES,
): number | null {
    if (consecutiveFailures < 1) return WS_INITIAL_RECONNECT_DELAY_MS;
    if (consecutiveFailures >= maxFailures) return null;
    return Math.min(
        WS_INITIAL_RECONNECT_DELAY_MS * Math.pow(2, consecutiveFailures - 1),
        WS_MAX_RECONNECT_DELAY_MS,
    );
}

export function resolveWebSocketToken(rawToken: unknown, isDev: boolean): string | null {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!token) {
        if (isDev) {
            console.error('VITE_WS_TOKEN is not set. WebSocket connection will fail.');
            throw new Error('VITE_WS_TOKEN must be configured in .env for development');
        }
        return null;
    }
    return token;
}

export function useWebSocket({ engineRef, selectedStarRef }: UseWebSocketProps) {
    const wsRef = useRef<WebSocket | null>(null);

    useEffect(() => {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const host = window.location.hostname || 'localhost';
        let port = window.location.port;

        // Development override: if running on default Vite dev port 3000 or 5173, connect to backend at 3001
        if (import.meta.env.DEV && (port === '3000' || port === '5173' || !port)) {
            port = '3001';
        }

        const wsToken = resolveWebSocketToken(import.meta.env.VITE_WS_TOKEN, Boolean(import.meta.env.DEV));
        if (!wsToken) {
            wsRef.current = null;
            return;
        }
        const wsUrl = `${protocol}//${host}${port ? `:${port}` : ''}`;
        let socket: WebSocket | null = null;
        let reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
        let pingInterval: ReturnType<typeof setInterval> | null = null;
        let consecutiveFailures = 0;
        let isOffline = false;
        let unmounted = false;

        const connect = () => {
            if (unmounted || isOffline) return;
            console.log(`Connecting simulation to WebSocket at ${wsUrl} (using subprotocol auth)...`);
            socket = new WebSocket(wsUrl, wsToken);
            wsRef.current = socket;

            socket.onopen = () => {
                console.log('Simulation WebSocket connected.');
                consecutiveFailures = 0;

                // Client-side heartbeat keepalive (ping every 30s)
                if (pingInterval) clearInterval(pingInterval);
                pingInterval = setInterval(() => {
                    if (socket && socket.readyState === WebSocket.OPEN) {
                        try {
                            socket.send(JSON.stringify({ type: 'ping' }));
                        } catch {
                            // Suppress ping error
                        }
                    }
                }, 30000);
            };

            socket.onmessage = (event) => {
                try {
                    const msg = JSON.parse(event.data);
                    if (msg.type === 'pong' || msg.type === 'hello') {
                        return; // Heartbeat ack / server session greeting
                    }
                    if (msg.type === 'event') {
                        console.log('Received event command from WS:', msg);
                        if (msg.event === 'force_supernova') {
                            if (engineRef.current) engineRef.current.forceSupernova();
                        } else if (msg.event === 'reset') {
                            window.location.reload();
                        } else if (msg.event === 'advance_1gyr') {
                            if (engineRef.current) engineRef.current.advanceTime(1e9);
                        }
                    }
                } catch (err) {
                    console.error('Error handling WebSocket message:', err);
                }
            };

            socket.onclose = (event: CloseEvent) => {
                if (pingInterval) {
                    clearInterval(pingInterval);
                    pingInterval = null;
                }
                if (unmounted || isOffline) return;

                consecutiveFailures += 1;
                const delay = nextReconnectDelayMs(consecutiveFailures);
                if (delay === null) {
                    isOffline = true;
                    wsRef.current = null;
                    console.warn(WS_OFFLINE_MESSAGE);
                    return;
                }

                console.warn(
                    `[WS Diagnostic] Closed. Code: ${event.code}, Reason: "${event.reason || 'None'}", Clean: ${event.wasClean}, readyState: ${socket?.readyState}. Reconnecting in ${delay / 1000}s (attempt ${consecutiveFailures}/${WS_MAX_RECONNECT_FAILURES})...`
                );
                reconnectTimeout = setTimeout(connect, delay);
            };

            socket.onerror = () => {
                // Close handler drives backoff and emits the diagnostic/offline message.
            };
        };

        connect();

        return () => {
            unmounted = true;
            if (pingInterval) {
                clearInterval(pingInterval);
                pingInterval = null;
            }
            if (socket) {
                socket.onclose = null;
                socket.onerror = null;
                socket.close();
            }
            if (reconnectTimeout !== null) {
                clearTimeout(reconnectTimeout);
                reconnectTimeout = null;
            }
        };
    }, [engineRef, selectedStarRef]);

    return wsRef;
}
