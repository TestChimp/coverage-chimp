# Node, Next.js and other JavaScript servers

Collector in `.testchimp/coverage.json`: `{ "type": "node-inspector", "endpoints": ["127.0.0.1:9229"] }` on the component whose `language` is `javascript` or `typescript`. Browser code is a separate component with `{ "type": "browser", "sourceMaps": { "from": "served" } }`; the app must serve its source maps.

## Start with coverage on

- **Started by Playwright's `webServer`:** nothing to do. The CLI's preload opens the inspector inside the process that listens on the app's port. The config needs no edit.
- **Started by you:** start it with `node --inspect=127.0.0.1:<inspector port> <entry>` (or `NODE_OPTIONS=--inspect=<port>` where the start command is a script), then give `run` both ports: `--inspect <app port>:<inspector port>` (repeat for more servers). `check` prints this as a note when it cannot work out the port, with the exact flags.
- Next.js dev: it needs nothing extra for the server. Next 16.0.3 or later takes `next dev --inspect=127.0.0.1:<port>`. With older Next, `NODE_OPTIONS=--inspect=<port>` (port only) opens the inspector in the parent process and the app runs on the next port up, so use that one. Unverified here: `check` reports the real situation, so go by its note.

## Restart

Restart a Node server just before the run. One that has already served requests can show a branch as covered that did not run.

## Stop and collect

The data is read live, before Playwright stops the server. Nothing for you to collect. Stop only the servers you started.

## Traps

- **Pre-built pages and production builds.** Pages that Next.js builds ahead of time ran their server code during the build, so they show as not run against a production build.
- **Browser source maps.** A production `next build` needs browser source maps. `--next-browser-maps` turns them on for a `next build` that happens inside the run (it relies on Next.js internals, so say that in the plan). If the build happens before the run, the user's build must emit maps.
- **`output: 'standalone'`** leaves the server's source maps behind; the server may be not measured. Report that from the run's reason. If the user wants it measured, you may change the Next config (listed in the plan, left uncommitted).
- **A cluster with several workers** is not measured. So is code that ran before measuring began (start-up code): it can show as not run.
- **Server code that is compiled or bundled** (TypeScript, a bundler) needs source maps to map back to the repo's files. If functions are not measured, the run says why; pass that on. If the user wants them measured, you may enable source maps in their build or `tsconfig` (listed in the plan, left uncommitted).
- Server functions do not say which test ran them. Only the browser side is per test.
