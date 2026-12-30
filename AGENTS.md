# AGENTS.md — echo-speak

Obsidian community plugin. Single-file CommonJS, no build step: `main.js` is the
shipped artifact and is also the source.

## Layout

- `main.js` — the plugin. Ends with `module.exports = EchoSpeak`.
- `manifest.json` — id `echo-speak`. `version` must equal the git tag of the
  release; `isDesktopOnly: false` is deliberate (mobile supported, remote mode only).
- `versions.json` — plugin version to minimum app version, one line per release.
- `README.md` — user-facing setup and privacy notes.
- `LICENSE` — MIT.

## Release procedure

1. Bump `version` in `manifest.json` and add the same version to `versions.json`.
2. Commit, then create a GitHub release whose tag is exactly that version.
3. Attach `main.js` and `manifest.json` as release assets. Obsidian downloads
   those files from the matching tag, so a release without assets is invisible
   to users.
4. The community directory reads `manifest.json` from the default branch HEAD, so
   commit before submitting.
5. Submission is at community.obsidian.md with an Obsidian account whose GitHub is
   linked; the directory picks the repo up from there. The `id` must stay unique
   and must never contain `obsidian`.
6. Before publishing, download the release assets back and compare checksums with
   the working copy. A release that does not match the tested file is the failure
   mode that reaches users silently.

## Rules for this repo

- **No personal endpoints, paths, or tokens.** Everything is a setting with an
  empty default. The plugin ships to strangers; a default that points at one
  machine is both useless and a privacy leak.
- **No telemetry, no analytics, no remote code.** Reviewers reject it, and the
  plugin's value is that the only network call is the one the user configured.
- **Highlight without selection.** `editor.setSelection` is never called; the
  range is painted with the CSS Custom Highlight API. See the vault skill
  `obsidian-plugin-authoring` for the pattern and its pitfalls.
- **Keep `main.js` self-contained.** No bundler, no `node_modules`. `require('fs')`
  must stay optional (`try`/`catch` plus a `HAS_FS` flag) or the plugin stops
  loading on mobile.
- **Playback is a buffer, not a lookahead.** The speech server runs one slot and
  a 259-character chunk takes 0.58x realtime to make, so a one-chunk lookahead
  goes silent behind every heading. `readText` keeps one request in flight and
  up to `MAX_BUFFER_CHARS` (~20 s) of speech produced ahead of the reader, and
  waits for the next chunk only when the current one is too short to pay for it
  (that inequality is written out in the loop). The opening chunk is split once
  on a sentence boundary so the first word lands in about four seconds instead
  of eight. Changing chunk size means re-measuring both rates.
- **Test before every release.** `node --check main.js`, then `node test/stub-check.js`,
  which drives the class against a stubbed `require('obsidian')` and a fake DOM:
  commands register, the selection context menu appears only when there is a
  selection and reads it, a seek drops the buffered window, `finish` clears the
  hook, and `setSelection` is never called. Extend it when behaviour changes.
