import { WebSocketServer, WebSocket } from 'ws';
import * as http from 'http';
import { randomUUID } from 'node:crypto';
import { StellarState as CoreStellarState } from './StellarPhysics';
import { isOriginAllowed } from '../utils/security';

export interface StellarState extends Omit<CoreStellarState, 'phase' | 'spectralClass' | 'remnantType'> {
    phase: string;
    spectralClass: string;
    remnantType?: string;
    sim_time_yr: number;
}

export interface OrbitalState {
    body_id: string;
    catalog_id?: string;
    body_type: string;
    position_au: { x: number; y: number; z: number };
    velocity_au_yr: { x: number; y: number; z: number };
    semi_major_axis_au: number;
    hz_status?: 'inside' | 'outside' | 'in_zone';
    coma_active: boolean;
    tail_vector: { x: number; y: number; z: number } | null;
    sim_time_yr?: number;
}

export interface AstrobiologyState {
    planet_id: string;
    orbitalScore: number;
    thermalScore: number;
    atmosphereScore: number;
    stellarActivityScore: number;
    ageScore: number;
    compositeScore: number;
    isInHabitableZone: boolean;
    hasLiquidWater: boolean;
    extinctionRiskLevel: string;
    sim_time_yr: number;
}

export interface SimBroadcast {
    timestamp_ms: number;
    stellar: StellarState;
    orbital: OrbitalState[];
    astrobiology: AstrobiologyState[];
}

export interface SimEvent {
    event: string;
    sessionId?: string;
    target_id?: string;
    parameters?: Record<string, unknown>;
}

const handlers: ((event: SimEvent) => void)[] = [];
const clients = new Set<WebSocket>();
const sessionsById = new Map<string, WebSocket>();
const sessionIdBySocket = new Map<WebSocket, string>();
let wss: WebSocketServer | null = null;
let activeControlToken: string | undefined;

function isControlClient(ws: WebSocket): boolean {
    return Boolean(activeControlToken && ws.protocol === activeControlToken);
}

function notifySessionClosed(sessionId: string): void {
    const payload = JSON.stringify({ type: 'session_closed', sessionId });
    for (const client of clients) {
        if (isControlClient(client) && client.readyState === WebSocket.OPEN) {
            try {
                client.send(payload);
            } catch {
                // Suppressed per rules
            }
        }
    }
}

function removeClient(ws: WebSocket, notifyControl = true): void {
    clients.delete(ws);
    clientMetadataMap.delete(ws);
    const sessionId = sessionIdBySocket.get(ws);
    if (sessionId !== undefined) {
        sessionIdBySocket.delete(ws);
        sessionsById.delete(sessionId);
        if (notifyControl) {
            notifySessionClosed(sessionId);
        }
    }
}

// Security: Strict event whitelist to prevent arbitrary command injection
const ALLOWED_EVENTS = ['force_supernova', 'advance_1gyr', 'reset'];

// Security: Max concurrent WebSocket clients to prevent resource exhaustion
const MAX_CLIENTS = 100;

// Security: Per-client rate limiting to prevent message flooding
interface ClientMetadata {
    messageCount: number;
    windowStart: number;
}
const clientMetadataMap = new Map<WebSocket, ClientMetadata>();
const RATE_LIMIT_WINDOW_MS = 10000; // 10 seconds
const MAX_MESSAGES_PER_WINDOW = 100;

export function registerEventHandler(handler: (event: SimEvent) => void): void {
    handlers.push(handler);
}

export function unregisterEventHandler(handler: (event: SimEvent) => void): void {
    const index = handlers.indexOf(handler);
    if (index > -1) {
        handlers.splice(index, 1);
    }
}

export function broadcastSimState(state: SimBroadcast, exclude?: WebSocket, sessionId?: string): void {
    if (!wss) return;
    try {
        // Security: Defensive entity clamping to prevent DoS via broadcast amplification
        const orbital = Array.isArray(state.orbital) ? state.orbital.slice(0, 500) : [];
        const astrobiology = Array.isArray(state.astrobiology) ? state.astrobiology.slice(0, 500) : [];

        const payload = JSON.stringify({
            type: 'state',
            ...(sessionId !== undefined ? { sessionId } : {}),
            data: {
                ...state,
                orbital,
                astrobiology
            }
        });
        for (const client of clients) {
            if (client !== exclude && isControlClient(client) && client.readyState === WebSocket.OPEN) {
                try {
                    client.send(payload);
                } catch {
                    // Suppressed per rules
                }
            }
        }
    } catch {
        // Suppressed JSON stringify/parse errors per rules
    }
}

