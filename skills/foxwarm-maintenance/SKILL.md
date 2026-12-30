---
name: foxwarm-maintenance
description: "Look after a Foxwarm installation: check its health (memory, failures, backups, permissions), update or restart it, back up and restore its data, or change Foxwarm's own code. Use when the user asks to check, diagnose or update Foxwarm (检查一下 Foxwarm)."
---

# Foxwarm Maintenance

This skill covers installation details that are specific to Foxwarm. Use an
installation's own runbook for custom deployment, backup destinations and
retention. Inspect its actual configuration rather than assuming a process
manager, repository layout, or remote.

When the user asks you to check Foxwarm, follow [Checkup](references/CHECKUP.md).

## How it was installed

Find this out before updating or restarting. `state/main.lock` in the data root
holds Main's PID; on Linux and macOS, `ps -ww -o args= -p <pid>` shows its
program and `--installation-root`, the program directory. On Windows Main keeps
that file locked; `.\foxwarmctl.cmd status` in the program directory shows the
release and whether it runs.

| Installation | Recognize it by | Update |
| --- | --- | --- |
| Release package | `foxwarmctl` and `runtime/current/release.json` in the program directory | `foxwarmctl update`; see [Upgrades](#upgrades-and-runtime-changes) |
| Docker | Main is `/app/Foxwarm`, data in `/data` | On the host, by the user: pull the image and recreate the container with the same data mount and options. You can't do it from inside the container |
| Desktop app | Data in `%LOCALAPPDATA%\Foxwarm\Desktop\data` or `~/Library/Application Support/Foxwarm/Desktop/data` | By the user: Windows, run the new setup; macOS, quit and replace `Foxwarm.app` |
| Source | The program directory is a Git checkout | [Source Updates](references/SOURCE-UPDATES.md) |

Tell the user what will happen, including the restart, and get their agreement
before an update or restart. Their Sessions pause until Main is back.

## Data layout and ownership

Resolve the running process's data root in this order:

1. Nonempty `FOXWARM_DATA_DIR` in its environment.
2. Nonempty `data_dir` file in the program directory.
3. The program directory itself.

Relative values resolve against the program directory, not the operator's shell
working directory. A shell's environment may differ from the running service.

- `<data-root>/state/` contains configuration, credentials, Session authority,
  databases, blobs, and logs. `<data-root>/agents/` contains user-owned Agent
  files and the installation's framework prompt additions.
- Global skills come from the running release's `skills/` directory (under
  `runtime/<version>/` for installed server packages). A Git checkout reads
  `<program-repo>/skills/` directly, so skill edits need no rebuild. In file
  mode `paths.skillsDir` can select another directory. Templates and native
  resources come from the running binary's resource directory; templates
  initialize defaults and do not replace initialized user data.
- `state/` and `agents/` may be separate repositories or worktrees. A source
  commit, pull, or push does not necessarily include either one. Inspect each
  repository boundary before updating or backing up; do not sweep user data into
  a source commit or change nested repository pointers incidentally.
- Untracked data inside a source checkout is still user data. Preserve it across
  source updates; moving the data root is a separate migration.

## Backup and restore

Read [Backup and Restore](references/BACKUP-RESTORE.md) for the restore-set
contents, consistency boundaries, and the bundled SQLite chunk helper:

```bash
ctl skill copy foxwarm-maintenance <dir> --path scripts
python3 <dir>/sqlite-chunks.py create SOURCE.sqlite NEW-SNAPSHOT-DIRECTORY
python3 <dir>/sqlite-chunks.py verify SNAPSHOT-DIRECTORY
python3 <dir>/sqlite-chunks.py restore SNAPSHOT-DIRECTORY NEW.sqlite
```

On master, `<dir>` can instead be the skill's own `scripts` directory; `ctl skill load foxwarm-maintenance` shows its path there.

