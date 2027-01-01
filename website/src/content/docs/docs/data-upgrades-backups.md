---
title: Data, updates, and backups
description: Find your data, make a consistent backup, and update Foxwarm.
---

## Where your data lives

An installation made by the installer has this layout:

```text
foxwarm/           program directory
  data_dir         text file containing the data-directory path
  foxwarmctl       start, stop, update and status commands
  runtime/current  the selected release
foxwarm-data/      configuration, Agents, Sessions, tokens, logs and databases
```

The data directory is the parent of `state/` and `agents/`, not the `state/` directory itself. A source checkout uses the same `data_dir` pointer. The Docker examples mount `foxwarm-data/` at `/data` in the container.

### Selecting a directory

For a first installation, the installer chooses the explicit data-directory argument first, then `FOXWARM_DATA_DIR`, then an existing `data_dir` pointer, and otherwise the sibling `foxwarm-data` directory.

Rerunning the installer on an existing installation keeps the saved directory. If the argument or `FOXWARM_DATA_DIR` names a different one, the installer stops with an error and doesn't update. To change the directory, move the data and edit `data_dir` as described below.

Normal startup uses `FOXWARM_DATA_DIR`, then the installation's `data_dir`, then the installation directory itself. Relative saved paths resolve from the installation directory; relative paths passed to the installer resolve from the directory where you invoked it. An ordinary startup environment override does not rewrite the saved pointer.

Changing the pointer selects a directory; it does not copy or move data. To move an instance, stop Main and any independent jobs still using its files, copy the complete data directory, update the pointer or service configuration, and verify the instance before removing the old copy. Keep the existing data directory when updating program code.

## What to back up

Back up the whole data directory as one restore set. Along with YAML configuration, it contains:

- `agents/` memory and workspaces, and shared skills in `agents/@skills/`;
- `state/models.yaml` and `state/config.yaml`;
- access and Node tokens;
- Session histories, archives, and recovery data;
- optional search indexes.

Include Agent workspaces or other writable paths you have configured outside that directory. Keep credentials private in the backup as well as in the running installation.

A live instance needs a SQLite-consistent online backup. A simpler option is to stop Foxwarm cleanly, confirm that it has stopped, and copy the complete data directory. Stop independent jobs that are still writing into the backup set as well. Copying only a `.sqlite` file while its writer is active can omit committed data still in the WAL. Restore databases and the rest of the state from the same snapshot.

To back up or move a single Agent, see [Export and convert an Agent](/docs/agent-transfers/).

## Upgrading from 0.13 or earlier

If you restrict any Agents with rules, check two things before you upgrade:

- **Whether restricted Agents can change rules.** After the upgrade, an Agent that can change the instance rules, even by default, can clear its own rules and its creators'. Check restricted Agents, especially those that serve external guests, and adjust their rules as described in [Keep a restricted Agent restricted](/docs/access-control/#keep-a-restricted-agent-restricted).
- **Absolute directories in rules.** After the upgrade they apply on every matching Node, not just `master`. Add `node: { exact: master }` to rules meant for `master` alone. Update resident Node clients too; otherwise directory conditions match only deny and ask rules, not allow rules.

Other changes:

