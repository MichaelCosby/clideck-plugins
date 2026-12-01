'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { activate, createCompactor, parseLimit, formatTokens } = require('../server');

const MIN = 60 * 1000;
const usage = (usedTokens, updatedAt, percent = Math.round(usedTokens / 10000)) => ({ usedTokens, windowTokens: 1e6, percent, estimated: false, updatedAt });

test('limits parse from what a person types', () => {
  assert.equal(parseLimit('250k'), 250000);
  assert.equal(parseLimit('1.2M'), 1200000);
  assert.equal(parseLimit('300,000'), 300000);
  assert.equal(parseLimit('on'), 'default');
  assert.equal(parseLimit('off'), 'off');
  for (const bad of ['', 'lots', '5k', '3m', '-1k']) assert.equal(parseLimit(bad), null, bad);
  assert.equal(formatTokens(250000), '250K');
  assert.equal(formatTokens(1500000), '1.5M');
});

test('a session is due only when it is on, idle long enough, and over the limit', () => {
  let now = 0;
  const choices = new Map([['a', 'default'], ['b', 100000]]);
  const c = createCompactor({ settings: () => ({ tokenLimit: 250000, percentLimit: 0, idleMs: 5 * MIN }), choices, now: () => now });
  c.noteStatus({ sessionId: 'a', state: 'idle', contextUsage: usage(260000, 0) });
  c.noteStatus({ sessionId: 'b', state: 'idle', contextUsage: usage(120000, 0) });
  c.noteStatus({ sessionId: 'off', state: 'idle', contextUsage: usage(900000, 0) });
  now = 4 * MIN;
  assert.deepEqual(c.due(), [], 'not idle long enough');
  now = 5 * MIN;
  assert.deepEqual(c.due().sort(), ['a', 'b'], 'over the default and its own limit; the session that is off is ignored');

  c.noteStatus({ sessionId: 'a', state: 'working' });
  c.noteStatus({ sessionId: 'a', state: 'idle' });
  assert.deepEqual(c.due(), ['b'], 'working restarts the idle clock');
});

test('after compacting, a session waits for a fresh reading under the limit; one still over pauses it', () => {
  let now = 10 * MIN;
  const choices = new Map([['a', 'default']]);
  const c = createCompactor({ settings: () => ({ tokenLimit: 250000, percentLimit: 0, idleMs: 5 * MIN }), choices, now: () => now });
  c.noteStatus({ sessionId: 'a', state: 'idle', contextUsage: usage(300000, 1) });
  now += 5 * MIN; assert.deepEqual(c.due(), ['a']);
  c.fired('a');
  now += 10 * MIN; assert.deepEqual(c.due(), [], 'latched');
  c.noteStatus({ sessionId: 'a', contextUsage: null });
  c.noteStatus({ sessionId: 'a', contextUsage: usage(300000, 1) });
  assert.deepEqual(c.due(), [], 'an old reading (from before the compaction) does not count');
  c.noteStatus({ sessionId: 'a', state: 'working' });
  c.noteStatus({ sessionId: 'a', state: 'idle', contextUsage: usage(40000, now) });
  now += 5 * MIN;
  c.noteStatus({ sessionId: 'a', contextUsage: usage(260000, now) });
  now += 5 * MIN;
  assert.deepEqual(c.due(), ['a'], 'unlatched by the small fresh reading, due again once it grows back');

  c.fired('a');
  now += MIN;
  assert.equal(c.noteStatus({ sessionId: 'a', contextUsage: usage(280000, now) }), 'stuck', 'a fresh reading still over the limit is reported once');
  assert.equal(c.noteStatus({ sessionId: 'a', contextUsage: usage(281000, now + 1) }), '');
  now += 10 * MIN; assert.deepEqual(c.due(), [], 'and it does not compact again by itself');
  c.rearm('a'); assert.deepEqual(c.due(), ['a'], 'choosing a limit again re-arms it');
});

test('the percent limit applies on top of the token limit', () => {
  let now = 0;
  const c = createCompactor({ settings: () => ({ tokenLimit: 900000, percentLimit: 20, idleMs: MIN }), choices: new Map([['a', 'default']]), now: () => now });
  c.noteStatus({ sessionId: 'a', state: 'idle', contextUsage: usage(210000, 0, 21) });
  now = MIN; assert.deepEqual(c.due(), ['a']);
});

