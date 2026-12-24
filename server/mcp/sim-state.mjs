import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import WebSocket from 'ws';

// Initialize the server
const server = new Server(
  {
    name: 'aethergenesis-sim',
    version: '1.0.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

const SIM_PORT = process.env.SIM_PORT || '3001';
const SIM_HOST = process.env.SIM_HOST || 'localhost';
const WS_TOKEN = process.env.WS_CONTROL_TOKEN;

if (!WS_TOKEN) {
  console.error('FATAL: WS_CONTROL_TOKEN environment variable is not set. Refusing to start MCP sim-state server without authentication token.');
  process.exit(1);
}

const wsUrl = `ws://${SIM_HOST}:${SIM_PORT}`;

const SESSION_TTL_MS = 5 * 60 * 1000;
const sessions = new Map();

function pruneStaleSessions(now = Date.now()) {
  for (const [id, entry] of sessions.entries()) {
    if (now - entry.lastSeen > SESSION_TTL_MS) {
      sessions.delete(id);
    }
  }
}

function summarizeSessions() {
  pruneStaleSessions();
  return Array.from(sessions.entries()).map(([id, entry]) => ({
    id,
    phase: entry.state?.stellar?.phase ?? null,
    age: entry.state?.stellar?.age_yr ?? null,
    lastSeen: entry.lastSeen,
  }));
}

function resolveSession(requestedId) {
  pruneStaleSessions();
  if (typeof requestedId === 'string' && requestedId.trim().length > 0) {
    const id = requestedId.trim();
    const entry = sessions.get(id);
    if (!entry) {
      return {
        error: {
          error: `Session "${id}" not found.`,
          code: 404,
          sessions: summarizeSessions(),
        },
      };
    }
    return { sessionId: id, entry };
  }

  if (sessions.size === 0) {
    return {
      error: {
        error: 'No live simulation state available. Make sure the Vite dev server is running and the web page is open.',
        code: 503,
      },
    };
  }

  if (sessions.size > 1) {
    return {
      error: {
        error: 'Multiple live sessions are active. Specify session_id to select one.',
        code: 400,
        sessions: summarizeSessions(),
      },
    };
  }

  const [[sessionId, entry]] = sessions.entries();
  return { sessionId, entry };
}

let ws = null;
let reconnectDelay = 1000;

function connectWebSocket() {
  console.error(`Connecting to Simulation WebSocket at ${wsUrl} (using subprotocol auth)...`);
  ws = new WebSocket(wsUrl, WS_TOKEN);

  ws.on('open', () => {
    console.error('Connected to Simulation WebSocket');
    reconnectDelay = 1000; // Reset delay
  });

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'session_closed' && typeof msg.sessionId === 'string') {
        sessions.delete(msg.sessionId);
        return;
      }

      if (msg.type === 'state' && typeof msg.sessionId === 'string' && msg.data) {
        const now = Date.now();
        pruneStaleSessions(now);
        const existing = sessions.get(msg.sessionId) || {
          state: null,
          lastStarId: null,
          lastPhase: null,
          lastPhaseStartTime: null,
          phaseHistory: [],
          phaseHistoryByStar: new Map(),
          lastSeen: now,
        };
        existing.state = msg.data;
        existing.lastSeen = now;

        // Track phase transitions per star within each session so selecting a different
        // star never records a bogus cross-star transition or negative duration_yr.
        if (existing.state && existing.state.stellar) {
          const starId = typeof existing.state.stellar.id === 'string' && existing.state.stellar.id
            ? existing.state.stellar.id
            : '__default__';
          const currentPhase = existing.state.stellar.phase;
          const currentAge = existing.state.stellar.age_yr || 0;

          if (existing.lastStarId !== starId) {
            existing.lastStarId = starId;
            existing.lastPhase = currentPhase;
            existing.lastPhaseStartTime = currentAge;
          } else if (existing.lastPhase !== null && existing.lastPhase !== currentPhase) {
            const rawDuration = existing.lastPhaseStartTime !== null ? (currentAge - existing.lastPhaseStartTime) : null;
            const duration = rawDuration !== null && rawDuration >= 0 ? rawDuration : null;
            const entryEvent = {
              star_id: starId,
              phase: currentPhase,
              triggered_at_yr: currentAge,
              trigger_condition: 'Stellar evolution threshold reached',
              duration_yr: duration,
              sim_time_yr: existing.state.stellar.sim_time_yr || 0
            };
            if (existing.phaseHistory.length >= 200) existing.phaseHistory.shift();
            existing.phaseHistory.push(entryEvent);
            const starHist = existing.phaseHistoryByStar.get(starId) || [];
            if (starHist.length >= 200) starHist.shift();
            starHist.push(entryEvent);
            existing.phaseHistoryByStar.set(starId, starHist);
            existing.lastPhaseStartTime = currentAge;
          } else if (existing.lastPhase === null) {
            existing.lastPhaseStartTime = currentAge;
          }
          existing.lastPhase = currentPhase;
        }

        sessions.set(msg.sessionId, existing);
      }
    } catch (err) {
      console.error('Error parsing WS message:', err.message);
    }
  });

  ws.on('close', () => {
    console.error(`WebSocket closed. Reconnecting in ${reconnectDelay}ms...`);
    setTimeout(() => {
      reconnectDelay = Math.min(30000, reconnectDelay * 2);
      connectWebSocket();
    }, reconnectDelay);
  });

  ws.on('error', (err) => {
    console.error('WebSocket error:', err.message);
  });
}

