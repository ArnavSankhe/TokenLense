// TokenLense integration tests: scripted clients -> proxy -> mock upstream,
// through the full pipeline (classifier -> event log -> aggregates).
// Run: node test/run-tests.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const esbuild = require('esbuild');
const { createMockUpstream } = require('./mock-upstream');

const UPSTREAM_PORT = 41990;
const PROXY_PORT = 41980;
// Must match the mock's 'ok' response text (used for accept-continuation tests).
const MOCK_TEXT = 'Hello from mock. This response has surviving value.';

async function bundle() {
  const outfile = path.join(__dirname, '.build', 'entry.js');
  await esbuild.build({
    entryPoints: [path.join(__dirname, 'entry.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'silent',
  });
  return require(outfile);
}

function request({ mock = 'ok', messages, extra = {}, abortAfterMs }) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({ model: 'claude-mock', messages, ...extra });
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PROXY_PORT,
        path: '/v1/messages',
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
    req.on('close', () => resolve({ aborted: true }));
    if (typeof abortAfterMs === 'number') {
      setTimeout(() => req.destroy(), abortAfterMs);
    }
    req.end(payload);
  });
}

const user = (text) => [{ role: 'user', content: text }];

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
  const { startProxy, WasteClassifier, Aggregates, EventLog, Pipeline, localDate } = await bundle();
  const upstream = createMockUpstream();
  await new Promise((r) => upstream.listen(UPSTREAM_PORT, '127.0.0.1', r));

  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenlense-test-'));
  const eventLog = new EventLog(logDir);
  const aggregates = new Aggregates();
  const classifier = new WasteClassifier(300000);
  const pipeline = new Pipeline(classifier, eventLog, aggregates);

  const results = [];
  const proxy = await startProxy({
    port: PROXY_PORT,
    defaultUpstream: `http://127.0.0.1:${UPSTREAM_PORT}`,
    log: () => {},
    onFinish: (result) => {
      pipeline.handle(result);
      results.push(result);
    },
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
  const ev = (i) => results[i].event;

  // --- M1: capture ---

  const r1 = await request({ mock: 'ok', messages: user('plain success') });
  await waitFor(results, 1);
  check('non-stream 200 passes through, usage exact, no waste', () => {
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(ev(0).status, 'ok');
    assert.deepStrictEqual(ev(0).usage, { inFresh: 100, inCacheRead: 20, inCacheWrite: 10, out: 50, estimated: false });
    assert.strictEqual(ev(0).waste.category, 'none');
  });

  const r2 = await request({ mock: 'sse', messages: user('sse success') });
  await waitFor(results, 2);
  check('sse streams through, usage from message_start + message_delta', () => {
    assert.strictEqual(r2.status, 200);
    assert.ok(r2.data.includes('message_stop'));
    assert.strictEqual(ev(1).stream, true);
    assert.deepStrictEqual(ev(1).usage, { inFresh: 200, inCacheRead: 40, inCacheWrite: 0, out: 42, estimated: false });
    assert.strictEqual(ev(1).waste.category, 'none');
  });

  // --- M2: hard waste ---

  const r3 = await request({ mock: '429', messages: user('rate limited call') });
  await waitFor(results, 3);
  check('429 -> hard/proven http_429, estimated input wasted', () => {
    assert.strictEqual(r3.status, 429);
    const w = ev(2).waste;
    assert.strictEqual(w.category, 'hard');
    assert.strictEqual(w.certainty, 'proven');
    assert.strictEqual(w.reason, 'http_429');
    assert.ok(w.tokens > 0 && ev(2).usage.estimated);
  });

  await request({ mock: '500', messages: user('server error call') });
  await waitFor(results, 4);
  check('500 -> hard/proven http_500', () => {
    assert.strictEqual(ev(3).waste.reason, 'http_500');
    assert.strictEqual(ev(3).waste.certainty, 'proven');
  });

  await request({ mock: 'slow', messages: user('gave up waiting'), abortAfterMs: 150 });
  await waitFor(results, 5);
  check('pre-output abort -> discarded/inferred, input wasted', () => {
    const w = ev(4).waste;
    assert.strictEqual(ev(4).status, 'client_aborted');
    assert.strictEqual(w.category, 'discarded');
    assert.strictEqual(w.certainty, 'inferred');
    assert.strictEqual(w.reason, 'aborted_pre_output');
    assert.ok(w.tokens > 0);
  });

  await request({ mock: 'sse-die', messages: user('upstream died') });
  await waitFor(results, 6);
  check('upstream mid-stream death -> hard/proven, input wasted', () => {
    const w = ev(5).waste;
    assert.strictEqual(ev(5).status, 'network_error');
    assert.strictEqual(w.category, 'hard');
    assert.strictEqual(w.certainty, 'proven');
    assert.strictEqual(w.tokens, 240); // 200 fresh + 40 cache read from message_start
  });

  await request({ mock: 'sse', messages: user('cancelled midway'), abortAfterMs: 'first-byte' });
  await waitFor(results, 7);
  check('client mid-stream abort -> discarded/inferred, output-so-far only', () => {
    const w = ev(6).waste;
    assert.strictEqual(ev(6).status, 'client_aborted');
    assert.strictEqual(w.category, 'discarded');
    assert.strictEqual(w.reason, 'aborted_mid_stream');
    assert.strictEqual(w.tokens, ev(6).usage.out);
  });

  // --- M2: duplicates ---

  await request({ mock: 'ok', messages: user('double send') });
  await waitFor(results, 8);
  await request({ mock: 'ok', messages: user('double send') });
  await waitFor(results, 9);
  check('identical body after success -> duplicate, full usage wasted', () => {
    assert.strictEqual(ev(7).waste.category, 'none');
    const w = ev(8).waste;
    assert.strictEqual(w.category, 'hard');
    assert.strictEqual(w.certainty, 'proven');
    assert.strictEqual(w.reason, `duplicate_of:${ev(7).id}`);
    assert.strictEqual(w.tokens, 180); // 100+20+10+50
  });

  // --- M2: regeneration ---

  await request({ mock: 'ok', messages: user('regen me'), extra: { temperature: 0 } });
  await waitFor(results, 10);
  await request({ mock: 'ok', messages: user('regen me'), extra: { temperature: 1 } });
  await waitFor(results, 11);

  await request({ mock: 'ok', messages: user('accept me') });
  await waitFor(results, 12);
  await request({
    mock: 'ok',
    messages: [
      { role: 'user', content: 'accept me' },
      { role: 'assistant', content: MOCK_TEXT },
      { role: 'user', content: 'follow-up question' },
    ],
  });
  await waitFor(results, 13);

  await request({
    mock: 'ok',
    messages: [
      { role: 'user', content: 'edit base' },
      { role: 'assistant', content: MOCK_TEXT },
      { role: 'user', content: 'first wording' },
    ],
  });
  await waitFor(results, 14);
  await request({
    mock: 'ok',
    messages: [
      { role: 'user', content: 'edit base' },
      { role: 'assistant', content: MOCK_TEXT },
      { role: 'user', content: 'second wording' },
    ],
  });
  await waitFor(results, 15);

  await eventLog.flush();
  const replayed = [];
  await eventLog.replay(localDate(), (e) => replayed.push(e));
  const corrections = replayed.filter((e) => e.type === 'correction');

  check('regeneration (same convo, new params) -> prior output discarded', () => {
    const c = corrections.find((c) => c.targetId === ev(9).id);
    assert.ok(c, 'correction for regenerated request exists');
    assert.strictEqual(c.waste.category, 'discarded');
    assert.strictEqual(c.waste.certainty, 'inferred');
    assert.strictEqual(c.waste.tokens, 50);
    assert.strictEqual(c.waste.reason, `regenerated_by:${ev(10).id}`);
  });

  check('accepted continuation -> no correction', () => {
    assert.ok(!corrections.some((c) => c.targetId === ev(11).id));
  });

  check('edited last user turn -> prior output discarded', () => {
    const c = corrections.find((c) => c.targetId === ev(13).id);
    assert.ok(c, 'correction for edited-away request exists');
    assert.strictEqual(c.waste.tokens, 50);
    assert.strictEqual(c.waste.reason, `regenerated_by:${ev(14).id}`);
  });

  check('duplicate did not also regen-flag the original', () => {
    assert.ok(!corrections.some((c) => c.targetId === ev(7).id));
  });

  // --- M2: aggregates + replay parity ---

  check('aggregates split proven vs inferred and track reasons', () => {
    assert.ok(aggregates.wasted.proven > 0 && aggregates.wasted.inferred > 0);
    assert.ok(aggregates.totalTokens > aggregates.wastedTokens);
    const reasons = Object.keys(aggregates.wasted.byReason);
    assert.ok(reasons.includes('http_429') && reasons.includes('http_500'));
    assert.ok(reasons.includes('aborted_pre_output'));
    assert.ok(reasons.some((r) => r.startsWith('duplicate_of')));
    assert.ok(reasons.some((r) => r.startsWith('regenerated_by')));
    assert.ok(aggregates.topOffenders.length > 0);
  });

  check('replaying the JSONL rebuilds identical aggregates', () => {
    const rebuilt = new Aggregates();
    for (const e of replayed) rebuilt.apply(e);
    assert.strictEqual(rebuilt.totalTokens, aggregates.totalTokens);
    assert.strictEqual(rebuilt.wastedTokens, aggregates.wastedTokens);
    assert.deepStrictEqual(rebuilt.wasted, aggregates.wasted);
  });

  proxy.server.close();
  upstream.close();
  fs.rmSync(logDir, { recursive: true, force: true });

  console.log(failures === 0 ? '\nAll capture + waste-engine tests passed.' : `\n${failures} test(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
