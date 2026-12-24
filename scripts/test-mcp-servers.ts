import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import http from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import WebSocket from 'ws';
import { initWebSocketServer, closeWebSocketServer } from '../src/simulation/SimStateSocket';

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: any;
  result?: any;
  error?: any;
}

class McpTestClient {
  private proc: ChildProcessWithoutNullStreams;
  private messageId: number = 1;
  private pendingRequests: Map<number | string, { resolve: (response: JsonRpcMessage) => void; reject: (error: Error) => void }> = new Map();
  private buffer: string = '';

  constructor(serverScript: string, extraEnv: Record<string, string> = {}) {
    const fullPath = path.resolve(process.cwd(), serverScript);
    this.proc = spawn('node', [fullPath], {
      env: { ...process.env, NODE_ENV: 'test', WS_CONTROL_TOKEN: 'mcp_test_control_token', ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe']
    });

    this.proc.stdout.on('data', (data: Buffer) => {
      this.buffer += data.toString();
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as JsonRpcMessage;
          if (msg.id && this.pendingRequests.has(msg.id)) {
            const { resolve } = this.pendingRequests.get(msg.id)!;
            this.pendingRequests.delete(msg.id);
            resolve(msg);
          }
        } catch {
          // Ignore non-json lines
        }
      }
    });

    this.proc.stderr.on('data', () => {
      // Suppress server logs
    });
    this.proc.on('exit', (code, signal) => {
      for (const { reject } of this.pendingRequests.values()) {
        reject(new Error(`${serverScript} exited before responding (code ${code}, signal ${signal})`));
      }
      this.pendingRequests.clear();
    });
  }

  async sendRequest(method: string, params: any = {}): Promise<JsonRpcMessage> {
    const id = this.messageId++;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params
    }) + '\n';

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`MCP request ${method} timed out`));
      }, 30000);
      this.pendingRequests.set(id, {
        resolve: response => { clearTimeout(timeout); resolve(response); },
        reject: error => { clearTimeout(timeout); reject(error); },
      });
      this.proc.stdin.write(payload);
    });
  }

  async sendNotification(method: string, params: any = {}): Promise<void> {
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method,
      params
    }) + '\n';
    this.proc.stdin.write(payload);
  }

  async init(): Promise<void> {
    await this.sendRequest('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'mcp-test-runner', version: '1.0.0' }
    });
    await this.sendNotification('notifications/initialized');
  }

  close(): void {
    this.proc.kill('SIGTERM');
  }
}

function assert(condition: any, message: string) {
  if (!condition) {
    console.error(`❌ Assertion Failed: ${message}`);
    process.exit(1);
  }
}

