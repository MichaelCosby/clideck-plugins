'use strict';
// Idle Compact: send /compact to a Claude Code session once its context passes a token limit, but only after the
// session has sat idle for a while, so a compaction never lands in the middle of work or on top of a half-typed
// message. Built for long /loop sessions that Claude's own autocompact reaches only near the end of the window.
//
// What it relies on, measured against a real Claude session (CliDeck 2.7 fork):
//   - `status` events carry contextUsage from Claude's status line; the reading is null after a compaction and
//     stays null until the next turn, so a reading that arrives after we fired is genuinely new.
//   - sendPrompt refuses (throws) while the user is typing or has unsent text, a menu is open or a turn runs.
//   - /compact gets no prompt or Stop hook, only SessionStart(compact) ~10 s later; the engine ends the turn there.
const { mkdirSync, readFileSync, writeFileSync, appendFileSync, renameSync } = require('fs');
const { join } = require('path');

const TICK_MS = 30 * 1000;
const PRESETS = [150000, 250000, 400000];

function formatTokens(n) {
  if (!Number.isFinite(n)) return '?';
  if (n >= 1e6) return `${+(n / 1e6).toFixed(n % 1e6 ? 2 : 0)}M`;
  return `${Math.round(n / 1000)}K`;
}

// "250k", "250K", "1.2m", "250000" → tokens; "on"/"default" → 'default'; "off" → 'off'; else null.
function parseLimit(text) {
  const value = String(text || '').trim().toLowerCase();
  if (value === 'off') return 'off';
  if (value === 'on' || value === 'default') return 'default';
  const match = /^(\d+(?:\.\d+)?)\s*([km]?)$/.exec(value.replace(/[_,]/g, ''));
  if (!match) return null;
  const tokens = Math.round(Number(match[1]) * (match[2] === 'm' ? 1e6 : match[2] === 'k' ? 1e3 : 1));
  return tokens >= 10000 && tokens <= 2e6 ? tokens : null;
}

// The decision core, free of the plugin API so tests can drive it with a fake clock.
//   settings(): { tokenLimit, percentLimit, idleMs }
//   choices: Map sessionId -> 'default' | tokens   (absent = off)
function createCompactor({ settings, choices, now = Date.now }) {
  const sessions = new Map();   // id -> { status, usage, idleSince, firedAt, latched }
  const get = (id) => {
    let s = sessions.get(id);
    if (!s) { s = { status: null, usage: undefined, idleSince: null, firedAt: 0, latched: false }; sessions.set(id, s); }
    return s;
  };

  function limitFor(id) {
    const choice = choices.get(id);
    if (choice === undefined || choice === 'off') return null;
    return choice === 'default' ? settings().tokenLimit : choice;
  }

  function overLimit(id, usage) {
    if (!usage || !Number.isFinite(usage.usedTokens)) return false;
    const limit = limitFor(id);
    if (limit === null) return false;
    const { percentLimit } = settings();
    return usage.usedTokens >= limit || (percentLimit > 0 && Number(usage.percent) >= percentLimit);
  }

  // Feed a CliDeck `status` event. A reading only counts once it is newer than our last compaction.
  function noteStatus(event) {
    const s = get(event.sessionId);
    if (event.state && event.state !== s.status) {
      s.status = event.state;
      s.idleSince = event.state === 'idle' ? now() : null;
    }
    if (Object.prototype.hasOwnProperty.call(event, 'contextUsage')) {
      s.usage = event.contextUsage;
      // Unlatch on the first real reading after a compaction that is back under the limit. One still over it
      // means the compaction didn't help; stay latched rather than compacting again every idle period.
      if (s.latched && s.usage && s.usage.updatedAt > s.firedAt) {
        if (!overLimit(event.sessionId, s.usage)) s.latched = false;
        else if (!s.stuckReported) { s.stuckReported = true; return 'stuck'; }
      }
    }
    return '';
  }

  function noteActivity(id) {   // a user turn or output that means someone is working there
    const s = get(id); s.idleSince = s.status === 'idle' ? now() : null;
  }

  // Sessions due a compaction now.
  function due() {
    const { idleMs } = settings();
    const out = [];
    for (const [id, s] of sessions) {
      if (s.latched || s.firing || s.status !== 'idle' || s.idleSince === null) continue;
      if (now() - s.idleSince < idleMs) continue;
      if (!overLimit(id, s.usage)) continue;
      out.push(id);
    }
    return out;
  }

  function fired(id) { const s = get(id); s.latched = true; s.stuckReported = false; s.firedAt = now(); }
  function forget(id) { sessions.delete(id); }
  // A fresh setting choice re-arms the session (the user asked for it again).
  function rearm(id) { const s = get(id); s.latched = false; }

  return { noteStatus, noteActivity, due, fired, forget, rearm, limitFor, sessions, get };
}

