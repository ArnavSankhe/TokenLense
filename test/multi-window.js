// Multi-window leader election (Stage 4 item 1): two activations sharing one
// globalStorage dir must elect a single leader — one ledger writer, one proxy —
// and the follower must mirror the leader's numbers from live.json without
// writing anything itself. Run: node test/multi-window.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const Module = require('module');
const os = require('os');
const path = require('path');
const { createMockUpstream } = require('./mock-upstream');

const UPSTREAM_PORT = 41993;
const PROXY_PORT = 41973;

// One shared config; both windows read it, both try to bind PROXY_PORT.
const configValues = {
  'proxy.port': PROXY_PORT,
  'proxy.defaultUpstream': `http://127.0.0.1:${UPSTREAM_PORT}`,
  'detect.duplicateWindowMs': 300000,
  'statusBar.warnThreshold': 100,
  'statusBar.errorThreshold': 100000,
  'transcripts.enabled': false, // drive waste through the proxy path only
};

// Each activation gets its own status bar item; we track them per window.
let currentSink = [];
const commands = new Map();
const vscodeStub = {
  window: {
    createOutputChannel: () => ({ appendLine: () => {}, dispose: () => {} }),
    createStatusBarItem: () => {
      const item = { text: '', tooltip: undefined, backgroundColor: undefined, command: undefined, show: () => {}, dispose: () => {} };
      currentSink.push(item);
      return item;
    },
    showWarningMessage: (msg) => {
      console.error('showWarningMessage:', msg);
      return Promise.resolve();
    },
    showInformationMessage: () => Promise.resolve(),
    showQuickPick: (items) => Promise.resolve(items[0]),
  },
  commands: {
    registerCommand: (id, fn) => {
      commands.set(id, fn);
      return { dispose: () => {} };
    },
  },
  workspace: {
    getConfiguration: () => ({ get: (key, def) => (key in configValues ? configValues[key] : def) }),
  },
  StatusBarAlignment: { Left: 1, Right: 2 },
  ThemeColor: class ThemeColor {
    constructor(id) {
      this.id = id;
    }
  },
  MarkdownString: class MarkdownString {
    constructor(value) {
      this.value = value;
    }
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.call(this, request, parent, isMain);
};

function request({ mock = 'ok', text }) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({ model: 'claude-mock', messages: [{ role: 'user', content: text }] });
    const req = http.request(
      { host: '127.0.0.1', port: PROXY_PORT, path: '/v1/messages', method: 'POST', headers: { 'x-mock': mock } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      }
    );
    req.on('error', () => resolve(null));
    req.end(payload);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(predicate, timeoutMs = 8000, stepMs = 150) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return false;
}

function ledgerLineCount(storageDir, date) {
  const file = path.join(storageDir, 'events', `${date}.jsonl`);
  if (!fs.existsSync(file)) return 0;
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).length;
}

function localDate() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

async function main() {
  const upstream = createMockUpstream();
  await new Promise((r) => upstream.listen(UPSTREAM_PORT, '127.0.0.1', r));

  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenlense-mw-'));
  const extension = require(path.join(__dirname, '..', 'dist', 'extension.js'));

  // Window A activates first → binds the port → leader.
  const ctxA = { subscriptions: [], globalStorageUri: { fsPath: storageDir } };
  currentSink = [];
  await extension.activate(ctxA);
  const leaderItem = currentSink[0];

  // Window B shares the same storage → port already held → follower.
  const ctxB = { subscriptions: [], globalStorageUri: { fsPath: storageDir } };
  currentSink = [];
  await extension.activate(ctxB);
  const followerItem = currentSink[0];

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

  await sleep(700);
  check('both windows show a status bar; both start at zero', () => {
    assert.ok(leaderItem && followerItem, 'two status bar items exist');
    assert.ok(leaderItem.text.includes('0 wasted today'), `leader: ${leaderItem.text}`);
    assert.ok(followerItem.text.includes('0 wasted today'), `follower: ${followerItem.text}`);
  });

  // One 429 through the (single) proxy → the leader records exactly one event.
  const status = await request({ mock: '429', text: 'rate limited once' });
  await waitUntil(() => !leaderItem.text.includes('0 wasted today'));
  check('exactly one proxy is listening and the leader captured the call', () => {
    assert.strictEqual(status, 429, `proxy returned ${status}`);
    assert.ok(!leaderItem.text.includes('0 wasted today'), `leader still zero: ${leaderItem.text}`);
  });

  check('ledger has a single entry — the follower never wrote', () => {
    assert.strictEqual(ledgerLineCount(storageDir, localDate()), 1);
  });

  const mirrored = await waitUntil(() => followerItem.text === leaderItem.text && !followerItem.text.includes('0 wasted today'));
  check('follower mirrors the leader from live.json', () => {
    assert.ok(mirrored, `follower: ${followerItem.text} vs leader: ${leaderItem.text}`);
  });

  // A third window cannot also claim leadership while the leader holds the port.
  const ctxC = { subscriptions: [], globalStorageUri: { fsPath: storageDir } };
  currentSink = [];
  await extension.activate(ctxC);
  await request({ mock: 'ok', text: 'another call' });
  await sleep(300);
  check('a duplicate call is still counted once (single writer)', () => {
    // 429 + ok = two request lines; no doubling from the two follower windows.
    assert.strictEqual(ledgerLineCount(storageDir, localDate()), 2);
  });

  for (const ctx of [ctxA, ctxB, ctxC]) for (const sub of ctx.subscriptions) sub.dispose?.();
  upstream.close();
  fs.rmSync(storageDir, { recursive: true, force: true });

  console.log(failures === 0 ? '\nAll multi-window election tests passed.' : `\n${failures} test(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
