# Changelog

## 0.2.0

- The session menu has one line, **Idle compact: off** or **Idle compact: 250K**, showing the limit in force.
  Choosing it opens a picker (Off, 100K to 1M, current one checked) instead of a row of fixed presets. The menu now
  needs the browser; the phone app can still use `clideck idle-compact/set`.

## 0.1.0

- First version: per-session idle compaction for Claude Code sessions, with a token limit, an optional percent
  limit, an idle time, focus text, session menu presets, `idle-compact/set` and `idle-compact/status` commands,
  a badge that can be turned off, and a compaction log.