Run these from the program repository. They operate on one SQLite component,
not a complete installation. Online SQLite backups must include committed WAL
state through the backup API; copying the main database file alone is unsafe.
A live LanceDB directory also needs a verified snapshot or quiesced capture.
Restore to new paths and verify before any authorized replacement of live data.

## Upgrades and runtime changes

For a release installation, back up the data root, then run `foxwarmctl update`
(`foxwarmctl.cmd update` on Windows) from the program directory, optionally with
a version or `--package FILE`. It checks the existing data with the new release
before stopping Main, ends Main after 60 seconds, switches releases, restarts
Main if it was running and removes the previous release. `foxwarmctl status`
reports the running release; release layout and package types are described in
the repository's `docs/releasing.md`.


Read [Source Updates](references/SOURCE-UPDATES.md) for first C# prerequisites,
the public pull/build/restart sequence, generated output ownership and old-output
retention for independent exec helpers. Build staging under `build/` is separate
from runnable outputs under `runtime/`, even on the first startup.

Read [Post-Upgrade Checks](references/POST-UPGRADE.md) from the target revision
when planning an upgrade. Source, initialized configuration, and Agent memory
have separate ownership; an update must not silently replace the latter two.

When an Agent updates or restarts the installation it runs in, start the update
or restart command with an ordinary `exec`. On the Main server, exec launches
commands detached from Main, so the command outlives the restart. After Main
starts again, it reconciles the recorded execution and delivers the completion
event to the Session that started it, and a Session that was busy when Main
stopped resumes automatically. Don't detach the command yourself with `nohup`,
`setsid` or `&`: the exec then returns at once, and no completion event reports
the real outcome.

Use the installation's existing launch configuration, including its data root
and environment. A source update, successful build, and running replacement are
separate facts. Report which happened. Confirm the intended runtime payload and
data root after restart. Source edits alone do not update resources already
collected into a running payload, such as the WebUI and native helpers.

## Changing Foxwarm itself

For a lasting change to Foxwarm's own code, suggest a Project lead Agent from
the `agent-management` skill, working in a separate source checkout. Never edit
the checkout or program directory that is running.

1. Clone `https://github.com/550W-HOST/foxwarm.git` (or copy the running
   checkout with `git clone`) and check the
   [prerequisites](references/SOURCE-UPDATES.md#prerequisites). Its `AGENTS.md`
   and `docs/code-index/overview.md` are where to start reading.
2. Give the trial its own data directory, port and tmux session. In
   `<trial-data>/state/config.yaml`:

   ```yaml
   bot:
     httpPort: 3101
     httpHost: 127.0.0.1
   ```

   Then, in the new checkout:

   ```bash
   env -u MCP_CONFIG_PATH FOXWARM_DATA_DIR=<trial-data> FOXWARM_TMUX_SESSION=foxwarm-trial npm start
   ```

   Use the same `env …` prefix for every `npm start`, `npm run restart` and
   `npm run stop` of the trial. Without it the trial can use the running
   installation's data directory, tmux session or MCP configuration. On Windows,
   set and remove these variables in PowerShell first and use the `:windows`
   scripts in [Source Updates](references/SOURCE-UPDATES.md). Don't copy the live `config.yaml`: two instances
   with the same channel credentials compete for messages. The sign-in token is
   in `<trial-data>/state/token`.
3. Test there and commit. Then ask the user before updating the running
   installation, and back up its data root first. A source installation pulls
   the commit and restarts as in [Source Updates](references/SOURCE-UPDATES.md).
   For a release package, build one in the checkout, for example
   `node scripts/release/package.mjs --build-assets --output dist --target linux-x64`
   (other targets: `docs/releasing.md`), and run
   `./foxwarmctl update --package FILE --force` in the program directory
   (Windows: `.\foxwarmctl.cmd update -Package FILE -Force`). A later `update` to
   a different version replaces your build; to return to the published release of
   the same version, run `update` with `--force` (`-Force`). For Docker, the user
   builds the image from the checkout.
