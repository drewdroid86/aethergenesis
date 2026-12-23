import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import WebSocket from 'ws';
import {
    nextReconnectDelayMs,
    resolveWebSocketToken,
    WS_INITIAL_RECONNECT_DELAY_MS,
    WS_MAX_RECONNECT_DELAY_MS,
    WS_MAX_RECONNECT_FAILURES,
    WS_OFFLINE_MESSAGE,
} from '../../src/utils/hooks/useWebSocket.ts';
import { buildAllowedOrigins, isOriginAllowed, normalizeOrigin } from '../../src/utils/security.ts';

test('F29-1: resolveWebSocketToken returns null in production when VITE_WS_TOKEN is missing or blank', () => {
    for (const missing of [undefined, null, '', '   ']) {
        assert.strictEqual(
            resolveWebSocketToken(missing, false),
            null,
            `expected null in production for token=${JSON.stringify(missing)}`
        );
    }
});

test('F29-2: resolveWebSocketToken throws in development when VITE_WS_TOKEN is missing or blank', () => {
    const origError = console.error;
    console.error = () => {};
    try {
        for (const missing of [undefined, null, '', '   ']) {
            assert.throws(
                () => resolveWebSocketToken(missing, true),
                /VITE_WS_TOKEN must be configured in \.env for development/,
                `expected dev error for token=${JSON.stringify(missing)}`
            );
        }
    } finally {
        console.error = origError;
    }
});

test('F29-3: resolveWebSocketToken returns trimmed token when configured', () => {
    assert.strictEqual(resolveWebSocketToken('secret_token', false), 'secret_token');
    assert.strictEqual(resolveWebSocketToken('  secret_token  ', true), 'secret_token');
});

test('F29-4: useWebSocket returns early before connect() when wsToken is null', () => {
    const src = fs.readFileSync('src/utils/hooks/useWebSocket.ts', 'utf8');
    const tokenIdx = src.indexOf('const wsToken = resolveWebSocketToken(');
    const guardIdx = src.indexOf('if (!wsToken) {');
    const connectIdx = src.indexOf('const connect = () => {');
    assert.ok(tokenIdx !== -1, 'useWebSocket must resolve wsToken via resolveWebSocketToken');
    assert.ok(guardIdx > tokenIdx && guardIdx < connectIdx, 'null token guard must precede connect() definition');
    const guardBlock = src.slice(guardIdx, connectIdx);
    assert.ok(guardBlock.includes('wsRef.current = null;'), 'guard must keep wsRef.current null');
    assert.ok(guardBlock.includes('return;'), 'guard must return early before new WebSocket is called');
});

test('F29-5: buildAllowedOrigins allows Render RENDER_EXTERNAL_URL and normalizes trailing slashes', () => {
    assert.strictEqual(normalizeOrigin('https://aethergenesis.onrender.com/'), 'https://aethergenesis.onrender.com');
    assert.strictEqual(normalizeOrigin('not-a-url'), null);
    assert.strictEqual(normalizeOrigin('javascript:alert(1)'), null);

    const renderOnly = buildAllowedOrigins({
        RENDER_EXTERNAL_URL: 'https://aethergenesis.onrender.com/',
    });
    assert.ok(
        isOriginAllowed('https://aethergenesis.onrender.com', renderOnly, false),
        'production origin check must allow RENDER_EXTERNAL_URL even when APP_URL is unset'
    );
    assert.ok(
        !isOriginAllowed('https://evil.example.com', renderOnly, false),
        'production origin check must still reject unrelated origins'
    );

    const deduped = buildAllowedOrigins({
        ALLOWED_ORIGINS: 'https://aethergenesis.onrender.com/, https://custom.example.com/path',
        APP_URL: 'https://aethergenesis.onrender.com',
        RENDER_EXTERNAL_URL: 'https://aethergenesis.onrender.com',
    });
    assert.deepStrictEqual(deduped, [
        'https://aethergenesis.onrender.com',
        'https://custom.example.com',
    ]);
});

test('F29-6: nextReconnectDelayMs backs off 1s, 2s, 4s... capped at 60s and stops after 5 failures', () => {
    assert.strictEqual(WS_INITIAL_RECONNECT_DELAY_MS, 1000);
    assert.strictEqual(WS_MAX_RECONNECT_DELAY_MS, 60000);
    assert.strictEqual(WS_MAX_RECONNECT_FAILURES, 5);
    assert.strictEqual(WS_OFFLINE_MESSAGE, 'WS unavailable — running offline');

    assert.strictEqual(nextReconnectDelayMs(1), 1000);
    assert.strictEqual(nextReconnectDelayMs(2), 2000);
    assert.strictEqual(nextReconnectDelayMs(3), 4000);
    assert.strictEqual(nextReconnectDelayMs(4), 8000);
    assert.strictEqual(nextReconnectDelayMs(5), null);
    assert.strictEqual(nextReconnectDelayMs(6), null);

    // Cap check for higher custom failure limits (2^6 * 1000 = 64000 -> capped at 60000)
    assert.strictEqual(nextReconnectDelayMs(7, 10), 60000);
    assert.strictEqual(nextReconnectDelayMs(9, 10), 60000);

    const src = fs.readFileSync('src/utils/hooks/useWebSocket.ts', 'utf8');
    assert.ok(src.includes('nextReconnectDelayMs(consecutiveFailures)'), 'onclose must use nextReconnectDelayMs');
    assert.ok(src.includes('console.warn(WS_OFFLINE_MESSAGE)'), 'must log offline message once on cutoff');
    assert.ok(src.includes('isOffline = true;'), 'must latch offline state so retries stop');
});