- **ToolScript run records** are deleted automatically 30 days after a run ends, including records from before the upgrade. Save any output you want to keep first.
- **Desktop control** has three settings instead of a switch. Computers that had it on stay at **Entire desktop**, and those that had it off stay **Off**. To [share by window](/docs/nodes/#share-windows), update the app on that computer too.

## Update a release installation

Make a consistent backup before updating an important instance, then run from the parent of the program directory:

```bash
./foxwarm/foxwarmctl update          # Linux, WSL or macOS
.\foxwarm\foxwarmctl.cmd update      # Windows
```

`update` downloads the release for the same package type and verifies its checksum. The new release first checks the existing data while the old one keeps running; a blocking problem leaves the installed release unchanged. Foxwarm is then stopped (ended after 60 seconds if it has not exited), the new release is selected, Foxwarm starts again if it was running and the previous release is removed. Add a version, such as `update 0.14.0`, to install a specific release that publishes the same package type, or `--package FILE` (`-Package FILE` on Windows) to use a downloaded package. Rerunning the installer on an existing installation also updates it and keeps its data directory, but starts Foxwarm at the end even if it was stopped; add `--no-start` (`-NoStart` on Windows) to keep it stopped.

The self-contained Linux package was replaced by the native package in 0.9.4. An installation of it switches to the native package and keeps its data when it updates to 0.9.4 with `update 0.9.4`; a plain `update` fails once a later release is the newest. To go directly to a later release, rerun the installer once instead (with the same `--dir`, if you used one). See [moving from the self-contained Linux package](/docs/installing/#moving-from-the-self-contained-linux-package). The self-contained macOS and Windows packages were replaced by the native packages in 0.9.6 the same way: `update` to 0.9.6 switches such an installation to native, and after 0.9.6 rerunning the installer does. Rerunning the installer with `--native` or `--framework-dependent` (`-Native` or `-FrameworkDependent` on Windows), or with a downloaded package of the other type, switches any installation between those two packages.

To go back to 0.14, first do the following while 0.15 is still running:

- If `models.yaml` has a provider with one of the service names in this table, replace its `service` line with the `baseUrl` and `providerType` shown, in the **YAML** tab of **Management › Models**. Keep its key and models. 0.14 doesn't know these names and can't read the model configuration with them.

  | `service` in 0.15 | `baseUrl` | `providerType` |
  | --- | --- | --- |
  | `kimi-cn` | `https://api.moonshot.cn/v1` | `openai-completions` |
  | `qwen-cn` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `openai-completions` |
  | `minimax-cn` | `https://api.minimax.cn/anthropic` | `anthropic` |
  | `zai` | `https://api.z.ai/api/paas/v4` | `openai-completions` |

  Don't leave out `providerType`: without it, Foxwarm uses the Responses format.

- If a Node provider creates Nodes under other Nodes (`dynamicParent`), as the [container example](https://github.com/550W-HOST/foxwarm/blob/main/skills/node-setup/examples/container/README.md#delegated-trees) does with `tree`, copy out the files you need and destroy those Nodes, children first. Then remove the provider from `nodeProviders` in `config.yaml`, or set it up without `tree`. 0.14 can't use such a provider, and it can put its Nodes under a different parent, which changes the permissions they inherit.

To go back from 0.14 to 0.13, first do the following while 0.14 is still running:

- If you switched a Session's [runtime](/docs/webui/#switch-a-sessions-runtime) and it hasn't replied since, switch it back. 0.13 can't open a Session whose switch isn't finished.
- Change the permissions of Agents that use **Read-only**. 0.13 can't read those rules, so it refuses all of their tool calls.
- Remove from `models.yaml` the provider with `service: chatgpt` and any default model or alias that points to it, or 0.13 can't read the model configuration.
- If you connected an editor, open `config.yaml` and find its identity. Under `surfaces.acp`, remove `device`, and remove `modelSelection` and `usage` or set them to `false`. Otherwise `update 0.13.0` stops with `Upgrade inspection failed: InvalidDataException`, and 0.14 stays installed.

0.13 ignores saved [approval rules](/docs/access-control/#skip-repeated-approvals) and asks each time again.

To go back from 0.13 to 0.12, first remove from `config.yaml` any identity with `role: member` or an `acp` surface, because 0.12 doesn't start with them. In `models.yaml`, remove `live`, and `maxRequestImages` and `maxRequestImageBytes` under `defaults`. Sessions keep working, but lose their link to a [brief](/docs/webui/#session-brief); the brief's file stays.

On Linux and macOS, these commands manage both tmux and detached background starts. The program directory's `foxwarm.pid` records Main's PID; a stale file does not make an unrelated process part of an update or stop. Use `status` to check the running PID and mode, or `attach` to open the tmux pane or see the background log paths.

Existing TypeScript installations should use the [migration guide](/docs/typescript-migration/) for their first C# update.

## Update a source installation

Review the target changes, preserve any local edits, and make a consistent backup before updating an important instance. Keep the existing installation and data paths.

:::caution
If the checkout contains local work, review and preserve it before updating. `git reset --hard` discards those changes.
:::

### Linux x64 or WSL

From the program checkout:

```bash
cd foxwarm
npm run stop
# Back up the complete data directory before continuing.
git pull --ff-only origin main
npm start
```

`npm start` installs the locked dependencies, builds the app and starts it in tmux. For later restarts after a reviewed update, `npm run restart` prepares the new build while the old Main runs, then stops the old Main (killing it if it has not exited after 60 seconds), selects the new output and sends the startup command. A build failure leaves the old Main running; a successful command send still needs a startup check.

### Windows

For an update that may change dependencies:

```powershell
cd foxwarm
npm run stop:windows
# Back up the complete data directory before continuing.
git pull --ff-only origin main
npm run start:windows
```

`start:windows` installs the locked dependencies and builds after the old process has stopped. This avoids replacing loaded native dependencies.

When the installed dependencies already match the checkout, `npm run restart:windows` **builds into staging first**, then stops Main, selects the completed output and starts the replacement. It does not reinstall npm dependencies. The PowerShell start/restart wrappers also accept `-SkipBuild` to use already-built output.

### Check the result

Open the WebUI, confirm that the expected conversations and settings are present, and check a model request plus any configured Channels or Nodes. If startup fails, inspect `state/logs/` in the selected data directory and the platform's process output. Do not overwrite data with a backup just because a new process did not start.

Completed runtime outputs live under the checkout's `runtime/`, selected by `runtime/current`. Restart removes earlier outputs once the old Main has stopped; a standalone build leaves them until the next restart. See [source updates and runtime retention](https://github.com/550W-HOST/foxwarm/blob/main/skills/foxwarm-maintenance/references/SOURCE-UPDATES.md) for the detailed controls.

## Update a Docker installation

Stop the container and back up its mounted data before an important update. With Compose, from the directory that contains its `docker-compose.yml`:

```bash
docker compose stop foxwarm
# Back up the mounted data before continuing.
docker compose pull foxwarm
docker compose up -d foxwarm
```

Images since the non-root change run Foxwarm as uid 1000 and do not change ownership of the mounted data. A data directory written by an earlier image that ran as root must be handed over once, after stopping the container and before starting the new image:

```bash
sudo chown -R 1000:1000 foxwarm-data
```

Otherwise the container reports that `/data` is not writable and Foxwarm does not start.

For a container started with `docker run`, pull `ghcr.io/550w-host/foxwarm:latest`, remove the old container and start a new one with the same data mount and options (including the seccomp profile). Check the container logs and the WebUI afterward. A new image does not require a new data directory.

For archive storage details and external JSONL export, see [Archive Store](https://github.com/550W-HOST/foxwarm/blob/main/docs/archive-store.md).
