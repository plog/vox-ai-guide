/**
 * The spend figures are only worth showing if they are right. Each case below is one way they
 * were wrong before: a reply counted three times, a month-old turn counted this week, a 1-hour
 * cache write priced as a 5-minute one, a helper nested one folder deeper left out.
 *
 * Runs against a throwaway Claude folder (CLAUDE_CONFIG_DIR), never the real one.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-usage-'));
process.env.CLAUDE_CONFIG_DIR = sandbox;

const { spendBreakdown, currentUsage, readTurns, chatTotalUsd } = require('../out/usage.js');
const { turnUsd, turnTokens, priceOf, setPriceOverrides, nextTurnInputUsd } = require('../out/pricing.js');
const { parseJsonc, countLines, readJsonState, splitRuleLines } = require('../out/paths.js');

const ws = path.join(sandbox, 'ws', 'my.app');
fs.mkdirSync(ws, { recursive: true });
const dir = path.join(sandbox, 'projects', ws.replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(path.join(dir, 's1', 'subagents', 'nested'), { recursive: true });

const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const rec = (id, model, usage, extra = {}) =>
  JSON.stringify({ timestamp: iso(now - 60_000), message: { id, model, role: 'assistant', usage }, ...extra });

const A = (out) => ({
  input_tokens: 10,
  cache_read_input_tokens: 1000,
  cache_creation_input_tokens: 2000,
  cache_creation: { ephemeral_1h_input_tokens: 2000, ephemeral_5m_input_tokens: 0 },
  output_tokens: out,
});

fs.writeFileSync(
  path.join(dir, 's1.jsonl'),
  [
    JSON.stringify({ slug: 'fake-chat', cwd: ws }),
    rec('msg_old', 'claude-opus-5-5', { input_tokens: 999_999, output_tokens: 1 }, { timestamp: iso(now - 10 * 86_400_000) }),
    rec('msg_A', 'claude-opus-5-5', A(1)),
    rec('msg_A', 'claude-opus-5-5', A(1)),
    rec('msg_A', 'claude-opus-5-5', A(50)),
    rec('msg_D', 'claude-opus-5-5', { input_tokens: 100 }, { isSidechain: true }),
    rec('msg_B', '<synthetic>', { input_tokens: 0, output_tokens: 0 }),
    '{"truncated',
  ].join('\n') + '\n',
);
fs.writeFileSync(
  path.join(dir, 's1', 'subagents', 'agent-1.jsonl'),
  rec('msg_E', 'claude-haiku-5-5', { input_tokens: 100, output_tokens: 10 }) + '\n',
);
fs.writeFileSync(
  path.join(dir, 's1', 'subagents', 'nested', 'agent-2.jsonl'),
  rec('msg_F', 'claude-sonnet-5-5', { input_tokens: 1000 }) + '\n',
);

try {
  // One reply written as three records is one reply.
  const { turns } = readTurns(path.join(dir, 's1.jsonl'));
  assert.strictEqual(turns.filter((t) => t.id === 'msg_A').length, 1, 'msg_A deduplicated');
  assert.strictEqual(turns.find((t) => t.id === 'msg_A').tokens.output, 50, 'last record of an id wins');
  assert.ok(!turns.some((t) => t.id === 'msg_B'), 'synthetic records ignored');

  // 1-hour writes cost twice the input rate, not 1.25×.
  const a = turnUsd(turnTokens(A(50)), 'claude-opus-5-5');
  assert.ok(Math.abs(a - (10 * 4 + 1000 * 0.2 + 2000 * 8 + 50 * 20) / 1e6) < 1e-12, `opus 5.5 turn: ${a}`);

  const s = spendBreakdown(ws, { days: 7 });
  assert.ok(s, 'breakdown found');
  const expected = a + (100 * 0.1 + 10 * 0.5) / 1e6 + (1000 * 2) / 1e6 + (100 * 4) / 1e6;
  assert.ok(Math.abs(s.usd - expected) < 1e-12, `period total ${s.usd} vs ${expected}`);
  assert.strictEqual(s.helperRuns, 2, 'nested helper transcript counted');
  assert.strictEqual(s.chats.length, 1);
  assert.deepStrictEqual(
    s.chats[0].helpers.map((h) => h.model).sort(),
    ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5'],
    'per-chat helper breakdown includes inline sidechain',
  );
  assert.ok(s.byDay.length >= 7 && s.byDay.length <= 9, `one row per day: ${s.byDay.length}`);
  assert.ok(Math.abs(s.byDay.reduce((n, d) => n + d.usd, 0) - s.usd) < 1e-12, 'days add up');
  // A chat's own total has no period cut: the 10-day-old turn counts, helpers too.
  const whole = chatTotalUsd(path.join(dir, 's1.jsonl'));
  const old = turnUsd(turnTokens({ input_tokens: 999_999, output_tokens: 1 }), 'claude-opus-5-5');
  assert.ok(whole.complete && Math.abs(whole.usd - (s.usd + old)) < 1e-9, `chat total ${whole.usd}`);
  const c = s.cache;
  assert.ok(Math.abs(c.readUsd + c.writeUsd + c.freshInputUsd + c.outputUsd - s.usd) < 1e-12, 'cache split adds up');

  // Status bar: the last record is a sidechain and a synthetic one — the chat's own context stands.
  const u = currentUsage(ws);
  assert.strictEqual(u.contextTokens, 3010, `context from the real last turn: ${u.contextTokens}`);
  assert.strictEqual(u.cacheTtl, '1h', 'cache lifetime read from the split');
  assert.ok(u.lastReplyAt && Math.abs(u.lastReplyAt.getTime() - (now - 60_000)) < 1000, 'reply time from the record');

  // Prices: date suffix and [1m] tag ignored; unknown models priced by family and flagged.
  assert.strictEqual(priceOf('claude-opus-5-5-20261101[1m]').guessed, false);
  assert.strictEqual(priceOf('claude-opus-9').guessed, true);
  assert.strictEqual(priceOf('claude-haiku-5-5').price.input, 0.1);
  const long = turnTokens({ input_tokens: 150_000 });
  assert.ok(Math.abs(turnUsd(long, 'claude-haiku-5-5') - 150_000 * 0.5 / 1e6) < 1e-12, 'haiku long-prompt rate');
  setPriceOverrides({ 'claude-opus-5-5': { input: 1, output: 2 }, bad: { input: 'x' } });
  assert.strictEqual(priceOf('claude-opus-5-5').price.input, 1, 'override applies');
  setPriceOverrides({});
  assert.ok(nextTurnInputUsd(100_000, 'claude-opus-5-5', false, '1h') > nextTurnInputUsd(100_000, 'claude-opus-5-5', true, '1h') * 10);

  // JSONC and line counts.
  assert.deepStrictEqual(parseJsonc('{ // c\n "a": "x//y", /* z */ "b": [1,2,], }'), { a: 'x//y', b: [1, 2] });
  const f = path.join(sandbox, 'bad.json');
  fs.writeFileSync(f, '{ nope');
  assert.strictEqual(readJsonState(f).state, 'unreadable');
  const rules = path.join(sandbox, 'rules');
  fs.mkdirSync(path.join(rules, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(rules, 'a.md'), 'one\ntwo\n');
  fs.writeFileSync(path.join(rules, 'sub', 'b.md'), 'three');
  assert.strictEqual(countLines(rules), 3, 'rules folder counted recursively, no phantom last line');

  // Rules with a `paths:` glob load on demand; without one, or with `**`, on every turn.
  fs.writeFileSync(path.join(rules, 'c.md'), '---\npaths:\n  - "src/**"\n---\nx\n');
  fs.writeFileSync(path.join(rules, 'd.md'), "---\npaths: '**'\n---\n");
  assert.deepStrictEqual(splitRuleLines(rules, 'paths'), { always: 3 + 3, conditional: 5 });
  assert.deepStrictEqual(splitRuleLines(rules, 'applyTo'), { always: 0, conditional: 11 });

  console.log('usage: all checks passed');
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}
