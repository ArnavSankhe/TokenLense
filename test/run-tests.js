// TokenLense integration tests: mock upstream <- proxy <- scripted clients.
// Bundles src (no vscode imports in proxy path) with esbuild, then asserts on
// emitted RequestEvents. Run: node test/run-tests.js
const assert = require('assert');
const http = require('http');
const path = require('path');
const esbuild = require('esbuild');
const { createMockUpstream } = require('./mock-upstream');

const UPSTREAM_PORT = 41990;
const PROXY_PORT = 41980;

async function bundle() {
  const outfile = path.join(__dirname, '.build', 'proxy.js');
  await esbuild.build({
    entryPoints: [path.join(__dirname, '..', 'src', 'proxy', 'server.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'silent',
  });
  return require(outfile);
}

function request({ pathName = '/v1/messages', mock = 'ok', body, abortAfterMs }) {
  return new Promise((resolve) => {
    const payload = JSON.stringify(
      body ?? {
        model: 'claude-mock',
        messages: [{ role: 'user', content: 'hi there' }],
      }
    );
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PROXY_PORT,
        path: pathName,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mock': mock },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => {
          data += c;
          if (abortAfterMs === 'first-byte') req.destroy();
        });
        res.on('end', () => resolve({ status: res.statusCode, data }));
        res.on('error', () => resolve({ aborted: true }));
      }
    );
    req.on('error', () => resolve({ aborted: true }));
    if (typeof abortAfterMs === 'number') {
      setTimeout(() => req.destroy(), abortAfterMs);
    }
    req.end(payload);
  });
}

function waitFor(events, count, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (events.length >= count) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - t0 > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`timeout: got ${events.length}/${count} events`));
      }
    }, 25);
  });
}

async function main() {
  const { startProxy } = await bundle();
  const upstream = createMockUpstream();
  await new Promise((r) => upstream.listen(UPSTREAM_PORT, '127.0.0.1', r));

  const events = [];
  const proxy = await startProxy({
    port: PROXY_PORT,
    defaultUpstream: `http://127.0.0.1:${UPSTREAM_PORT}`,
    log: () => {},
    onFinish: (result) => events.push(result),
  });

  let failures = 0;
  const check = (name, fn) => {
    try {
      fn();
      console.log(`  ok  ${name}`);
    } catch (e) {
      failures++;
      console.error(`FAIL  ${name}: ${e.message}`);
    }
  };

  // 1. non-stream success with exact usage
  const r1 = await request({ mock: 'ok' });
  await waitFor(events, 1);
  check('non-stream 200 passes through', () => assert.strictEqual(r1.status, 200));
  check('non-stream usage exact', () => {
    const e = events[0].event;
    assert.strictEqual(e.status, 'ok');
    assert.deepStrictEqual(e.usage, { inFresh: 100, inCacheRead: 20, inCacheWrite: 10, out: 50, estimated: false });
    assert.strictEqual(e.model, 'claude-mock');
    assert.ok(e.chain && e.chain.length === 1);
    assert.ok(e.responseTextHash);
  });

  // 2. SSE success with cumulative output usage
  const r2 = await request({ mock: 'sse' });
  await waitFor(events, 2);
  check('sse 200 streams through', () => {
    assert.strictEqual(r2.status, 200);
    assert.ok(r2.data.includes('message_stop'), 'client received full stream');
  });
  check('sse usage from message_start + message_delta', () => {
    const e = events[1].event;
    assert.strictEqual(e.status, 'ok');
    assert.strictEqual(e.stream, true);
    assert.deepStrictEqual(e.usage, { inFresh: 200, inCacheRead: 40, inCacheWrite: 0, out: 42, estimated: false });
  });

  // 3. 429 rate limit
  const r3 = await request({ mock: '429' });
  await waitFor(events, 3);
  check('429 passes through', () => assert.strictEqual(r3.status, 429));
  check('429 recorded as http_error with estimated input', () => {
    const e = events[2].event;
    assert.strictEqual(e.status, 'http_error');
    assert.strictEqual(e.httpStatus, 429);
    assert.ok(e.usage.estimated, 'usage should be estimated');
    assert.ok(e.usage.inFresh > 0, 'input estimate should be > 0');
  });

  // 4. 500 server error
  await request({ mock: '500' });
  await waitFor(events, 4);
  check('500 recorded as http_error', () => {
    assert.strictEqual(events[3].event.status, 'http_error');
    assert.strictEqual(events[3].event.httpStatus, 500);
  });

  // 5. client aborts before any output
  await request({ mock: 'slow', abortAfterMs: 150 });
  await waitFor(events, 5);
  check('pre-output abort recorded', () => {
    const { event: e, errorReason } = events[4];
    assert.strictEqual(e.status, 'client_aborted');
    assert.strictEqual(errorReason, 'aborted_pre_output');
  });

  // 6. upstream kills SSE socket mid-stream
  await request({ mock: 'sse-die' });
  await waitFor(events, 6);
  check('upstream mid-stream death recorded as network_error', () => {
    const e = events[5].event;
    assert.strictEqual(e.status, 'network_error');
    assert.ok(e.usage.inFresh === 200, 'message_start usage still captured');
  });

  // 7. client aborts SSE mid-stream
  await request({ mock: 'sse', abortAfterMs: 'first-byte' });
  await waitFor(events, 7);
  check('client mid-stream abort recorded', () => {
    const { event: e, errorReason } = events[6];
    assert.strictEqual(e.status, 'client_aborted');
    assert.notStrictEqual(errorReason, 'aborted_pre_output');
  });

  proxy.server.close();
  upstream.close();

  console.log(failures === 0 ? '\nAll M1 capture tests passed.' : `\n${failures} test(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