test('F29-7: buildAllowedOrigins excludes localhost defaults in production and preserves them in dev', () => {
    const prodRender = buildAllowedOrigins({
        NODE_ENV: 'production',
        RENDER_EXTERNAL_URL: 'https://aethergenesis.onrender.com/',
    });
    assert.deepStrictEqual(prodRender, ['https://aethergenesis.onrender.com']);
    assert.strictEqual(
        isOriginAllowed('http://localhost:3000', prodRender, false),
        false,
        'production allowlist must reject http://localhost:3000 when ALLOWED_ORIGINS is unset'
    );
    assert.strictEqual(
        isOriginAllowed('http://localhost:5173', prodRender, false),
        false,
        'production allowlist must reject http://localhost:5173 when ALLOWED_ORIGINS is unset'
    );

    const prodEmpty = buildAllowedOrigins({ NODE_ENV: 'production' });
    assert.deepStrictEqual(prodEmpty, [], 'production with no configured origins must fail closed');

    const devDefaults = buildAllowedOrigins({ NODE_ENV: 'development' });
    assert.deepStrictEqual(devDefaults, ['http://localhost:3000', 'http://localhost:5173']);
});

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            srv.close((err) => (err ? reject(err) : resolve(port)));
        });
    });
}

async function stopChild(child: ChildProcess | null): Promise<void> {
    if (!child?.pid || child.exitCode !== null) return;
    child.kill('SIGTERM');
    const exited = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 1500);
        child.once('exit', () => {
            clearTimeout(timer);
            resolve(true);
        });
    });
    if (!exited && child.pid) {
        try {
            process.kill(child.pid, 'SIGKILL');
        } catch {
            // already exited
        }
    }
}

test('F29-8: production server excludes localhost from CORS, CSP connect-src, and WebSocket upgrades', { timeout: 30_000 }, async () => {
    const port = await freePort();
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const logs: string[] = [];
    const child = spawn('node', ['--import', 'tsx', 'server.ts'], {
        cwd: repoRoot,
        env: {
            ...process.env,
            PORT: String(port),
            NODE_ENV: 'production',
            WS_TOKEN: 'prod_origin_test_token',
            RENDER_EXTERNAL_URL: 'https://aethergenesis.onrender.com/',
            ALLOWED_ORIGINS: '',
            APP_URL: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk) => logs.push(String(chunk)));
    child.stderr?.on('data', (chunk) => logs.push(String(chunk)));

    const base = `http://127.0.0.1:${port}`;
    try {
        let ready = false;
        for (let i = 0; i < 40; i++) {
            try {
                const health = await fetch(`${base}/health`);
                if (health.status === 200) {
                    ready = true;
                    break;
                }
            } catch {
                // server still booting
            }
            await new Promise((r) => setTimeout(r, 250));
        }
        assert.ok(ready, `production test server did not start\n${logs.join('')}`);

        const localRes = await fetch(`${base}/health`, {
            headers: { Origin: 'http://localhost:3000' },
        });
        assert.strictEqual(localRes.status, 200);
        assert.strictEqual(
            localRes.headers.get('access-control-allow-origin'),
            null,
            'production CORS must not allow http://localhost:3000'
        );
        const csp = localRes.headers.get('content-security-policy') || '';
        assert.ok(csp.includes('wss://aethergenesis.onrender.com'), `production CSP must allow Render wss origin, got: ${csp}`);
        assert.ok(!csp.includes('localhost'), `production CSP must not include localhost, got: ${csp}`);

        const prodRes = await fetch(`${base}/health`, {
            headers: { Origin: 'https://aethergenesis.onrender.com' },
        });
        assert.strictEqual(
            prodRes.headers.get('access-control-allow-origin'),
            'https://aethergenesis.onrender.com',
            'production CORS must allow RENDER_EXTERNAL_URL'
        );

        const wsRejected = await new Promise<boolean>((resolve) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}`, 'prod_origin_test_token', {
                origin: 'http://localhost:3000',
            });
            ws.once('open', () => {
                ws.close();
                resolve(false);
            });
            ws.once('unexpected-response', (_req, res) => {
                resolve(res.statusCode === 403);
            });
            ws.once('error', () => {
                // handled by unexpected-response
            });
        });
        assert.strictEqual(wsRejected, true, 'production WS must reject http://localhost:3000 with HTTP 403');

        const wsAccepted = await new Promise<boolean>((resolve) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}`, 'prod_origin_test_token', {
                origin: 'https://aethergenesis.onrender.com',
            });
            ws.once('open', () => {
                ws.close();
                resolve(true);
            });
            ws.once('error', () => resolve(false));
        });
        assert.strictEqual(wsAccepted, true, 'production WS must accept RENDER_EXTERNAL_URL');
    } finally {
        await stopChild(child);
    }
});