// Start WebSocket connection
connectWebSocket();

// Register tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: 'list_sessions',
        description: 'List all currently active browser simulation sessions.',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
      {
        name: 'get_stellar_state',
        description: 'Get the live authoritative physics state of the hero star in the simulation.',
        inputSchema: {
          type: 'object',
          properties: {
            star_id: { type: 'string', description: 'ID of the star to query (default: hero_star)' },
            session_id: { type: 'string', description: 'Target simulation session ID (optional when only one session is live)' },
          },
        },
      },
      {
        name: 'get_habitability_scores',
        description: 'Get the live AstrobiologyEngine habitability scores for all planets in the system.',
        inputSchema: {
          type: 'object',
          properties: {
            planet_id: { type: 'string', description: 'Specific planet ID, or "all" to get all planets' },
            session_id: { type: 'string', description: 'Target simulation session ID (optional when only one session is live)' },
          },
        },
      },
      {
        name: 'get_phase_history',
        description: 'Get the history of all stellar phase transitions recorded during this simulation run.',
        inputSchema: {
          type: 'object',
          properties: {
            star_id: { type: 'string', description: 'Star ID to query' },
            session_id: { type: 'string', description: 'Target simulation session ID (optional when only one session is live)' },
          },
        },
      },
      {
        name: 'get_orbital_states',
        description: 'Get the current live positions and velocities of all bodies in the stellar system.',
        inputSchema: {
          type: 'object',
          properties: {
            session_id: { type: 'string', description: 'Target simulation session ID (optional when only one session is live)' },
          },
        },
      },
      {
        name: 'trigger_simulation_event',
        description: 'Send an event command to a live simulation session.',
        inputSchema: {
          type: 'object',
          properties: {
            event: {
              type: 'string',
              enum: ['force_supernova', 'advance_1gyr', 'reset'],
              description: 'The simulation event to trigger'
            },
            session_id: { type: 'string', description: 'Target simulation session ID (optional when only one session is live)' },
            target_id: { type: 'string', description: 'Target body ID (optional)' },
            parameters: { type: 'object', description: 'Additional event parameters' }
          },
          required: ['event'],
        },
      },
    ],
  };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  try {
    if (name === 'list_sessions') {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(summarizeSessions()),
          },
        ],
      };
    }

    const resolved = resolveSession(args?.session_id);
    if (resolved.error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify(resolved.error),
          },
        ],
      };
    }

    const { sessionId, entry } = resolved;
    const latestState = entry.state;

    if (name === 'trigger_simulation_event') {
      const eventName = args.event;
      const targetId = args.target_id;
      const parameters = args.parameters || {};

      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'event',
          sessionId,
          event: eventName,
          target_id: targetId,
          parameters: parameters
        }));

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                success: true,
                session_id: sessionId,
                message: `Sent event command "${eventName}" to session "${sessionId}"; execution is not confirmed.`,
                new_state_summary: latestState?.stellar ? {
                  phase: latestState.stellar.phase,
                  age_yr: latestState.stellar.age_yr,
                  sim_time_yr: latestState.stellar.sim_time_yr
                } : undefined
              }),
            },
          ],
        };
      } else {
        throw new Error('WebSocket connection to simulation is not active');
      }
    }

    if (!latestState) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({ error: 'No live simulation state available. Make sure the Vite dev server is running and the web page is open.', code: 503 }),
          },
        ],
      };
    }

    if (name === 'get_stellar_state') {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(latestState.stellar),
          },
        ],
      };
    }

    if (name === 'get_habitability_scores') {
      const planetId = args.planet_id || 'all';
      let scores = latestState.astrobiology || [];
      if (planetId !== 'all') {
        scores = scores.filter(p => p.planet_id === planetId);
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(scores),
          },
        ],
      };
    }

    if (name === 'get_phase_history') {
      const requestedStarId = typeof args.star_id === 'string' && args.star_id.trim() ? args.star_id.trim() : null;
      const history = requestedStarId
        ? (entry.phaseHistoryByStar?.get(requestedStarId) || [])
        : entry.phaseHistory;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(history),
          },
        ],
      };
    }

    if (name === 'get_orbital_states') {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(latestState.orbital || []),
          },
        ],
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({ error: error.message, code: 500 }),
        },
      ],
    };
  }
});

// Run server using stdio transport
const transport = new StdioServerTransport();
await server.connect(transport);
console.error('AetherGenesis Sim State MCP Server running on stdio');
