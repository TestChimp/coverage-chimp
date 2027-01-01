# Troubleshooting

Read the CLI's own message first and pass its reason on. Do not guess, and do not retry in a loop.

## `check`

| It says | Meaning and what to do |
|---|---|
| `Problem: The tests run against <address>, which is not this machine` | The base URL is remote. Ask for a local or test address. Never `--allow-remote` for anything that looks like production. |
| `Problem: .testchimp/coverage.json points outside this machine` | Only 127.0.0.1 or localhost endpoints are accepted. Fix the address in the file you wrote. |
| `Coverage config: not valid` | The message names the field. Fix your own file; never touch a config that was already in the repo. |
| `Note: There is no .testchimp/coverage.json` | A run would measure no code, only API calls. Write the file (SKILL.md, step 7). |
| `Note: ... source files have changes that are not committed` | A component with such a file under its source roots is not measured. Tell the user; offer to go on without those files, or to let them commit. You do not commit. |
| `Note: The config has no webServer, so the port of <component> is not known` | Start the server with `--inspect=127.0.0.1:<port>` and pass `--inspect <app port>:<port>` to `run` (see node.md). |
| `Note: Java cannot be measured: the JaCoCo tool is missing` | See java-kotlin.md. The CLI never downloads it. |
| `Note: coverage.py is not installed ...` or `No webServer entry ... Python server` | See python.md. |
| `run would stop on the problems above.` | Exit code 1. Fix the problems or stop. |

## `run`

| It says | Meaning and what to do |
|---|---|
| `Nothing was measured: our hooks did not load into any test` | The preload did not reach the tests. Show the Playwright output above it and pass on what it says. Do not guess a cause and do not edit their tests. |
| `Playwright started your web server in a way Coverage Chimp does not recognise` | This Playwright version is not supported yet. Stop and say so. |
| `Playwright stopped before it finished its run` | The suite crashed or timed out. Check it ran in your first run without us. |
| `Playwright was killed by <signal>` | Often out of memory. Offer a part of the suite. |
| `Nothing was measured, so there is no report. <reasons>` | Neither code nor API calls were measured. The reasons name each component. Common: servers not started the way the plan said; API calls went to a host that `--api-origin` should name. |
| `The run was interrupted.` (exit 130) | Nothing to upload. Run again if the user wants. |
| Exit 0 but a component is `Not measured` | Not a failure. The report shows it as not measured with the reason; say so, never as 0%. |
| Pass and fail counts differ from your first run | Say so. Likely causes: a server restarted by the run, retries and workers, timing in a slower (measured) run. |

## `upload`

The upload is for a person at a terminal. If the CLI says an email address is needed, ask the user for it in chat (never take one from git config or files) and pass `--email`.

The CLI prints the server's own sentence. What to tell the user:

| Code in the server's answer | Say |
|---|---|
| `email_required`, `invalid_email` | Ask for the address again. Nothing was stored. |
| `uploads_disabled`, `uploads_unavailable`, `storage_full` | The service is off or full for now. The CLI prints a time to try again; give it to the user and stop. |
| `day_limit`, `ip_limit` | The daily upload limit was reached (for all users, or for this network address). Give the time the CLI prints and stop. |
| `too_many_uploads`, `busy`, `rate_limited` | The CLI waits and retries by itself when the wait is under a minute (up to 5 times). If it still fails, stop and offer to try later. |
| `too_many_requests`, `too_many_mails` | A limit on emails was reached. Stop; do not run upload again in a loop, because each try can send an email. |
| `storage_error`, `internal_error`, `request_timeout` | A fault on the server side. The CLI retries `storage_error` by itself when the wait is short. Otherwise stop, give the user the message, and offer to try later. |
| `too_large`, `too_many_items` | The report is over a size limit. Offer a smaller part of the suite. Do not cut the bundle by hand. |
| `422` with a code such as `schema` or `sensitive_path` | The server refused the report's contents. Show the message. Do not edit `bundle.json` by hand or try another upload. |

- A report that is already uploaded cannot be uploaded again: `npx --yes coverage-chimp@0.1.3 delete <report id>` first, and only if the user asks.
- If the email never arrives (check spam), the report link still works: open it, enter the same address, and ask for a code.
- Delete works from the same machine with `npx --yes coverage-chimp@0.1.3 delete <report id>`, or with Delete on the report page.