function fakeApi(t, { settings = {}, sessions = [] } = {}) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'idle-compact-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const values = { 'token-limit': 250000, 'percent-limit': 0, 'idle-minutes': 5, focus: '', 'show-badge': true, toast: true, ...settings };
  const handlers = {}, commands = {}, clientHandlers = {}, sentToClients = [], badges = new Map(), prompts = [], toasts = [];
  const snapshots = new Map(sessions.map((s) => [s.sessionId, { provider: 'claude-code', live: true, status: 'idle', draftPending: false, ...s }]));
  let refuse = null;
  const api = {
    dataDir, log() {},
    getSetting: (key) => values[key],
    onSettingsChange() {}, onShutdown() {}, refreshActions() {},
    getSessions: async () => [...snapshots.values()],
    getSession: async (id) => snapshots.get(id) || null,
    onEvent: (type, fn) => { handlers[type] = fn; },
    registerCommand: (name, fn) => { commands[name] = fn; },
    onClientMessage: (event, fn) => { clientHandlers[event] = fn; },
    sendToClients: (event, data) => sentToClients.push({ event, data }),
    setSessionBadge: (id, b) => { if (b) badges.set(id, b); else badges.delete(id); },
    toast: (kind, o) => toasts.push({ kind, ...o }),
    sendPrompt: async (id, text) => { if (refuse) throw new Error(refuse); prompts.push({ id, text }); return true; },
  };
  const fromClient = (event, data) => new Promise((resolve) => clientHandlers[event](data, { requestId: 'r', reply: (e, d) => { resolve({ event: e, data: d }); return true; } }));
  return { api, dataDir, handlers, commands, fromClient, sentToClients, badges, prompts, toasts, snapshots, refuse: (r) => { refuse = r; } };
}

test('end to end: the menu turns it on, an idle session over the limit gets /compact once', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1e9 });
  const f = fakeApi(t, { settings: { focus: 'keep the open TODOs' }, sessions: [{ sessionId: 's1', name: 'loop' }] });
  await activate(f.api);
  assert.deepEqual((await f.fromClient('get-state')).data, { choices: {}, defaultLimit: 250000 });
  const reply = await f.fromClient('set', { sessionId: 's1', limit: '250000' });
  assert.deepEqual(reply.data, { ok: true, text: 'loop: Idle compact at 250K tokens.' });
  assert.deepEqual(f.sentToClients.at(-1), { event: 'state', data: { choices: { s1: 250000 }, defaultLimit: 250000 } }, 'every browser learns the new limit');
  assert.equal(f.badges.get('s1').label, 'Compact ≥250K');
  assert.deepEqual(JSON.parse(fs.readFileSync(join(f.dataDir, 'sessions.json'), 'utf8')), { s1: 250000 }, 'the choice persists');

  f.handlers.status({ sessionId: 's1', state: 'idle', contextUsage: usage(320000, Date.now()) });
  t.mock.timers.tick(4 * MIN); await new Promise(setImmediate);
  assert.deepEqual(f.prompts, [], 'not yet');
  t.mock.timers.tick(MIN + 30000); await new Promise(setImmediate);
  assert.deepEqual(f.prompts, [{ id: 's1', text: '/compact keep the open TODOs' }]);
  t.mock.timers.tick(30 * MIN); await new Promise(setImmediate);
  assert.equal(f.prompts.length, 1, 'once');
  const log = fs.readFileSync(join(f.dataDir, 'compactions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log[0].tokensBefore, 320000);
});

test('unsent text or a refused prompt holds it off without latching', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1e9 });
  const f = fakeApi(t, { sessions: [{ sessionId: 's1', name: 'loop' }] });
  await activate(f.api);
  f.commands.set({ args: ['150k'], sessionId: 's1' }).then(() => {});
  await new Promise(setImmediate);
  f.handlers.status({ sessionId: 's1', state: 'idle', contextUsage: usage(200000, Date.now()) });
  f.snapshots.get('s1').draftPending = true;
  t.mock.timers.tick(6 * MIN); await new Promise(setImmediate);
  assert.deepEqual(f.prompts, [], 'a draft in the prompt: nothing sent');
  f.snapshots.get('s1').draftPending = false;
  f.refuse('Session is unavailable (user_typing).');
  t.mock.timers.tick(6 * MIN); await new Promise(setImmediate);
  assert.deepEqual(f.prompts, [], 'refused');
  f.refuse(null);
  t.mock.timers.tick(6 * MIN); await new Promise(setImmediate);
  assert.equal(f.prompts.length, 1, 'sent once nothing is in the way');
});

