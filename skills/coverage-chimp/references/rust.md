# Rust

**The CLI cannot measure Rust servers yet.** The README lists Go, .NET and Rust under Known limits as not measured. Say this in the plan, before anything is started.

## What still works

- Browser coverage of the web app, and API coverage (operations the tests call, and fields if there is an OpenAPI file). These need nothing from the Rust server.
- The report says the Rust component was not measured and never shows 0% for it.

## What to do

- Plan only what the CLI can measure. Start the server as the project starts it, with the project's own build.
- Do not rebuild it with `-C instrument-coverage`, add a helper crate, or set `LLVM_PROFILE_FILE`. The CLI does not read that data today, and it would change their build or leave profile files behind.
- `check` accepts a `rust-llvm-cov` collector in `.testchimp/coverage.json` without a warning, and the run's behaviour for it has not been verified here. Leave Rust out of `coverage.json` (or give the component `"collectors": []`) and say in the plan that it is not measured. After the run, read the summary for the reasons it gives.

Nothing here has been run against a Rust project.
