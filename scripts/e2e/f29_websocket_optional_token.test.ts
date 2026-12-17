import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
