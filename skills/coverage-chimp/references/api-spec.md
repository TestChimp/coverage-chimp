# API spec (API schema coverage)

The API part of the report lists operations (method and path) that tests called, with status codes. With an OpenAPI or Swagger file it can also show field names, query parameter names and enum values, and what the spec has that no test called.

## Finding the spec

- If `.testchimp/coverage.json` has `"openapi": "<path>"`, that file is used.
- Otherwise the CLI looks for `openapi` or `swagger` with `.yaml`, `.yml` or `.json` in the repo root, `docs/` and `api/`. Look in those places yourself first, and put the path in the config if the file is elsewhere (`find` for `openapi*` and `swagger*`, not in `node_modules`).
- A spec that is generated at build or run time and is not committed has no earlier versions to compare with. Say so in the plan. Do not check out and build old commits.
- Specs split over several files are fine if the references are local files. The CLI resolves them before it uploads; remote references are never followed.

## What is kept

- Values in bodies and queries are never kept. Field names are kept only if the spec has them; enum values only if the spec lists them. In paths, parts that are not literal in the spec become `{value}`, and with no spec, parts that look like ids, UUIDs, hashes, emails or tokens become `{id}`.
- **Without a spec** the report has endpoints, methods, status codes and tests, and no field names, enum values or score. This is not an error. Say so.
- The spec is sent cut down to paths, names, types, status codes and enum values: no descriptions, examples or server addresses.

## Which calls count

- Only calls to the app's own addresses: the base URL, `webServer` URLs, and measured servers. If the API is on another address, such as `http://localhost:8000`, pass it: `npx --yes coverage-chimp@latest run --tests <folder> --api-origin http://localhost:8000` (repeat for more). Only local or test addresses.
- Calls to other hosts are left out, and the summary says how many. Their addresses appear only on the terminal.
- Full page loads and normal form posts are not API calls. Calls that the browser tests mock are marked mocked and do not count as covered.
- API calls need the `@testchimp/playwright` version the CLI brings with it; a project with a different version of its own gets no API calls (README, Known limits). Say so if `check` or the run reports it.