function createStore(dataDir) {
  const file = join(dataDir, 'sessions.json');
  const choices = new Map();
  try {
    for (const [id, value] of Object.entries(JSON.parse(readFileSync(file, 'utf8')))) {
      if (value === 'default' || (Number.isFinite(value) && value >= 10000)) choices.set(id, value);
    }
  } catch {}
  function save() {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(`${file}.tmp`, `${JSON.stringify(Object.fromEntries(choices), null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
  }
  function set(id, value) {
    if (value === 'off') choices.delete(id); else choices.set(id, value);
    save();
  }
  return { choices, set, save };
}

async function activate(api) {
  const read = () => ({
    tokenLimit: Number(api.getSetting('token-limit')) || 250000,
    percentLimit: Number(api.getSetting('percent-limit')) || 0,
    idleMs: Math.max(1, Number(api.getSetting('idle-minutes')) || 5) * 60 * 1000,
  });
  const store = createStore(api.dataDir);
  const compactor = createCompactor({ settings: read, choices: store.choices });
  const logFile = join(api.dataDir, 'compactions.jsonl');
  const record = (entry) => { try { appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`); } catch {} };

  // Seed from current snapshots (a plugin restart keeps the engine's readings). Idle time restarts now: we don't
  // know how long they have been idle, and erring late is the safe side.
  for (const snap of await api.getSessions().catch(() => [])) {
    if (snap.provider !== 'claude-code' || !snap.live) continue;
    compactor.noteStatus({ sessionId: snap.sessionId, state: snap.status || null,
      ...(snap.contextUsage !== undefined && { contextUsage: snap.contextUsage }) });
  }
  // Forget choices for sessions that no longer exist.
  const known = new Set((await api.getSessions().catch(() => [])).map((s) => s.sessionId));
  let pruned = false;
  for (const id of [...store.choices.keys()]) if (known.size && !known.has(id)) { store.choices.delete(id); pruned = true; }
  if (pruned) store.save();

  // ── badges and menu ─────────────────────────────────────────────────────────────────────────────────────
  let badged = new Set();
  function paintBadges() {
    const show = api.getSetting('show-badge') !== false;
    const want = new Set(show ? store.choices.keys() : []);
    for (const id of badged) if (!want.has(id)) api.setSessionBadge(id, null);
    const { idleMs } = read();
    for (const id of want) {
      const limit = compactor.limitFor(id);
      api.setSessionBadge(id, { label: `Compact ≥${formatTokens(limit)}`, icon: '⇣',
        title: `Idle compact: sends /compact after ${Math.round(idleMs / 60000)} idle minutes once the context holds ${formatTokens(limit)} tokens or more. Change it from the session menu.` });
    }
    badged = want;
  }
  function choose(id, value) {
    store.set(id, value);
    if (value !== 'off') compactor.rearm(id);
    paintBadges();
    api.refreshActions();
  }
  const isClaude = (c) => c?.session?.provider === 'claude-code';
  const choiceOf = (c) => store.choices.get(c?.session?.id);
  const describe = (id) => {
    const limit = compactor.limitFor(id);
    return limit === null ? 'Idle compact is off.' : `Idle compact at ${formatTokens(limit)} tokens.`;
  };
  if (typeof api.registerAction === 'function') {
    api.registerAction({
      id: 'enable', label: 'Enable idle compact', icon: '⇣', placements: ['session.menu'],
      description: 'Send /compact once this session is idle and over the token limit.',
      when: (c) => isClaude(c) && choiceOf(c) === undefined,
      run: (c) => { choose(c.session.id, 'default'); api.toast('success', { id: 'idle-compact', title: 'Idle compact', body: describe(c.session.id) }); },
    });
    for (const tokens of PRESETS) {
      api.registerAction({
        id: `limit-${tokens}`, label: `Idle compact at ${formatTokens(tokens)}`, icon: '⇣', placements: ['session.menu'],
        when: (c) => isClaude(c) && choiceOf(c) !== undefined && compactor.limitFor(c.session.id) !== tokens,
        run: (c) => { choose(c.session.id, tokens); api.toast('success', { id: 'idle-compact', title: 'Idle compact', body: describe(c.session.id) }); },
      });
    }
    api.registerAction({
      id: 'disable', label: 'Disable idle compact', icon: '✕', placements: ['session.menu'],
      when: (c) => isClaude(c) && choiceOf(c) !== undefined,
      run: (c) => { choose(c.session.id, 'off'); api.toast('success', { id: 'idle-compact', title: 'Idle compact', body: 'Idle compact is off.' }); },
    });
  }
  paintBadges();
  api.onSettingsChange(() => { paintBadges(); api.refreshActions(); });

  // ── commands ────────────────────────────────────────────────────────────────────────────────────────────
  function statusLine(id, name) {
    const s = compactor.sessions.get(id) || {};
    const limit = compactor.limitFor(id);
    const usage = s.usage ? `${formatTokens(s.usage.usedTokens)} (${s.usage.percent}%)` : 'no reading yet';
    const idle = s.status === 'idle' && s.idleSince ? `idle ${Math.floor((Date.now() - s.idleSince) / 60000)}m` : (s.status || 'unknown');
    return `${name || id}: ${limit === null ? 'off' : `limit ${formatTokens(limit)}`}, context ${usage}, ${idle}${s.latched ? ', compacted (waiting for a fresh reading)' : ''}`;
  }
  api.registerCommand('status', async ({ args, sessionId }) => {
    if (args.includes('--all')) {
      const sessions = (await api.getSessions()).filter((s) => s.provider === 'claude-code' && s.live);
      return { stdout: `${sessions.map((s) => statusLine(s.sessionId, s.name)).join('\n') || 'No running Claude sessions.'}\n` };
    }
    const session = sessionId && await api.getSession(sessionId);
    if (!session) return { stderr: 'Run this from a CliDeck session, or pass --all.\n', exitCode: 1 };
    return { stdout: `${statusLine(sessionId, session.name)}\n` };
  });
  api.registerCommand('set', async ({ args, sessionId }) => {
    const session = sessionId && await api.getSession(sessionId);
    if (!session) return { stderr: 'Run this from a CliDeck session.\n', exitCode: 1 };
    if (session.provider !== 'claude-code') return { stderr: 'Idle compact works with Claude Code sessions only.\n', exitCode: 1 };
    const value = parseLimit(args[0]);
    if (value === null) return { stderr: 'Give a token limit from 10k to 2m (like 250k), on, or off.\n', exitCode: 2 };
    choose(sessionId, value);
    return { stdout: `${describe(sessionId)}\n` };
  });

  // ── events and the idle check ───────────────────────────────────────────────────────────────────────────
  api.onEvent('status', async (event) => {
    if (!event.sessionId || compactor.noteStatus(event) !== 'stuck') return;
    const snap = await api.getSession(event.sessionId).catch(() => null);
    record({ sessionId: event.sessionId, name: snap?.name, stillOver: event.contextUsage?.usedTokens });
    api.toast('warn', { id: `idle-compact-${event.sessionId}`, title: 'Idle compact',
      body: `${snap?.name || 'A session'} is still over its limit after compacting, so idle compact is paused there until it drops below. Set it again from the session menu to retry.` });
  });
  api.onEvent('turn.user', (event) => { if (event.sessionId) compactor.noteActivity(event.sessionId); });
  api.onEvent('session.closed', async (event) => {
    const id = event.sessionId; if (!id) return;
    compactor.forget(id);
    // A stopped session keeps its choice for when it resumes; a deleted one is cleaned up.
    if (store.choices.has(id) && !(await api.getSession(id).catch(() => null))) choose(id, 'off');
  });

  let warnedOldEngine = false;
  async function compact(id) {
    const s = compactor.get(id);
    const snap = await api.getSession(id).catch(() => null);
    if (!snap || !snap.live || snap.provider !== 'claude-code') return;
    // An engine without unsent-draft tracking would paste /compact onto a half-typed message: never send there.
    if (typeof snap.draftPending !== 'boolean') {
      if (!warnedOldEngine) {
        warnedOldEngine = true;
        api.log('this CliDeck engine does not report unsent prompt text; idle compact will not send anything');
        api.toast('warn', { id: 'idle-compact-engine', title: 'Idle compact',
          body: 'This CliDeck version can\'t tell when a prompt holds unsent text, so idle compact won\'t send anything. Update CliDeck to use it.' });
      }
      return;
    }
    // The engine refuses anyway, but checking first keeps the log free of expected refusals. Engines before the
    // snapshot carried status fall back to the status this plugin tracked from events.
    const status = snap.status === undefined ? s.status : snap.status;
    if (snap.draftPending || status !== 'idle') { compactor.noteActivity(id); return; }
    const focus = String(api.getSetting('focus') || '').replace(/\s+/g, ' ').trim();
    const before = s.usage ? s.usage.usedTokens : null;
    s.firing = true;
    try {
      await api.sendPrompt(id, focus ? `/compact ${focus}` : '/compact');
      compactor.fired(id);
      record({ sessionId: id, name: snap.name, tokensBefore: before, limit: compactor.limitFor(id), focus: focus || undefined });
      api.log(`compacted ${snap.name || id} at ${formatTokens(before)} tokens`);
      if (api.getSetting('toast') !== false) {
        api.toast('info', { id: `idle-compact-${id}`, title: 'Idle compact', body: `Compacting ${snap.name || 'a session'} (${formatTokens(before)} tokens).` });
      }
    } catch (error) {
      // Typing, a menu or a turn that started in between: try again after the next idle period.
      compactor.noteActivity(id);
      record({ sessionId: id, name: snap.name, skipped: String(error && error.message || error) });
    } finally {
      s.firing = false;
    }
  }

  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { for (const id of compactor.due()) await compact(id); } finally { running = false; }
  }, TICK_MS);
  timer.unref?.();
  api.onShutdown(() => clearInterval(timer));
}

module.exports = { activate, createCompactor, parseLimit, formatTokens };