test('the set and status commands, and the badge setting', async (t) => {
  const f = fakeApi(t, { settings: { 'show-badge': false }, sessions: [{ sessionId: 's1', name: 'loop' }, { sessionId: 'x', name: 'codex', provider: 'codex' }] });
  await activate(f.api);
  assert.equal((await f.commands.set({ args: ['250k'], sessionId: 's1' })).stdout.trim(), 'Idle compact at 250K tokens.');
  assert.equal(f.badges.size, 0, 'no badge when badges are turned off');
  assert.equal((await f.commands.set({ args: ['lots'], sessionId: 's1' })).exitCode, 2);
  assert.equal((await f.commands.set({ args: ['on'], sessionId: 'x' })).exitCode, 1, 'Claude only');
  assert.match((await f.commands.status({ args: [], sessionId: 's1' })).stdout, /loop: limit 250K, context no reading yet/);
  assert.equal((await f.commands.set({ args: ['off'], sessionId: 's1' })).stdout.trim(), 'Idle compact is off.');
  assert.equal((await f.commands.set({ args: ['on'], sessionId: 's1' })).stdout.trim(), 'Idle compact at 250K tokens.', 'on means the default limit');
  assert.equal((await f.fromClient('set', { sessionId: 's1', limit: 'off' })).data.ok, true);
  assert.equal((await f.fromClient('set', { sessionId: 'x', limit: '250000' })).data.ok, false, 'Claude only, from the menu too');
});

test('an engine that cannot report unsent text gets nothing sent, and one warning', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1e9 });
  const f = fakeApi(t, { sessions: [{ sessionId: 's1', name: 'loop', status: undefined, draftPending: undefined }] });
  await activate(f.api);
  await f.commands.set({ args: ['on'], sessionId: 's1' });
  f.handlers.status({ sessionId: 's1', state: 'idle', contextUsage: usage(300000, Date.now()) });
  for (let i = 0; i < 3; i++) { t.mock.timers.tick(6 * MIN); await new Promise(setImmediate); }
  assert.deepEqual(f.prompts, []);
  assert.equal(f.toasts.filter((x) => x.id === 'idle-compact-engine').length, 1);
});

test('without status on the snapshot, the status seen in events decides', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1e9 });
  const f = fakeApi(t, { sessions: [{ sessionId: 's1', name: 'loop', status: undefined }] });
  await activate(f.api);
  await f.commands.set({ args: ['on'], sessionId: 's1' });
  f.handlers.status({ sessionId: 's1', state: 'idle', contextUsage: usage(300000, Date.now()) });
  t.mock.timers.tick(6 * MIN); await new Promise(setImmediate);
  assert.equal(f.prompts.length, 1);
});

test('client menu: one line showing the limit in force, and a picker to change it', async () => {
  const { activate: activateClient } = await import('../client.js');
  const actions = new Map(), sent = [], handlers = {}, pickers = [];
  let pick = null;
  const api = {
    registerAction: (a) => { actions.set(a.id, a); return () => actions.delete(a.id); },
    send: (event, data) => sent.push({ event, data }),
    onMessage: (event, fn) => { handlers[event] = fn; return () => {}; },
    openPicker: async (options) => { pickers.push(options); return pick; },
    toast() {},
  };
  activateClient(api);
  assert.deepEqual(sent, [{ event: 'get-state', data: undefined }]);
  const ctx = (id, provider = 'claude-code') => ({ session: { id, name: id, provider } });
  const shown = (c) => [...actions.values()].filter((a) => a.when(c)).map((a) => a.label);

  handlers.state({ choices: { a: 250000, b: 320000 }, defaultLimit: 250000 });
  assert.deepEqual(shown(ctx('a')), ['Idle compact: 250K']);
  assert.deepEqual(shown(ctx('b')), ['Idle compact: 320K'], 'an exact limit set from the CLI shows as set');
  assert.deepEqual(shown(ctx('c')), ['Idle compact: off']);
  assert.deepEqual(shown(ctx('d', 'codex')), [], 'Claude sessions only');

  pick = '400000';
  await [...actions.values()].find((a) => a.when(ctx('a'))).run(ctx('a'));
  const items = pickers.at(-1).items;
  assert.equal(items.find((i) => i.id === '250000').glyph, '✓', 'the limit in force is checked');
  assert.match(items.find((i) => i.id === '250000').label, /default/);
  assert.deepEqual(sent.at(-1), { event: 'set', data: { sessionId: 'a', limit: '400000' } });

  pick = 'off';
  await [...actions.values()].find((a) => a.when(ctx('b'))).run(ctx('b'));
  assert(pickers.at(-1).items.some((i) => i.id === '320000' && i.glyph === '✓'), 'a custom limit is listed and checked');
  assert.deepEqual(sent.at(-1), { event: 'set', data: { sessionId: 'b', limit: 'off' } });

  handlers.state({ choices: { a: 400000 }, defaultLimit: 250000 });
  assert(![...actions.values()].some((a) => a.label === 'Idle compact: 320K'), 'labels no session uses are dropped');
});
