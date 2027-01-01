# Playwright (all stacks)

What the CLI does. You do not need to do any of it by hand.

- It runs the project's own Playwright (`node_modules/.bin/playwright test`, not an npm script) with a preload and an extra reporter. The spec files keep importing `@playwright/test`, and the project's own reporters keep running. It works with Playwright 1.40 or later, CommonJS and ES modules, TypeScript, pnpm, monorepos and paths with spaces.
- Every TestChimp address and key in the user's shell is removed for the run, and the data goes to a local collector on 127.0.0.1. A suite that already uses `@testchimp/playwright` has its own copy switched off for the run.
- Raw data goes to `~/.coverage-chimp/runs/<run>/`. The CLI itself adds nothing to the project's `package.json` or `node_modules`; installing Playwright when it is missing is a separate step you do with the user's yes (SKILL.md, step 3).

## Before the plan

- `npx --yes coverage-chimp@0.1.3 check --tests <folder with the Playwright config>` prints Playwright's version, the config, the test count, retries and workers, `webServer` commands and ports, base URLs (marked `(not this machine)` when remote), the coverage config, the commit, uncommitted source files, mocked requests, and possible gaps. It starts nothing.
- A remote base URL is a `Problem:`; `run` refuses it without `--allow-remote`. Never pass that flag for something that looks like production. Ask the user for a local or test address instead.
- Tests that open `browser.newPage()`, `browser.newContext()`, `chromium.launch()`, popups, or a second tab may not have their browser code or API calls recorded. `check` lists these as possible gaps and the run summary repeats them. Pass them on to the user; do not try to fix the tests.
- If most requests are mocked in the browser, the backend sees little. Say so before planning backend coverage.

## Starting and stopping

- Servers in `webServer` are started and stopped by Playwright, and the CLI measures them from inside. The config needs no edit.
- Servers the user starts themselves (outside Playwright) must be started by you, with the plan's flags, before `run`, and stopped after it. Record each process id you start, and stop only those.
- Playwright stops servers with SIGKILL; the CLI sends SIGTERM first (10 seconds) for servers whose data is written on exit.

## Traps

- Retries and parallel workers change run time and can change pass counts. Compare the counts with your first run without us, and say if they differ.
- Browser line counts can be low with the Playwright reporter version the CLI uses (README, Known limits). Whether a function ran at all is not affected.
- Tests that need a login, seed data or a database need that to be up before the run. Start it from the plan; if it needs the user's secrets, ask them to start it.
- A part-run (a folder, `--grep`, `--project` after `--`) is labelled partial in the report.
- The run can take as long as the suite plus a little. Do not interrupt it; an interrupted run has no report (exit 130).
