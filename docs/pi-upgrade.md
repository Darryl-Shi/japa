# Pi 1.10.0 upgrade

japa consumes the published packages from [earendil-works/pi](https://github.com/earendil-works/pi), rather than
vendoring the Pi CLI. `package.json` and `package-lock.json` now pin `@earendil-works/pi-ai`, `pi-durable`, `pi-tui`
and `chord` together at **1.10.0**, the stable release published on 11 December 2026. The old lockfile used 1.0.4.
The installed Node 24 meets Pi's Node >=22.19.0 requirement.

## Compatibility changes

- TypeBox is an explicit dependency because Pi no longer re-exports it. japa's SDK keeps exporting `Type`.
- SDK `defineTool` accepts the existing `content` result and Pi's `output` result, normalizing to `output` for the
  Harness and retaining `content` for existing direct callers. japa's built-in tool definitions use that bridge.
- SDK `defineDoc` supplies the former optional checkpoint policy when omitted. Internal document declarations
  state their policy explicitly. Existing document names, versions and scopes are preserved.
- Surface events are owned by japa, using Pi's public `Conversation.watch()` instead of its removed experimental
  `watchEvents`. Completed entries are recovered with ascending pagination if a folded watch skips its transcript
  window. Partials replace the current streamed message; jobs, pending secrets and resets use tagged watch calls.
  The bridge projects state changes, rather than promising one event per storage commit or exact task boundaries.
- Reply routing and submission indexing use `observeCommits`. Schedules persist `sleepUntil` checkpoints instead
  of holding an invocation asleep. The filesystem policy and RPC list include `flushDir`, `listFiles` and
  `openFileSearch`; file-watcher handles now stop using `stop()`.

## Applying to an existing installation

This source change does not change a running process. After the PR is reviewed and merged, the normal host-side
`japa update` path fetches the source, runs `npm ci`, builds, validates and restarts the service. A sandbox job cannot
write the installed application or manage its service; no installation or restart was performed for this change.

Before the first boot with the new Pi, stop the service using the host's normal service mechanism and make a
consistent backup of the japa home/state, including the SQLite database and any WAL/SHM files. Keep the matching
old application revision and lockfile. Pi automatically migrates SQLite through schema versions 2 and 3, and
upgrades built-in documents/tasks (including `pi.live`, `pi.tool` and `pi.generation`). Opening that state with Pi
1.0.4 afterwards is unsupported. A rollback requires restoring the pre-upgrade state as well as the old code and
dependencies; `japa update --to <old-sha>` by itself does not undo a database migration.

Custom storage adapters and extensions importing Pi directly must follow its upstream migration notes. The SDK
bridges cover japa's public tool/document contract, not every removed Pi API.

## Validation

- `npm run typecheck`: passed, including root TypeScript sources, existing test source compilation and Svelte
  checking (zero errors and zero warnings). Existing test imports/helpers were migrated for compilation only.
- `npm run build`: passed (production SvelteKit/Vite build).
- `npm ls`: all four direct Pi/Chord dependencies and shared Pi schema dependencies resolve to 1.10.0.
- `git diff --check`: passed.
- No tests were added or run, per the user's instruction. No daemon or live database was started with 1.10.0;
  runtime behavior and state migration have not been exercised here.

## Upstream references

- [Release v1.10.0](https://github.com/earendil-works/pi/releases/tag/v1.10.0)
- [Durable migration notes](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/CHANGELOG.md)
- [AI migration notes](https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/CHANGELOG.md)
- [Chord migration notes](https://github.com/earendil-works/pi/blob/v1.10.0/packages/chord/CHANGELOG.md)