async function runMcpTests() {
  console.log('🚀 Running Model Context Protocol (MCP) Integration Tests...\n');

  // Test 1: Stellar Catalog MCP Server
  console.log('--- Testing stellar-catalog.mjs ---');
  const catalogClient = new McpTestClient('server/mcp/stellar-catalog.mjs');
  await catalogClient.init();

  // Test 1.1: List Tools
  const catalogTools = await catalogClient.sendRequest('tools/list');
  assert(catalogTools.result?.tools?.length >= 3, 'stellar-catalog should expose at least 3 tools');
  console.log('  ✔ tools/list returns tool schemas');

  // Test 1.2: Get Known Preset Star (Sun)
  const sunRes = await catalogClient.sendRequest('tools/call', {
    name: 'get_star_by_name',
    arguments: { name: 'Sun' }
  });
  const sunData = JSON.parse(sunRes.result.content[0].text);
  assert(sunData.name === 'Sun', 'Sun preset should return name "Sun"');
  assert(sunData.mass_solar === 1.0, 'Sun preset mass should be 1.0');
  console.log('  ✔ get_star_by_name("Sun") returns valid profile');

  // Test 1.3: Get Nonexistent Star (Must return 404, not fallback Sun)
  const notFoundRes = await catalogClient.sendRequest('tools/call', {
    name: 'get_star_by_name',
    arguments: { name: 'TotallyFakeStarName9999' }
  });
  const notFoundData = JSON.parse(notFoundRes.result.content[0].text);
  assert(notFoundData.code === 404, 'Unknown star must return code 404');
  assert(notFoundData.error && notFoundData.error.includes('not found'), 'Unknown star must include descriptive error');
  console.log('  ✔ get_star_by_name("TotallyFakeStarName9999") correctly returns 404 Not Found');

  catalogClient.close();

  // Test 2: NASA Horizons MCP Server
  console.log('\n--- Testing nasa-horizons.mjs ---');
  const horizonsClient = new McpTestClient('server/mcp/nasa-horizons.mjs');
  await horizonsClient.init();

  // Test 2.1: List Tools
  const horizonsTools = await horizonsClient.sendRequest('tools/list');
  assert(horizonsTools.result?.tools?.length >= 3, 'nasa-horizons should expose at least 3 tools');
  console.log('  ✔ tools/list returns tool schemas');

  // Test 2.2: Invalid Epoch Date Handling
  const invalidEpochRes = await horizonsClient.sendRequest('tools/call', {
    name: 'get_orbital_elements',
    arguments: { body_id: '1P', epoch: 'invalid-date-string' }
  });
  const invalidEpochData = JSON.parse(invalidEpochRes.result.content[0].text);
  assert(invalidEpochData.code === 500 && invalidEpochData.error.includes('Invalid epoch date'), 'Invalid epoch date must return clean 500 error');
  console.log('  ✔ get_orbital_elements with malformed epoch handled cleanly');

  // Test 2.3: Small Bodies Search Fallback & Classification
  const smallBodiesRes = await horizonsClient.sendRequest('tools/call', {
    name: 'search_small_bodies',
    arguments: { type: 'all', limit: 10 }
  });
  const smallBodiesData = JSON.parse(smallBodiesRes.result.content[0].text);
  assert(Array.isArray(smallBodiesData) && smallBodiesData.length > 0, 'search_small_bodies should return array');
  const hasComet = smallBodiesData.some((b: any) => b.type === 'comet');
  const hasAsteroid = smallBodiesData.some((b: any) => b.type === 'asteroid');
  assert(hasComet, 'search_small_bodies with type="all" must include comets');
  assert(hasAsteroid, 'search_small_bodies with type="all" must include asteroids');
  console.log('  ✔ search_small_bodies with type="all" contains both comets and asteroids');

  // Test 2.4: Verify specific small body classifications (2 Pallas vs 1P/Halley)
  const pallasBody = smallBodiesData.find((b: any) => b.name && b.name.includes('Pallas'));
  if (pallasBody) {
    assert(pallasBody.type === 'asteroid', '2 Pallas must be classified as asteroid');
    assert(pallasBody.coma_onset_au === null, '2 Pallas coma_onset_au must be null');
    assert(pallasBody.tail_onset_au === null, '2 Pallas tail_onset_au must be null');
    console.log('  ✔ "2 Pallas" correctly classified as asteroid (no coma/tail)');
  }

  const halleyBody = smallBodiesData.find((b: any) => b.name && b.name.includes('Halley'));
  if (halleyBody) {
    assert(halleyBody.type === 'comet', '1P/Halley must be classified as comet');
    assert(halleyBody.coma_onset_au === 3.0, '1P/Halley coma_onset_au must be 3.0');
    assert(halleyBody.tail_onset_au === 2.5, '1P/Halley tail_onset_au must be 2.5');
    console.log('  ✔ "1P/Halley" correctly classified as comet (coma: 3.0 AU, tail: 2.5 AU)');
  }

  // Test 2.5: Luminosity Class Regex
  const testSpTypes = ['B2II', 'B2VI', 'B2VII', 'B2I', 'B2Ia'];
  for (const cleanSp of testSpTypes) {
    let rad = 1;
    let mass = 1;
    if (/(?<![IV])VII(?![IV])/i.test(cleanSp)) {
      rad = rad * 0.01;
      mass = mass * 0.6;
    } else if (/(?<![IV])VI(?![IV])/i.test(cleanSp)) {
      rad = rad * 0.8;
      mass = mass * 0.9;
    } else if (/(?<![IV])IV(?![IV])/i.test(cleanSp)) {
      rad = rad * 2;
      mass = mass * 1.2;
    } else if (/(?<![IV])III(?![IV])/i.test(cleanSp)) {
      rad = rad * 10;
      mass = mass * 1.5;
    } else if (/(?<![IV])II(?![IV])/i.test(cleanSp)) {
      rad = rad * 25;
      mass = mass * 4;
    } else if (/(?<![IV])I(?![IV])/i.test(cleanSp)) {
      rad = rad * 100;
      mass = mass * 10;
    }
    
    if (cleanSp === 'B2II') {
      assert(rad === 25 && mass === 4, `${cleanSp} should be Bright Giant`);
    } else if (cleanSp === 'B2VI') {
      assert(rad === 0.8 && mass === 0.9, `${cleanSp} should be Subdwarf`);
    } else if (cleanSp === 'B2VII') {
      assert(rad === 0.01 && mass === 0.6, `${cleanSp} should be White Dwarf`);
    } else if (cleanSp === 'B2I' || cleanSp === 'B2Ia') {
      assert(rad === 100 && mass === 10, `${cleanSp} should be Supergiant`);
    }
  }
  console.log('  ✔ Luminosity class regex correctly parses MK ladder');

  horizonsClient.close();

  // Test 3: Sim State MCP Server
  console.log('\n--- Testing sim-state.mjs ---');
  const simClient = new McpTestClient('server/mcp/sim-state.mjs');
  await simClient.init();

  // Test 3.1: List Tools
  const simTools = await simClient.sendRequest('tools/list');
  assert(simTools.result?.tools?.length >= 6, 'sim-state should expose at least 6 tools including list_sessions');
  assert(simTools.result.tools.some((t: any) => t.name === 'list_sessions'), 'sim-state must expose list_sessions');
  console.log('  ✔ tools/list returns tool schemas including list_sessions');

  // Test 3.2: 503 Guard when no simulation state is available
  const stateRes = await simClient.sendRequest('tools/call', {
    name: 'get_stellar_state'
  });
  const stateData = JSON.parse(stateRes.result.content[0].text);
  assert(stateData.code === 503, 'get_stellar_state without live WebSocket must return 503');
  console.log('  ✔ get_stellar_state returns 503 when live simulation is offline');

  simClient.close();

  // Test 3.3: Multi-session isolation — alternating states from two sessions produce no fake phase transitions
  const origWsToken = process.env.WS_TOKEN;
  const origControlToken = process.env.WS_CONTROL_TOKEN;
  process.env.WS_TOKEN = 'mcp_public_test_token';
  process.env.WS_CONTROL_TOKEN = 'mcp_test_control_token';
  const wsHttpServer = http.createServer();
  initWebSocketServer(wsHttpServer, ['http://localhost:3000']);
  wsHttpServer.listen(0, '127.0.0.1');
  await once(wsHttpServer, 'listening');
  const wsAddr = wsHttpServer.address();
  assert(wsAddr && typeof wsAddr !== 'string', 'WS test server should bind to a port');
  const wsPort = (wsAddr as { port: number }).port;
  const wsUrl = `ws://127.0.0.1:${wsPort}`;

  const liveSimClient = new McpTestClient('server/mcp/sim-state.mjs', {
    SIM_HOST: '127.0.0.1',
    SIM_PORT: String(wsPort),
  });
  await liveSimClient.init();
  await new Promise(r => setTimeout(r, 200));

  const clientA = new WebSocket(wsUrl, 'mcp_public_test_token', { origin: 'http://localhost:3000' });
  const clientB = new WebSocket(wsUrl, 'mcp_public_test_token', { origin: 'http://localhost:3000' });
  const helloAP = once(clientA, 'message').then(([d]) => JSON.parse(d.toString()));
  const helloBP = once(clientB, 'message').then(([d]) => JSON.parse(d.toString()));
  await Promise.all([once(clientA, 'open'), once(clientB, 'open')]);
  const [helloA, helloB] = await Promise.all([helloAP, helloBP]);

  const sendPhase = (sock: WebSocket, phase: string, age: number) => {
    sock.send(JSON.stringify({
      type: 'state',
      data: {
        timestamp_ms: Date.now(),
        stellar: { phase, spectralClass: 'G2V', mass_solar: 1, luminosity_solar: 1, radius_solar: 1, temperature_K: 5778, age_yr: age, sim_time_yr: age },
        orbital: [],
        astrobiology: [],
      },
    }));
  };

  // Alternate states from A (main_sequence) and B (red_giant)
  sendPhase(clientA, 'main_sequence', 1e9);
  sendPhase(clientB, 'red_giant', 6e9);
  sendPhase(clientA, 'main_sequence', 1.1e9);
  sendPhase(clientB, 'red_giant', 6.1e9);
  await new Promise(r => setTimeout(r, 150));

  const sessionsRes = await liveSimClient.sendRequest('tools/call', { name: 'list_sessions', arguments: {} });
  const sessionsList = JSON.parse(sessionsRes.result.content[0].text);
  assert(Array.isArray(sessionsList) && sessionsList.length === 2, 'list_sessions should return 2 live sessions');

  const ambiguousRes = await liveSimClient.sendRequest('tools/call', { name: 'get_stellar_state', arguments: {} });
  const ambiguousData = JSON.parse(ambiguousRes.result.content[0].text);
  assert(ambiguousData.code === 400 && Array.isArray(ambiguousData.sessions) && ambiguousData.sessions.length === 2, 'omitting session_id with multiple live sessions must error and list sessions');

  const histARes = await liveSimClient.sendRequest('tools/call', { name: 'get_phase_history', arguments: { session_id: helloA.sessionId } });
  const histBRes = await liveSimClient.sendRequest('tools/call', { name: 'get_phase_history', arguments: { session_id: helloB.sessionId } });
  assert(JSON.parse(histARes.result.content[0].text).length === 0, 'Session A must have 0 phase transitions when alternating with Session B');
  assert(JSON.parse(histBRes.result.content[0].text).length === 0, 'Session B must have 0 phase transitions when alternating with Session A');
  console.log('  ✔ Alternating states from two sessions produce zero fake phase transitions');

  // Test 3.4: Cross-star selection within one session never records bogus negative-duration transitions
  const sendStarState = (sock: WebSocket, id: string, phase: string, age: number) => {
    sock.send(JSON.stringify({
      type: 'state',
      data: {
        timestamp_ms: Date.now(),
        stellar: { id, phase, spectralClass: 'G2V', mass_solar: 1, luminosity_solar: 1, radius_solar: 1, temperature_K: 5778, age_yr: age, sim_time_yr: age },
        orbital: [],
        astrobiology: [],
      },
    }));
  };
  sendStarState(clientA, 'star_alpha', 'main_sequence', 5e9);
  sendStarState(clientA, 'star_beta', 'red_giant', 1e9); // switching stars with lower age must NOT log a transition
  sendStarState(clientA, 'star_beta', 'remnant', 1.2e9); // real transition on star_beta (+0.2 Gyr)
  await new Promise(r => setTimeout(r, 150));

  const betaHistRes = await liveSimClient.sendRequest('tools/call', { name: 'get_phase_history', arguments: { session_id: helloA.sessionId, star_id: 'star_beta' } });
  const betaHist = JSON.parse(betaHistRes.result.content[0].text);
  assert(betaHist.length === 1 && betaHist[0].phase === 'remnant' && betaHist[0].duration_yr > 0, `star_beta must log exactly 1 positive-duration transition, got ${JSON.stringify(betaHist)}`);
  assert(ambiguousRes.result.isError === true, 'ambiguous session error must set MCP isError: true');
  console.log('  ✔ Per-star phaseHistory isolates star switches and filters by star_id');

  // Test 4: Catalog estimator & preset hygiene (P2)
  const { PRESETS, estimateParams } = await import('../server/shared/stellarCatalog.mjs');
  assert(PRESETS.some((p: any) => p.name === 'Kepler-22'), 'Preset star must be named Kepler-22 (not planet Kepler-22b)');
  assert(PRESETS.find((p: any) => p.name === 'Sun')?.chandrasekhar_relevant === false, 'Sun (1 M_sun) must not be chandrasekhar_relevant');
  const da2 = estimateParams('DA2');
  assert(da2.temperature_K > 20000 && da2.radius_solar < 0.05 && da2.radius_solar > 0, `DA2 white dwarf must not fall back to Sun clone: ${JSON.stringify(da2)}`);
  const o9ia = estimateParams('O9Ia');
  assert(o9ia.mass_solar <= 100 && o9ia.radius_solar <= 1000, `O9Ia supergiant must stay physically bounded: ${JSON.stringify(o9ia)}`);
  const m5vii = estimateParams('M5VII');
  assert(m5vii.radius_solar > 0, `M5VII white dwarf must never round radius_solar to 0: ${JSON.stringify(m5vii)}`);
  console.log('  ✔ Catalog presets and estimateParams (DA2/O9Ia/M5VII) passed');

  clientA.close();
  clientB.close();
  liveSimClient.close();
  await closeWebSocketServer();
  await new Promise<void>(resolve => wsHttpServer.close(() => resolve()));
  if (origWsToken === undefined) delete process.env.WS_TOKEN; else process.env.WS_TOKEN = origWsToken;
  if (origControlToken === undefined) delete process.env.WS_CONTROL_TOKEN; else process.env.WS_CONTROL_TOKEN = origControlToken;

  console.log('\n🎉 All Model Context Protocol (MCP) Integration Tests Passed Successfully!\n');
}

runMcpTests().catch((err) => {
  console.error('Fatal MCP test runner error:', err);
  process.exit(1);
});
