# Python

Collector: `{ "type": "coverage-py", "dataDir": ".testchimp/py/<service>" }` on a component with `"language": "python"`. The CLI sends the data to the run folder instead, so `dataDir` does not fill the user's repo. A `.coveragerc` or `pyproject.toml` change is not needed: the CLI supplies its own coverage settings (`sigterm`, `parallel`) for the run.

## Requirements (`check` reports each)

- coverage.py 7.13 or later in the Python that runs the server. `check` says which interpreter it found and the version. Another interpreter: `--python <path>` (both `check` and `run` take it). If coverage.py is missing, say so, and with the user's yes (in the plan) install it into the Python environment that runs the server, for example `<python> -m pip install coverage`. Do not use `--user` or `sudo`.
- The server must be started by Playwright's `webServer`. `check` notes it when no `webServer` entry appears to start a Python server, and a server you start yourself is not measured.

## Start with coverage on

Nothing changes in the start command. Leave the `webServer` entry as it is; the CLI puts the hook into the processes it starts.

## Restart, stop and collect

Playwright stops the server; the CLI sends SIGTERM first and waits up to 10 seconds, because coverage.py writes its data as the process exits. The CLI collects after that. A server that does not stop in time, or a worker that is killed, gives incomplete data and the run says so.

## Traps

- Servers started with `-E`, `-I` or `-S`, or with a replaced `PYTHONPATH`, are not measured.
- A helper process on another interpreter without coverage.py (for example `python -m http.server`) makes Python not measured, with the reason.
- Python in a container is not supported by the CLI yet: the run lists it as not supported. Do not set up a Docker Compose override to work around it.
- Python suites can run about two to three times slower while measured. A suite with tight time limits may fail because of that. Compare with your first run and say so.
