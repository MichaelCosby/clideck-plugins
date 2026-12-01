# Idle Compact

Compacts a Claude Code session's context once it passes a token limit, but only after the session has been idle
for a while. It is meant for long `/loop` sessions: Claude's own autocompact waits until the context window is
nearly full, so a loop can carry most of a million tokens into every run. Compacting at, say, 250K while the
session sits between runs keeps each run cheaper without interrupting one.

Needs a CliDeck engine that reports unsent prompt text to plugins (the MichaelCosby/clideck fork, after 2.7.0:
"unsent text in a prompt holds off automated senders" and the `/compact` turn fix). With it, CliDeck never sends
`/compact` over text you have typed and not sent, and a compaction no longer leaves the session looking busy. On an
older engine the plugin sends nothing and says so once.

## Use

Idle compact is off until you turn it on for a session:

- The session menu shows **Idle compact: off**, or the limit in force, such as **Idle compact: 250K**. Choose it
  to pick a limit (100K to 1M, with the current one checked) or Off.
- From inside the session, the agent (or you) can run `clideck idle-compact/set 250k`, `on` or `off`.
- `clideck idle-compact/status` shows the limit, the latest context reading and how long the session has been
  idle; `--all` lists every running Claude session.

A session with it on shows a **Compact ≥250K** badge, unless you turn badges off in the plugin's settings.

## When it compacts

All of these must hold, checked every 30 seconds:

- The session has idle compact on and is idle (not working, no question or menu open).
- It has been idle for the configured minutes. Any new turn restarts the count.
- Its latest context reading is at or over the limit (or the optional percent of the window).
- You aren't typing to it and haven't left unsent text in its prompt.

It then sends `/compact`, with your **Compaction focus** text if you set one. After that it waits for a fresh
reading. One under the limit re-arms it. One still over the limit pauses it for that session and shows a
notice; set a limit again from the menu to retry. After a CliDeck restart a session has no reading until its
next turn, so nothing fires on stale numbers.

Each compaction (and each skipped attempt) is logged to `compactions.jsonl` in the plugin's data folder, with
the token count before it.

## Settings

| Setting | Default | |
|---|---|---|
| Token limit | 250000 | The limit marked as the default in the menu's picker, and what `set on` uses. |
| Percent of context window | 0 (off) | Also compact at this share of the window. |
| Idle minutes | 5 | How long the session must be idle. Under 60 keeps Claude's prompt cache warm, so the compaction itself is cheaper. |
| Compaction focus | (empty) | Instructions sent with `/compact`. |
| Show badge | on | The sidebar and header badge. |
| Notify when compacting | on | A notice each time it compacts. |

Claude Code only for now.
