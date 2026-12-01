# Changelog

## 0.4.0
- Badges sit at the start of each session's preview line (the second line of its sidebar row), so they line up down the sidebar instead of following the end of the name. Needs a CliDeck with badge placement; older ones keep them beside the name.
- New setting **Show the status text in the sidebar** (off by default) puts the label after the icons, e.g. `🔍✅ Done · in review`.

## 0.3.0
- A session with both a stage and a status shows both in its glyph, stage first (`🔍✅`, `⏳?`, `❗⛔`), and the label names both (`Done · in review`). Before, the more urgent one hid the other, so a done report made a stage's icon vanish. A stage icon that needs two characters on its own can't share and falls back to the old behaviour.

## 0.2.2
- A status set by command (`status/report`, `status/questions`) during a turn is no longer undone by that same turn's closing `[status: …]` line, which agents often restate from habit (e.g. all zeros). The next turn's line counts as usual; a new prompt also ends the hold.

## 0.2.1
- The done badge uses the ✅ emoji instead of a plain ✓, so it stands out and is not confused with other plugins’ check marks.

## 0.2.0
- The end-of-turn status-line convention is now a `guide` in the manifest, which CliDeck puts in every agent's instructions as a proper instruction rather than part of a command description (a trial found Haiku ignored it there; Sonnet followed it). Needs a CliDeck that supports manifest `guide` text; older versions ignore it and fall back to the shortened `status/report` description.
- The open-questions badge's glyph carries the count (`?3`, `9+` above nine), so the sidebar shows how many questions a session has, not just that it has some.

## 0.1.0
- First version: self-reported status (open questions, blocked, done) from an end-of-turn `[status: ...]` line or `status/report`, free-form stages with three attention levels (`status/stage`), recorded open questions, `status/stages` and `status/list`, one badge per session, state kept across restarts.
