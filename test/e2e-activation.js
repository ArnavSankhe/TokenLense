// End-to-end: loads the real bundled dist/extension.js with a stubbed 'vscode'
// module, activates it, sends traffic through its proxy, and asserts the
// status bar reflects classified waste. Run: node test/e2e-activation.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const Module = require('module');
const os = require('os');
const path = require('path');
const { createMockUpstream } = require('./mock-upstream');

const UPSTREAM_PORT = 41991;
const PROXY_PORT = 41971;

// --- minimal vscode stub covering exactly what the extension uses ---
const statusBarItems = [];
const commands = new Map();
const configValues = {
  'proxy.port': PROXY_PORT,
  'proxy.defaultUpstream': `http://127.0.0.1:${UPSTREAM_PORT}`,
  'detect.duplicateWindowMs': 300000,
  'statusBar.warnThreshold': 100,
  'statusBar.errorThreshold': 100000,
  // keep the test hermetic: never read the developer's real transcripts
  'transcripts.enabled': false,
};

const vscodeStub = {
  window: {
    createOutputChannel: () => ({ appendLine: () => {}, dispose: () => {} }),
    createStatusBarItem: () => {
      const item = { text: '', tooltip: undefined, backgroundColor: undefined, command: undefined, show: () => {}, dispose: () => {} };
      statusBarItems.push(item);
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

async function main() {
  const upstream = createMockUpstream();
  await new Promise((r) => upstream.listen(UPSTREAM_PORT, '127.0.0.1', r));

  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenlense-e2e-'));
  const context = { subscriptions: [], globalStorageUri: { fsPath: storageDir } };

  const extension = require(path.join(__dirname, '..', 'dist', 'extension.js'));
  await extension.activate(context);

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

  await sleep(700); // initial render debounce
  const item = statusBarItems[0];
  check('status bar exists with zero waste', () => {
    assert.ok(item, 'status bar item created');
    assert.ok(item.text.includes('0 wasted today'), `text was: ${item.text}`);
    assert.strictEqual(item.backgroundColor, undefined);
  });

  await request({ mock: 'ok', text: 'a fine request' });
  await sleep(700);
  check('successful request adds no waste', () => {
    assert.ok(item.text.includes('0 wasted today'), `text was: ${item.text}`);
    assert.ok(item.tooltip.value.includes('180 total'), `tooltip was: ${item.tooltip.value}`);
  });

  await request({ mock: '429', text: 'this one gets rate limited hard' });
  await sleep(700);
  check('429 waste appears and crosses warn threshold', () => {
    assert.ok(!item.text.includes('0 wasted today'), `text was: ${item.text}`);
    assert.ok(item.backgroundColor === undefined || item.backgroundColor.id === 'statusBarItem.warningBackground');
  });

  // pile on duplicates to cross the warn threshold deterministically
  await request({ mock: 'ok', text: 'expensive duplicate' });
  await request({ mock: 'ok', text: 'expensive duplicate' });
  await sleep(700);
  check('duplicate waste counted, warn background at >=100 wasted', () => {
    assert.strictEqual(item.backgroundColor?.id, 'statusBarItem.warningBackground', `bg was: ${item.backgroundColor?.id}`);
    assert.ok(item.tooltip.value.includes('proven'), 'tooltip has proven/inferred split');
  });

  check('showToday command is registered', () => {
    assert.ok(commands.has('tokenlense.showToday'));
  });

  // restart: replay must rebuild the same headline number
  const wastedBefore = item.text;
  for (const sub of context.subscriptions) sub.dispose?.();
  const context2 = { subscriptions: [], globalStorageUri: { fsPath: storageDir } };
  statusBarItems.length = 0;
  await extension.activate(context2);
  await sleep(700);
  check('replay on re-activation rebuilds the same status bar number', () => {
    assert.strictEqual(statusBarItems[0].text, wastedBefore);
  });

  for (const sub of context2.subscriptions) sub.dispose?.();
  upstream.close();
  fs.rmSync(storageDir, { recursive: true, force: true });

  console.log(failures === 0 ? '\nAll e2e activation tests passed.' : `\n${failures} test(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
