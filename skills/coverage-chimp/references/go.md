# Go

**The CLI cannot measure Go servers yet.** The README lists Go, .NET and Rust under Known limits as not measured. Say this in the plan, before anything is started.

## What still works

- Browser coverage of the web app, and API coverage (the operations the tests call, and fields if there is an OpenAPI file). These need nothing from the Go server.
- The report says the Go component was not measured and never shows 0% for it.

## What to do

- Plan only what the CLI can measure. Do not start the Go server any differently from how the project starts it.
- Do not build the user's Go module with `-cover`, add helper packages or a blank import to their code, copy their module, or set `GOCOVERDIR`. None of it is used by the CLI today, and it would change or duplicate their code.
- `check` accepts a Go collector in `.testchimp/coverage.json` without a warning, and the run's behaviour for it has not been verified here. Leave Go out of `coverage.json` (or give the component `"collectors": []`) and say in the plan that Go is not measured. After the run, read the summary: it lists what was not measured, with reasons.
- If the user wants Go coverage, tell them it is not available in this version.

Nothing here has been run against a Go project.
