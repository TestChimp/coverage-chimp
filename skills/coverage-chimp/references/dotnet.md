# .NET

**The CLI cannot measure .NET servers yet.** The README lists Go, .NET and Rust under Known limits as not measured. Say this in the plan, before anything is started.

## What still works

- Browser coverage of the web app, and API coverage (operations the tests call, and fields if there is an OpenAPI file). These need nothing from the .NET server. ASP.NET projects often generate their OpenAPI file at build time; if it is not committed, the API tab has no earlier versions to compare with.
- The report says the .NET component was not measured and never shows 0% for it.

## What to do

- Plan only what the CLI can measure. Start the .NET server as the project starts it.
- Do not wrap the server with `dotnet-coverage`, install tools, add packages, or change project files. The CLI does not read that data today.
- `check` accepts a `dotnet-coverage` collector in `.testchimp/coverage.json` without a warning, and the run's behaviour for it has not been verified here. Leave .NET out of `coverage.json` (or give the component `"collectors": []`) and say in the plan that it is not measured. After the run, read the summary for the reasons it gives.

Nothing here has been run against a .NET project.
