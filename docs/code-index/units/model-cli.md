# Unit: Public model, Archive and Agent CLI frontends

Files: `scripts/foxwarm.js`, `scripts/model.js`, `scripts/model.test.js`, `scripts/archive.js`
Secondary/integration references: `package.json`, `package-lock.json`, `README.md`, [Core delivery and one-shot backend](./core-delivery-cli.md).

## Purpose and exports

The installable `foxwarm` bin is a thin JavaScript frontend over existing C# configuration/model/journal/Archive owners. It does not load TypeScript backend libraries or run Main.

- `run(argv, streams?)` is the root dispatcher. No arguments/help show usage; version reads the root package version; unknown commands return usage exit 2.
- `runPassthrough` sends [agent convert](./agent-transfer.md#offline-conversion) to `coreExecutable` with the caller's arguments and working directory. Core parses the command and supplies its output and exit status.
- The same dispatcher forwards `db`, `accounts`, `operator` and `hosted` commands to their [hosted entry points](./hosted-import.md).
- `runModelCli(argv, options?)` parses options, handles help without Core/configuration, and forwards parsed metadata plus optional raw prompt stdin through `runCoreCli`. `main` maps usage errors to 2 and operational launch failures to 1.
- Model `parseArgs` retains strict long/short model/prompt/system/list/json/timeout/help options, list aliases and positive finite seconds-to-milliseconds conversion. Missing values, unknown flags and positional arguments fail before backend launch.
- Archive `parseArgs` requires `export-jsonl --output/-o DIR` and resolves output from caller cwd. `runArchiveCli` validates first, then forwards one archive operation. `ArchiveCliUsageError` preserves root-dispatch exit 2.

## Backend and build integration

`runCoreCli` and `CliCommands` own the child operation, native request behavior, stdout/exit contracts and captured settings; see [the canonical Core CLI contract](./core-delivery-cli.md#cli-behavior). `foxwarm model --list` resolves effective settings through `HostModels` (including built-in model knowledge) and prints each entry's display name (when known), provider type, base URL, effective context/maxOutput limits, and effort range/default. The obsolete production-runtime loaders and in-frontend provider invocation are removed rather than retained as fallbacks. The frontend does not parse flags a second time in C#.

Root `npm run build` prepares Core and its delivery assets. Help/version/flag usage paths remain independent of Core/configuration. Complete build/publish resources and prerequisites are owned by [Core delivery](./core-delivery-cli.md#build-and-resource-boundary); this phase does not switch default service/TUI launchers or package `main`.

## Design decisions

### D-infrastructure-production-model-cli

Shell automation uses the production one-shot model request stack through `foxwarm model`, preserving provider routing, retries, compression, sanitization, and parsing behavior.

## Tests and consumers

`scripts/model.test.js` checks the public model entry against a loopback Responses peer, including timeout/retry, parent loss and tool-free journal export. `CliArchiveMigrationTests.cs` exercises public export artifacts and Source compatibility consumers.

The standalone Code Index generator invokes the public model command rather than maintaining its own provider/configuration implementation.
