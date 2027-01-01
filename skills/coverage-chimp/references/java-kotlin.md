# Java and Kotlin (Spring, other JVM servers)

Collector: `{ "type": "jacoco-tcp", "endpoint": "127.0.0.1:6300", "classesDir": "<compiled classes folder>" }`, with `"language": "java"` or `"kotlin"`. The component's `sourceRoots` are the source folders (`src/main/java`, and for Kotlin also `src/main/kotlin`). For a module with both languages the library takes `"classesDirs": [...]` instead of `classesDir`: Gradle writes `build/classes/kotlin/main` and `build/classes/java/main`. Unverified in a Coverage Chimp run; `check` validates the config, so run it.

## What the user needs

- **jacococli.** The CLI never downloads it. `check` prints the version it needs and the exact path under `~/.testchimp/tools/`, and says `Java cannot be measured: the JaCoCo tool is missing` when it is not there. Tell the user; ask before you fetch anything on their behalf. The file must match what the CLI expects, or `check` still reports it as missing.
- **The JaCoCo agent jar** of the same version, which the user's build may already have in its dependency cache. Ask before downloading.
- A **build** of the app with the classes at `classesDir`. Build before the run (not part of this tool). Only committed code is measured.

## Start with coverage on

The app's JVM runs the agent in TCP server mode: `-javaagent:<path>/jacocoagent.jar=output=tcpserver,address=127.0.0.1,port=6300`.

- **Maven:** put the flag in `MAVEN_OPTS` only if the start command is Maven itself and you need it on Maven's own JVM. Do not use `JAVA_TOOL_OPTIONS`: it puts the agent into Maven too, and the app can fail to start. Prefer the app's own JVM arguments (for Spring Boot, `-Dspring-boot.run.jvmArguments=...`). Trial result: worked with Maven.
- **Gradle** (`bootRun`): pass the flag through the task's `jvmArgs` from the command line or a Gradle init script in the run folder; edit `build.gradle` only if that cannot work, and list the edit in the plan. Unverified.
- Jar run: `java -javaagent:... -jar app.jar`.

## Restart, stop, collect

Restart the app with the agent just before the run. The data is read from the agent live over the TCP port; stop only what you started.

## Traps

- If the app is started by Playwright's `webServer`, the flag must be part of that command. Prefer not to edit the user's config; if you must, put the edit in the plan and leave it uncommitted. If the start command cannot take the flag, start the app yourself (outside Playwright), as the plan says.
- Code that ran at start-up (before measuring began) can show as not run.
- Kotlin: a file whose folder differs from its `package` line, `when` guards, context parameters and `$$` strings can be mis-resolved or skipped by the scanner. Pass on the warning the run prints.
- A JVM in Docker is not supported by the CLI yet. Do not write a Compose override to work around it; say it is not measured.
