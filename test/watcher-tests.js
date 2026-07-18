// Transcript watcher/parser tests: synthetic Claude Code session transcripts
// tailed through the full pipeline. Run: node test/watcher-tests.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const esbuild = require('esbuild');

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

const now = () => new Date().toISOString();
const aLine = (uuid, parentUuid, msgId, out) =>
  JSON.stringify({
    type: 'assistant',
    uuid,
    parentUuid,
    sessionId: 's1',
    timestamp: now(),
    message: {
      id: msgId,
      model: 'claude-mock',
      role: 'assistant',
      usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens: out },
    },
  });
const uLine = (uuid, parentUuid, text) =>
  JSON.stringify({
    type: 'user',
    uuid,
    parentUuid,
    sessionId: 's1',
    timestamp: now(),
    message: { role: 'user', content: [{ type: 'text', text }] },
  });
const attLine = (uuid, parentUuid) =>
  JSON.stringify({ type: 'attachment', uuid, parentUuid, sessionId: 's1', timestamp: now(), attachment: {} });

async function main() {
  const { TranscriptParser, TranscriptWatcher, WasteClassifier, Aggregates, EventLog, Pipeline, localDate } =
    await bundle();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenlense-watch-'));
  const projectsDir = path.join(tmp, 'projects', '-home-someone-proj');
  fs.mkdirSync(projectsDir, { recursive: true });
  const sessionFile = path.join(projectsDir, 'session-1.jsonl');
  const logDir = path.join(tmp, 'events');

  const eventLog = new EventLog(logDir);
  const aggregates = new Aggregates();
  const pipeline = new Pipeline(new WasteClassifier(300000), eventLog, aggregates);
  const parser = new TranscriptParser(pipeline);
  const watcher = new TranscriptWatcher({
    dir: path.join(tmp, 'projects'),
    pollMs: 3600000, // scans driven manually
    onLine: (line) => parser.parseLine(line),
    log: () => {},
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

  // 1. one API call split into two lines with the same message id → counted once
  fs.writeFileSync(sessionFile, [uLine('u1', null, 'hello'), aLine('a1', 'u1', 'msg_1', 50), aLine('a2', 'a1', 'msg_1', 50)].join('\n') + '\n');
  await watcher.scan();
  check('duplicate message.id lines counted once', () => {
    assert.strictEqual(aggregates.totalTokens, 65); // 10 + 5 + 50, once
    assert.strictEqual(aggregates.wastedTokens, 0);
  });

  // 2. incremental append: interrupt through an attachment chain
  fs.appendFileSync(
    sessionFile,
    [
      uLine('u2', 'a2', 'next question'),
      aLine('a3', 'u2', 'msg_2', 30),
      attLine('att1', 'a3'),
      uLine('u3', 'att1', '[Request interrupted by user]'),
    ].join('\n') + '\n'
  );
  await watcher.scan();
  check('appended bytes tailed incrementally; interrupt flags assistant output', () => {
    assert.strictEqual(aggregates.totalTokens, 65 + 45);
    assert.strictEqual(aggregates.wastedTokens, 30);
    assert.strictEqual(aggregates.wasted.inferred, 30);
    assert.deepStrictEqual(Object.keys(aggregates.wasted.byReason), ['interrupted']);
  });

  // 3. branch: user continues, then edits that turn → abandoned branch's reply discarded
  fs.appendFileSync(
    sessionFile,
    [uLine('u4', 'a3', 'question one'), aLine('a4', 'u4', 'msg_3', 70)].join('\n') + '\n'
  );
  await watcher.scan();
  fs.appendFileSync(sessionFile, uLine('u5', 'a3', 'question one EDITED') + '\n');
  await watcher.scan();
  check('edited turn creates branch; abandoned reply flagged regenerated_by_branch', () => {
    assert.strictEqual(aggregates.wastedTokens, 30 + 70);
    assert.strictEqual(aggregates.wasted.byReason['regenerated_by_branch'], 70);
  });

  // 4. re-scan of unchanged files is a no-op
  await watcher.scan();
  check('re-scan without new bytes changes nothing', () => {
    assert.strictEqual(aggregates.totalTokens, 65 + 45 + 85);
    assert.strictEqual(aggregates.wastedTokens, 100);
  });

  // 5. cross-source dedup: proxy already saw this call
  pipeline.handle({
    event: {
      v: 1, type: 'request', id: 'proxyevent001', ts: Date.now(), durationMs: 10,
      upstream: 'http://up', path: '/v1/messages', model: 'claude-mock', stream: false,
      httpStatus: 200, status: 'ok', bodyHash: 'deadbeef',
      usage: { inFresh: 10, inCacheRead: 5, inCacheWrite: 0, out: 40, estimated: false },
      waste: { category: 'none', tokens: 0 }, source: 'proxy', providerMsgId: 'msg_cross',
    },
  });
  const beforeCross = aggregates.totalTokens;
  fs.appendFileSync(sessionFile, aLine('a5', 'u5', 'msg_cross', 40) + '\n');
  await watcher.scan();
  check('transcript line for a proxy-captured call is deduped', () => {
    assert.strictEqual(aggregates.totalTokens, beforeCross);
  });

  // 6. restart: seed a fresh pipeline from the log, re-scan transcripts from zero
  await eventLog.flush();
  const aggregates2 = new Aggregates();
  const pipeline2 = new Pipeline(new WasteClassifier(300000), eventLog, aggregates2);
  await eventLog.replay(localDate(), (e) => pipeline2.seed(e));
  const parser2 = new TranscriptParser(pipeline2);
  const watcher2 = new TranscriptWatcher({
    dir: path.join(tmp, 'projects'),
    pollMs: 3600000,
    onLine: (line) => parser2.parseLine(line),
    log: () => {},
  });
  await watcher2.scan();
  await eventLog.flush();
  check('restart replay + full re-scan does not double count', () => {
    assert.strictEqual(aggregates2.totalTokens, aggregates.totalTokens);
    assert.strictEqual(aggregates2.wastedTokens, aggregates.wastedTokens);
    assert.deepStrictEqual(aggregates2.wasted, aggregates.wasted);
  });

  // 7. malformed lines are ignored
  fs.appendFileSync(sessionFile, 'not json at all\n{"type":"queue-operation"}\n');
  await watcher2.scan();
  check('malformed and non-message lines ignored', () => {
    assert.strictEqual(aggregates2.totalTokens, aggregates.totalTokens);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failures === 0 ? '\nAll transcript watcher tests passed.' : `\n${failures} test(s) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