export function initWebSocketServer(server: http.Server, allowedOrigins: string[]): void {
    const expectedToken = process.env.WS_TOKEN;
    const controlToken = process.env.WS_CONTROL_TOKEN;
    if (!expectedToken) {
        throw new Error('FATAL: WS_TOKEN environment variable is not set. WebSocket server refused to start without handshake key.');
    }
    // H2 fix — enforce the guarantee documented in .env.example: the default
    // placeholder token must never be accepted in production.
    if (process.env.NODE_ENV === 'production' && expectedToken === 'default_secret') {
        throw new Error('FATAL: refusing to start with default WS_TOKEN in production. Set a unique WS_TOKEN.');
    }
    if (controlToken && (controlToken === expectedToken || controlToken === 'default_secret')) {
        throw new Error('WS_CONTROL_TOKEN must be distinct from WS_TOKEN and the default placeholder.');
    }
    activeControlToken = controlToken;

    wss = new WebSocketServer({
        server,
        maxPayload: 102400, // Security: 100KB limit to prevent DoS
        verifyClient: (info, cb) => {
            // Security: Origin validation to prevent Cross-Site WebSocket Hijacking (CSWH)
            const origin = info.origin;
            const isDev = process.env.NODE_ENV !== 'production';
            const isAllowed = !origin || isOriginAllowed(origin, allowedOrigins, isDev);

            if (!isAllowed) {
                cb(false, 403, 'Forbidden: Unauthorized origin');
                return;
            }

            const protocolHeader = info.req.headers['sec-websocket-protocol'];
            if (!protocolHeader) {
                cb(false, 401, 'Unauthorized: Missing handshake key');
                return;
            }

            // Parse CSV protocol header correctly
            const protocols = protocolHeader.split(',').map(p => p.trim());
            if ((!origin && (!controlToken || !protocols.includes(controlToken))) ||
                (origin && !protocols.includes(expectedToken) && (!controlToken || !protocols.includes(controlToken)))) {
                cb(false, 401, 'Unauthorized: Invalid handshake key');
                return;
            }

            cb(true);
        },
        handleProtocols: (protocols) => {
            // Handshake: Validate the expected key from the client.
            // This is required for browser-based WebSocket clients to successfully complete the handshake.
            if (controlToken && protocols.has(controlToken)) return controlToken;
            if (protocols.has(expectedToken)) {
                return expectedToken;
            }
            return false;
        }
    });
    
    // Server-side heartbeat to detect and purge dead client connections (every 30s)
    const heartbeatInterval = setInterval(() => {
        if (!wss) return;
        for (const ws of clients) {
            const clientWithAlive = ws as WebSocket & { isAlive?: boolean };
            if (clientWithAlive.isAlive === false) {
                removeClient(ws);
                try {
                    ws.terminate();
                } catch {
                    // Suppress termination error
                }
                continue;
            }
            clientWithAlive.isAlive = false;
            try {
                ws.ping();
            } catch {
                removeClient(ws);
                try {
                    ws.terminate();
                } catch {
                    // Suppress termination error
                }
            }
        }
    }, 30000);

    wss.on('close', () => {
        clearInterval(heartbeatInterval);
    });

    wss.on('connection', (ws: WebSocket) => {
        const clientWithAlive = ws as WebSocket & { isAlive?: boolean };
        clientWithAlive.isAlive = true;

        ws.on('pong', () => {
            clientWithAlive.isAlive = true;
        });

        // Security: Limit concurrent connections
        if (clients.size >= MAX_CLIENTS) {
            ws.close(1013, 'Server overloaded: Too many connections');
            return;
        }

        clients.add(ws);
        if (!isControlClient(ws)) {
            const sessionId = randomUUID();
            sessionsById.set(sessionId, ws);
            sessionIdBySocket.set(ws, sessionId);
            if (ws.readyState === WebSocket.OPEN) {
                try {
                    ws.send(JSON.stringify({ type: 'hello', sessionId }));
                } catch {
                    // Suppressed per rules
                }
            }
        }
        
        ws.on('message', (message: string | Buffer | ArrayBuffer | Buffer[]) => {
            // Security: Per-client rate limiting
            const now = Date.now();
            const metadata = clientMetadataMap.get(ws) || { messageCount: 0, windowStart: now };

            if (now - metadata.windowStart > RATE_LIMIT_WINDOW_MS) {
                metadata.messageCount = 0;
                metadata.windowStart = now;
            }

            if (metadata.messageCount >= MAX_MESSAGES_PER_WINDOW) {
                return; // Silently drop abusive messages
            }
            metadata.messageCount++;
            clientMetadataMap.set(ws, metadata);
            try {
                let raw: string;
                if (typeof message === 'string') {
                    raw = message;
                } else if (Array.isArray(message)) {
                    raw = Buffer.concat(message).toString('utf-8');
                } else if (message instanceof Buffer) {
                    raw = message.toString('utf-8');
                } else {
                    raw = Buffer.from(message as ArrayBuffer).toString('utf-8');
                }
                const data = JSON.parse(raw);

                // Security: Defensive parsing and structure validation
                if (!data || typeof data !== 'object') return;

                // Handle application-layer heartbeat
                if (data.type === 'ping') {
                    if (ws.readyState === WebSocket.OPEN) {
                        try {
                            ws.send(JSON.stringify({ type: 'pong' }));
                        } catch {
                            // Suppressed
                        }
                    }
                    return;
                }
                if (data.type === 'pong') {
                    clientWithAlive.isAlive = true;
                    return;
                }

                if (data.type === 'state') {
                    // Security: Only publisher sockets (never control clients) may publish session state
                    if (isControlClient(ws)) return;
                    // Security: Validate state structure and limits before broadcasting to prevent DoS via massive payloads
                    if (data.data && typeof data.data === 'object') {
                        const stellar = data.data.stellar;
                        const VALID_PHASES = ['nebula', 'protostar', 'main_sequence', 'red_giant', 'supernova', 'remnant'];
                        const isValidStellar =
                            stellar &&
                            typeof stellar === 'object' &&
                            typeof stellar.phase === 'string' &&
                            VALID_PHASES.includes(stellar.phase) &&
                            (stellar.mass_solar === undefined || Number.isFinite(stellar.mass_solar)) &&
                            (stellar.luminosity_solar === undefined || Number.isFinite(stellar.luminosity_solar)) &&
                            (stellar.radius_solar === undefined || Number.isFinite(stellar.radius_solar)) &&
                            (stellar.temperature_K === undefined || Number.isFinite(stellar.temperature_K)) &&
                            (stellar.age_yr === undefined || Number.isFinite(stellar.age_yr));
                        const orbitalCount = Array.isArray(data.data.orbital) ? data.data.orbital.length : 0;
                        const astrobiologyCount = Array.isArray(data.data.astrobiology) ? data.data.astrobiology.length : 0;

                        // Security: Limit number of entities to prevent DoS via broadcast amplification
                        if (isValidStellar && orbitalCount <= 500 && astrobiologyCount <= 500) {
                            // Forward simulation state only to control clients, tagged with sessionId
                            const sessionId = sessionIdBySocket.get(ws);
                            if (typeof sessionId === 'string') {
                                broadcastSimState(data.data, ws, sessionId);
                            }
                        }
                    }
                } else if (data.type === 'event' || data.event) {
                    if (!isControlClient(ws)) return;
                    const eventName = data.event || data.data?.event;

                    // Security: Whitelist validation to prevent arbitrary event injection
                    if (typeof eventName !== 'string' || !ALLOWED_EVENTS.includes(eventName)) {
                        return;
                    }

                    const sessionId = data.sessionId ?? data.data?.sessionId;
                    if (typeof sessionId !== 'string' || !sessionsById.has(sessionId)) {
                        return;
                    }

                    const target_id = data.target_id || data.data?.target_id;
                    const parameters = data.parameters || data.data?.parameters;

                    // Security: Type validation for event parameters (reject arrays and non-objects)
                    if (target_id !== undefined && typeof target_id !== 'string') return;
                    if (parameters !== undefined && (typeof parameters !== 'object' || parameters === null || Array.isArray(parameters))) return;

                    // Dispatch incoming event to handlers
                    const simEvent: SimEvent = {
                        event: eventName,
                        sessionId,
                        target_id: target_id as string | undefined,
                        parameters: parameters as Record<string, unknown> | undefined
                    };
                    
                    // Trigger registered local handlers
                    handlers.forEach(handler => {
                        try {
                            handler(simEvent);
                        } catch {
                            // Suppressed
                        }
                    });
                    
                    // Deliver event only to the targeted browser session
                    const targetSocket = sessionsById.get(sessionId);
                    if (targetSocket && targetSocket.readyState === WebSocket.OPEN) {
                        const eventPayload = JSON.stringify({ type: 'event', ...simEvent });
                        try {
                            targetSocket.send(eventPayload);
                        } catch {
                            // Suppressed
                        }
                    }
                }
            } catch {
                // Suppressed JSON stringify/parse errors per rules
            }
        });
        
        ws.on('close', () => {
            removeClient(ws);
        });
        
        ws.on('error', () => {
            removeClient(ws);
        });
    });
}

/**
 * Gracefully shuts down the WebSocket server by closing all connected client
 * sockets with status 1000 and closing the server listener.
 */
export function closeWebSocketServer(): Promise<void> {
    return new Promise((resolve) => {
        if (!wss) {
            resolve();
            return;
        }

        // Gracefully close any active client connections
        for (const client of clients) {
            if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
                try {
                    client.close(1000, 'Server shutting down');
                } catch {
                    // Suppressed per rules
                }
            }
        }
        clients.clear();
        clientMetadataMap.clear();
        sessionsById.clear();
        sessionIdBySocket.clear();
        activeControlToken = undefined;

        const currentWss = wss;
        wss = null;
        currentWss.close(() => {
            resolve();
        });
    });
}
