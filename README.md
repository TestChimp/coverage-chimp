# Coverage Chimp

Runs your existing Playwright suite and shows which functions and API calls your tests reach, without changing your repo.
The result is a local file that you can choose to upload as a shareable report.

## Install

Needs Node 20.9 or later, Playwright 1.40 or later in your project, git, and Linux or macOS.

```
git clone https://github.com/TestChimp/coverage-chimp
cd coverage-chimp
npm ci
npm run build
npm link
```

## Set up your project

Commit your code, then add `.testchimp/coverage.json` at the root of your repo. It says what to measure.

```json
{
  "schemaVersion": 1,
  "components": [
    { "name": "web", "language": "typescript", "sourceRoots": ["web/src"],
      "collectors": [{ "type": "browser", "sourceMaps": { "from": "served" } }] },
    { "name": "backend", "language": "javascript", "sourceRoots": ["backend/src"],
      "collectors": [{ "type": "node-inspector", "endpoints": ["127.0.0.1:9229"] }] }
  ]
}
```

| Server or app | Collector | What it needs |
|---|---|---|
| Browser code | `browser` | Source maps served with the app |
| Node | `node-inspector` | Started by your Playwright `webServer`, or already running with `--inspect` |
| Python | `coverage-py`, with a `dataDir` | coverage.py 7.13 or later, and the server started by your Playwright `webServer` |
| Java | `jacoco-tcp`, with `endpoint` and `classesDir` | The app's JVM runs the JaCoCo agent in `tcpserver` mode, and `jacococli` is at `~/.testchimp/tools/` |

For API field names and enum values, name your OpenAPI file with `"openapi": "path/to/openapi.yaml"` in that file.
Without it, `openapi` or `swagger` `.yaml`, `.yml` or `.json` is looked for in the root, `docs/` and `api/`.

## Commands

```
coverage-chimp check --tests <folder with the Playwright config>
coverage-chimp run --tests <folder with the Playwright config> [-- <playwright args>]
coverage-chimp upload [<run folder>]
coverage-chimp delete <report id>
```

* `check` looks over the project and says what is missing. It loads your Playwright config and lists your tests.
  It starts no server and runs no test.
* `run` runs your suite once and writes `bundle.json` in `~/.coverage-chimp/runs/`.
* `upload` sends the bundle of a run. If you name none, it takes the latest one, shows its project and run time, and asks.
* `delete` removes an uploaded report.

| Option | For |
|---|---|
| `--inspect <app port>:<inspector port>` | A Node server you started yourself. Start it with `--inspect=127.0.0.1:<inspector port>`. Repeat for more servers |
| `--python <path>` | `check`: the Python that has coverage.py |
| `--api-origin <url>` | `run`: your API is on an address that is neither your base URL nor a `webServer` URL, for example `http://localhost:8000`. Calls to it count as your app's. Repeat for more |
| `--next-browser-maps` | Browser source maps for a `next build` that happens inside the run |
| `--allow-remote` | Run although the tests point at another machine |
| `--run-dir <folder>` | Write the run somewhere else, outside the repo |
| `--yes` | `upload <run folder>` without asking. The folder has to be named |
| `--json` | Any command: one JSON object on stdout, everything else on stderr |

Exit codes: 0 report ready (even if tests failed), 1 could not measure, 2 wrong usage, 130 interrupted.

A part that could not be measured is shown as not measured, with the reason. It is never shown as 0%.

## What is sent

Coverage Chimp sends nothing until you run `upload`. During a run it talks only to your own machine.
Your tests, app and your own reporters behave as they always do.

`upload` shows a summary and asks before it sends. It sends `bundle.json`, and nothing else, to
`https://coverage.testchimp.io`. Read the file first if you want to see exactly what goes.

In the file:

* the project folder name, the commit id, date and tag, the CLI version and time of the run
* test file paths, test names, and pass, fail, flaky or skipped
* component names and languages, and notes on what was not measured
* function names, signatures (names and types, no default values), file paths, line numbers, how many lines
  tests reached, and which tests
* API method, path (ids replaced by placeholders), status code, call count, whether it was mocked, and which tests
* only for what is in your API spec: field names, query parameter names and enum values
* your API spec cut down to paths, names, types and enum values (no descriptions or examples)
* what changed since earlier commits: tag and branch names, commit ids, dates, and names of changed functions

Not in the file: source code, comments, request or response values, headers, cookies, secrets, screenshots,
traces, videos, logs, environment variables, author names or commit messages.

Names and titles are filtered for emails, tokens, phone numbers and your home folder. A filter cannot catch
everything, so check the file if your test or function names hold private information.

## Expiry and deleting

Anyone with the link can see an uploaded report. It expires after 30 days. To delete it sooner, open the delete
link that `upload` printed, or run `coverage-chimp delete <report id>` on the same machine.

Raw data from a run (including traces and test output of that run) is deleted when the run ends. Run folders are
removed after a day by a later run, or after 31 days if uploaded.

## Known limits

Platforms

* Linux is tested. macOS is not tested yet. Windows is not supported.
* npm may warn about the Node version of some dependencies below Node 22.12. With `engine-strict` the install fails.

Speed

* Python suites can run about two to three times slower while measured. Tests or CI jobs with tight time limits may
  then fail because of that.

Servers

* Go, .NET and Rust are not measured.
* Python servers started with `-E`, `-I` or `-S`, or with a replaced `PYTHONPATH`, are not measured.
* A Python helper on another interpreter without coverage.py (for example `python -m http.server`) makes Python
  not measured, with the reason.
* A Node server run as a cluster with several workers is not measured.
* Code that ran before measuring began, such as server start up code, can show as not run.
* Server functions do not say which test ran them.
* Statically prerendered Next.js pages run at build time, so they show as not run against a production build.

Browser and API

* Browser code and API calls can be missed in popups, second tabs, and pages or browsers a test makes itself.
  The summary lists the tests where this may happen.
* Browser line counts can be lower than real with `@testchimp/playwright` 1.3.1 (fixed in a later version): a
  function that returns early in one test can stay "partly run" although another test ran all of it. Whether a
  function ran at all is not affected.
* Lines that depend on timing (error handling, retries) can differ from run to run.
* API calls need `@testchimp/playwright` 1.3.1. A project with its own other version (for example 1.3.0) gets no
  API calls.
* Full page loads and normal form posts are not counted as API calls.
* Path parts that might be ids or private values are replaced, so `/users/signup` can show as `/users/{id}`.
* Calls to other hosts are left out; name your API's address with `--api-origin` if it is one of them. When no other
  call is left, API calls are shown as not measured. The report says how many calls were left out; their addresses are
  only printed on your terminal.
* Without an API spec there are no field names or enum values.

Other

* Playwright's own terminal output is shown as is. TestChimp's reporter adds many log lines of its own.
* A component with uncommitted source files is not measured. A shallow clone has less history to compare with.
* A report is limited to 10 MB gzipped, 50,000 functions and 5,000 API operations.
