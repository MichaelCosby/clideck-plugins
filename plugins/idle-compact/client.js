// The session menu shows one line per Claude session: "Idle compact: off" or "Idle compact: 250K". Choosing it
// opens a picker to change the limit or turn it off. It lives here, not in server.js, because a picker needs the
// browser. An exact limit outside the list can be set with `clideck idle-compact/set 320k`.
const LIMITS = [100000, 150000, 200000, 250000, 300000, 400000, 500000, 750000, 1000000];

function formatTokens(n) {
  if (n >= 1e6) return `${+(n / 1e6).toFixed(n % 1e6 ? 2 : 0)}M`;
  return `${Math.round(n / 1000)}K`;
}

export function activate(api) {
  let state = { choices: {}, defaultLimit: 250000 };
  const isClaude = (context) => context?.session?.provider === 'claude-code';
  const limitOf = (context) => state.choices[context?.session?.id];

  async function choose(context) {
    const current = limitOf(context);
    const values = [...new Set([...LIMITS, state.defaultLimit, ...(current ? [current] : [])])].sort((a, b) => a - b);
    const picked = await api.openPicker({
      id: 'limit',
      title: `Idle compact for ${context.session.name || 'this session'}`,
      placeholder: 'Compact once idle and over…',
      recentLimit: 0,
      items: [
        { id: 'off', glyph: current ? '·' : '✓', label: 'Off', keywords: ['disable', 'none'] },
        ...values.map((n) => ({
          id: String(n), glyph: n === current ? '✓' : '·',
          label: `${formatTokens(n)} tokens${n === state.defaultLimit ? ' (default)' : ''}`,
          keywords: [String(n), formatTokens(n)],
        })),
      ],
    });
    if (picked === null || picked === undefined) return;
    if (picked === 'off' ? !current : Number(picked) === current) return;
    api.send('set', { sessionId: context.session.id, limit: picked === 'off' ? 'off' : picked });
  }

  // One action per label in use: labels are fixed per action, so each limit any session has gets its own, and
  // `when` shows the one for this session.
  const actions = new Map();   // label key -> unregister
  function ensure(key, label) {
    if (actions.has(key)) return;
    actions.set(key, api.registerAction({
      id: `menu-${key}`, label, icon: '⇣', placements: ['session.menu'],
      description: 'Send /compact once this session is idle and over a token limit.',
      when: (context) => isClaude(context) && String(limitOf(context) ?? 'off') === key,
      run: choose,
    }));
  }
  function sync() {
    const wanted = new Set(['off', ...Object.values(state.choices).map(String)]);
    for (const [key, off] of actions) if (!wanted.has(key)) { off(); actions.delete(key); }
    ensure('off', 'Idle compact: off');
    for (const key of wanted) if (key !== 'off') ensure(key, `Idle compact: ${formatTokens(Number(key))}`);
  }

  const offState = api.onMessage('state', (next) => { if (next && next.choices) { state = next; sync(); } });
  const offResult = api.onMessage('result', (result) => {
    api.toast(result?.ok ? 'success' : 'error', { id: 'idle-compact', title: 'Idle compact', body: String(result?.text || '') });
  });
  sync();
  api.send('get-state');
  return () => { offState(); offResult(); for (const off of actions.values()) off(); actions.clear(); };
}
