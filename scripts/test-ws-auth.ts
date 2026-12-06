import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import WebSocket from 'ws';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { initWebSocketServer, closeWebSocketServer } from '../src/simulation/SimStateSocket';

process.env.WS_TOKEN = 'public_test_token';
process.env.WS_CONTROL_TOKEN = 'private_test_token';
process.env.NODE_ENV = 'production';
const server = http.createServer();
initWebSocketServer(server, ['http://localhost:3000']);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert(address && typeof address !== 'string');
const url = `ws://127.0.0.1:${address.port}`;
const browserA = new WebSocket(url, 'public_test_token', { origin: 'http://localhost:3000' });
const browserB = new WebSocket(url, 'public_test_token', { origin: 'http://localhost:3000' });
const controller = new WebSocket(url, 'private_test_token');

const helloAPromise = once(browserA, 'message').then(([raw]) => JSON.parse(raw.toString()));
const helloBPromise = once(browserB, 'message').then(([raw]) => JSON.parse(raw.toString()));
await Promise.all([once(browserA, 'open'), once(browserB, 'open'), once(controller, 'open')]);
const [helloA, helloB] = await Promise.all([helloAPromise, helloBPromise]);
assert.equal(helloA.type, 'hello');
assert.equal(typeof helloA.sessionId, 'string');
assert.equal(helloB.type, 'hello');
assert.equal(typeof helloB.sessionId, 'string');
assert.notEqual(helloA.sessionId, helloB.sessionId);

const receivedA: any[] = [];
const receivedB: any[] = [];
const controllerReceived: any[] = [];
browserA.on('message', data => receivedA.push(JSON.parse(data.toString())));
browserB.on('message', data => receivedB.push(JSON.parse(data.toString())));
controller.on('message', data => controllerReceived.push(JSON.parse(data.toString())));

const makeState = (phase: string, age: number) => ({
  type: 'state',
  data: {
    timestamp_ms: Date.now(),
    stellar: { phase, spectralClass: 'G2V', mass_solar: 1, luminosity_solar: 1, radius_solar: 1, temperature_K: 5778, age_yr: age, sim_time_yr: age },
    orbital: [],
    astrobiology: [],
  },
});

// Browser A and B publish state: B must never receive A's state, controller receives both tagged with sessionId
const twoStatesOnController = new Promise<void>((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error('controller did not receive both states')), 2000);
  const check = () => {
    const stateMsgs = controllerReceived.filter(m => m.type === 'state');
    if (stateMsgs.length >= 2) {
      clearTimeout(timeout);
      controller.off('message', check);
      resolve();
    }
  };
  controller.on('message', check);
});
browserA.send(JSON.stringify(makeState('main_sequence', 1e9)));
browserB.send(JSON.stringify(makeState('red_giant', 5e9)));
await twoStatesOnController;
await new Promise(r => setTimeout(r, 80));

assert.equal(receivedA.filter(m => m.type === 'state').length, 0, 'Browser A must not receive Browser B state');
assert.equal(receivedB.filter(m => m.type === 'state').length, 0, 'Browser B must not receive Browser A state');
const stateMsgs = controllerReceived.filter(m => m.type === 'state');
assert.deepEqual(
  stateMsgs.map(m => ({ sessionId: m.sessionId, phase: m.data.stellar.phase })).sort((a, b) => a.phase.localeCompare(b.phase)),
  [
    { sessionId: helloA.sessionId, phase: 'main_sequence' },
    { sessionId: helloB.sessionId, phase: 'red_giant' },
  ]
);

// Browser cannot send control events; controller event without sessionId is dropped; targeted event reaches A only
browserA.send(JSON.stringify({ type: 'event', event: 'reset', sessionId: helloA.sessionId }));
controller.send(JSON.stringify({ type: 'event', event: 'reset' }));
controller.send(JSON.stringify({ type: 'event', event: 'reset', sessionId: 'unknown-session-id' }));
const eventOnA = new Promise<void>((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error('targeted control event not delivered to A')), 2000);
  const onMsg = () => {
    if (receivedA.some(m => m.type === 'event')) {
      clearTimeout(timeout);
      browserA.off('message', onMsg);
      resolve();
    }
  };
  browserA.on('message', onMsg);
});
controller.send(JSON.stringify({ type: 'event', event: 'advance_1gyr', sessionId: helloA.sessionId }));
await eventOnA;
await new Promise(r => setTimeout(r, 80));

assert.deepEqual(receivedA.filter(m => m.type === 'event').map(m => m.event), ['advance_1gyr']);
assert.deepEqual(receivedB.filter(m => m.type === 'event'), []);

// Closing browser B notifies controller with session_closed
const closedNotice = new Promise<any>((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error('session_closed not received')), 2000);
  const onMsg = (raw: WebSocket.RawData) => {
    const parsed = JSON.parse(raw.toString());
    if (parsed.type === 'session_closed') {
      clearTimeout(timeout);
      controller.off('message', onMsg);
      resolve(parsed);
    }
  };
  controller.on('message', onMsg);
});
browserB.close();
const closedMsg = await closedNotice;
assert.equal(closedMsg.sessionId, helloB.sessionId);

const mcp = spawn(process.execPath, ['server/mcp/sim-state.mjs'], {
  env: { ...process.env, SIM_HOST: '127.0.0.1', SIM_PORT: String(address.port) },
  stdio: ['pipe', 'pipe', 'pipe'],
});
const lines = readline.createInterface({ input: mcp.stdout });
const connected = new Promise<void>((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error('MCP WebSocket connection timed out')), 5000);
  mcp.on('exit', code => { clearTimeout(timeout); reject(new Error(`MCP server exited: ${code}`)); });
  mcp.stderr.on('data', data => {
    if (data.toString().includes('Connected to Simulation WebSocket')) { clearTimeout(timeout); resolve(); }
  });
});
const pending = new Map<number, (value: any) => void>();
lines.on('line', line => {
  const message = JSON.parse(line);
  if (typeof message.id === 'number') pending.get(message.id)?.(message);
});
function request(id: number, method: string, params: object): Promise<any> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`MCP ${method} timed out`)), 5000);
    pending.set(id, value => { clearTimeout(timeout); pending.delete(id); resolve(value); });
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
await request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
await connected;
// Publish one state from browserA so MCP registers the single live session
browserA.send(JSON.stringify(makeState('main_sequence', 1.1e9)));
await new Promise(r => setTimeout(r, 80));

const eventReceived = Promise.race([once(browserA, 'message'), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('MCP event timed out')), 5000))]);
const result = await request(2, 'tools/call', { name: 'trigger_simulation_event', arguments: { event: 'reset' } });
assert.equal(JSON.parse(result.result.content[0].text).success, true);
const [event] = await eventReceived;
assert.equal(JSON.parse(event.toString()).event, 'reset');
mcp.kill();
const rejected = new WebSocket(url, 'public_test_token');
const [, response] = await once(rejected, 'unexpected-response');
assert.equal((response as http.IncomingMessage).statusCode, 401);
rejected.on('error', () => {});
rejected.terminate();
browserA.close();
controller.close();
await closeWebSocketServer();
await new Promise<void>(resolve => server.close(() => resolve()));
console.log('WebSocket control authorization and session isolation passed');
