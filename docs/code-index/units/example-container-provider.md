# Unit: example-container-provider

Files: skills/node-setup/examples/container/provider.py, skills/node-setup/examples/container/tree.py, skills/node-setup/examples/container/README.md, skills/node-setup/examples/container/Containerfile, skills/node-setup/examples/container/profiles.example.json
Secondary files: skills/node-setup/examples/linux-ssh/target.py, skills/node-setup/tests/test_container_provider.py, packages/webui/test/mainHostProviderContainer.e2e.mjs, .github/workflows/container-provider.yml, docs/executable-node-provider-protocol.md

## Purpose

An optional reference executable Provider that creates disposable Docker or Podman containers, one per Node, from administrator-defined profiles. It is Foxwarm's public answer to "run delegated or untrusted work in a disposable environment" without a Core change: it uses the generic executable-provider protocol unchanged, like the [Linux SSH reference](./example-linux-ssh-provider.md). Core has no container-specific configuration type, routing branch, dependency or model tool.

## Key decisions

- **Models choose only a profile name.** Lifecycle parameters are a closed schema with one required `profile` enum built from the private configuration. Images, users, limits and runtimes are administrator inputs, never model-controlled arguments. Rationale: the model-facing surface stays a choice among reviewed environments rather than a container-engine API.
- **Offline by default.** Ordinary containers always run with `--network none`. Tree mode accepts an administrator-selected network and read-only shared directory for the entire Provider. A per-profile `network` is always rejected.
- **Fixed hardening.** `--cap-drop ALL`, `--security-opt no-new-privileges`, `--init`, `--restart no` and `--pull never` are always applied. Both modes run `sleep infinity` under the engine init so a process-name stop of Python jobs leaves the container running. In ordinary mode the writable layer holds the workspace and command records; there are no volumes, so `destroy` (`rm -f -v`) removes everything.
- **Labels are the inventory.** `net.foxwarm.provider`, `node`, `profile`, `workdir`, `image`, `services`, plus `agent` and `source-session` from the lifecycle request. Container names are `foxwarm-<sha256(providerId)[:8]>-<localNodeId>`, so two Providers can share one engine. Tree profiles add an XFS project number, qualified parent, subtree charge and child reserve to the labels. Each Node has its own quota-controlled workspace and command state. Labels carry no installation identity, so installations sharing one engine account must use distinct Provider IDs (documented, not enforced).
- **Explicit release only.** No idle timeout, lease or automatic removal. The coordinator destroys a Node through the `node` tool, normally via the development workflow's `release` phase.
- **Engine access is host authority.** The adapter runs as the Main server's account with the configured engine CLI (`engine` argv prefix, optional `engineEnv` because Core forwards only its provider environment allowlist). Mounting the host engine socket into the Main server's container is unsupported, and the official Main server image has no engine CLI. Linux Docker and Podman, preferably rootless, are the targets. The opt-in Container Provider workflow qualified rootless Podman and Docker's rootful daemon on Ubuntu 24.04; other platforms and engines, including rootless Docker and Docker Desktop, are untested.

## Delegated trees

The optional `tree` configuration advertises `dynamicParent` to the Main server. Rootful local Docker creates sibling containers with independent cgroup limits and read-only roots. The Main server records authorization edges; the adapter charges direct children against a fixed reserve on their parent. A charge includes the entire descendant reservation, so grandchildren spend it once and stopped containers keep it. `maxNodes` bounds all root reservations; CPU, RAM and disk capacity across roots are administrator sizing decisions. Independent project quotas cover the workspace and a 64 MiB command volume, allowing cleanup after the workspace fills. Under the allocation lock a successful complete inventory authorizes removing any project directory without a container. This also discards data for manually deleted containers. See the setup and recovery procedure in `skills/node-setup/examples/container/README.md`.

## Function index

| Function | Responsibility |
|---|---|
| `load_config()` / `validate_profile()` | Strict private JSON: `engine`, `engineEnv`, `maxNodes` (1–100, default 20) and `profiles` with `image`, `description`, `user`, `workdir`, `cpus`, `memory`, `pids`, `runtime`, `services`; unknown fields rejected |
| `tree.validate()` / `tree.prepare()` | Require local Docker, static profiles and a dedicated XFS project range; check enforcement and initialize a private project before starting a container |
| `tree.locked()` / `tree.admit()` | Serialize list and lifecycle operations on the workspace lock; admit from Docker labels under the CPU, memory, disk and Node reservations |
| `describe()` | Label, description, lifecycle `create`/`ensure`/`inspect`/`destroy`, shared profile-only schema, lifecycle text and data retention; needs no engine |
| `inventory()` | Label-filtered `ps -a -q`, then `inspect`, retried once when a container disappears between the calls; engine failure is an error, never an empty inventory |
| `descriptor()` | `kind: sandbox`, `type: container`; running→ready, dead→error, otherwise offline; `defaultCwd` from the workdir label; Code/Terminal services only for `services` profiles |
| `create()` | Pre-check absent ID and `maxNodes`; `run` with fixed flags and profile limits; remove leftovers on failure; probe with `requireExec` and remove the container when the image cannot run commands |
| `ensure()` | Requires an ID; refuses a different profile; starts a stopped container or unpauses a paused one; creates a missing one |
| `inspect()` / `destroy()` | Profile, image, state and `network: none` details; idempotent removal, including a failed `rm` because another caller removed the container first |
| `target()` / `primitive()` | Send the shared Linux target helper through `<engine> exec -i <name> python3 -c`, with the container working directory and `/var/tmp/foxwarm-provider` as state directory; a poll or `exec-stop` for a removed container, or one whose processes ended because it stopped (any state except running, paused or restarting), reports `lost` |
| `connect()` | Relay the service channel to `foxwarm-node --stdio` in the container, turning its ready line (at most 64 KiB, newline-terminated, like Core's handshake limit) into the confirmation; stdin EOF ends the channel |

## Contract and limits

- Node IDs passed to the adapter are local IDs using letters, digits, `.`, `_` and `-` (Core also allows `:`, which container names do not). `create` without an ID generates `c-<12 hex>`.
- File and exec primitives reuse `linux-ssh/target.py` unchanged in protocol: the same ranged filesystem operations, detached supervisor, UUID execution records and Linux process identity. Records follow the shared [command log retention policy](./example-linux-ssh-provider.md#command-log-retention). The 64 MiB tree command volume gets a 4 MiB per-log limit and a 24 MiB collected-record budget. Stopping or removing a container ends its commands, which polls then report as `lost`. Nodes declare `execStop`: the helper starts the command shell in its own process group and `exec-stop` signals that group (TERM, then KILL after `graceMs`) while the supervisor records the real exit status.
- Output, logs and status files are written inside the container and can be forged by its workload; coordinators verify deliverables independently.
- The image needs Linux, `python3`, `/bin/bash` and a working directory writable by the container user. `requireExec` in the shared probe checks the writable working/state directories and Bash at creation.
- Code/Terminal requires a native CLI Node with `--stdio` in the image; the example `Containerfile`'s optional `with-code` stage adds a local CLI archive from the build context. These are administrator WebUI services, not model tools.
- In ordinary mode disk use is not limited by the adapter; the README points to the engine's per-container quota (Docker's classic `overlay2` driver on xfs with `pquota`, which the containerd image store doesn't support). Containers share the host kernel; profiles may name another OCI runtime (for example gVisor or Kata) when that matters. gVisor's default rootfs overlay discards file changes when the container stops, so the README tells administrators to register `runsc` with `--overlay2=none`; otherwise `ensure` restarts a stopped Node with an empty workspace.
- Node-ID reuse is a policy hazard for `node: {current: true}` rules, so the README and development workflow require a fresh ID per assignment.

## Validation

`test_container_provider.py` exercises subtree reservations, opt-in discovery, reuse of orphaned storage while protecting stopped Nodes, and separation of workspace and command quotas. It sends real provider requests and verifies that model-controlled engine options and invalid Node IDs, and profiles that attempt to enable networking, are refused before the engine is started.

`mainHostProviderContainer.e2e.mjs` is a manual smoke test (`FOXWARM_TEST_CONTAINER_ENGINE`, `FOXWARM_TEST_CONTAINER_IMAGE`, optional `FOXWARM_TEST_CONTAINER_CODE_IMAGE`) through a real C# Main server and a real engine: discovery, rejected extra parameters, create with `NetworkMode: none`, canonical files and patches, a binary round trip, commands that see only loopback (`ENETUNREACH` for a public address) and no capabilities, the exact command reference across a Main server restart, loss reporting after a container stop and `ensure`, a terminal on a Code profile through `connect`, and destroy. It passes `XDG_RUNTIME_DIR` to the engine through `engineEnv` when set, as rootless Podman needs, and removes only containers labelled with its own Provider ID.

`.github/workflows/container-provider.yml` runs it on manual dispatch and on pushes to the `ci/container-provider` branch only, so a candidate can be checked before it reaches the default branch: one job builds the static CLI Node from the same commit, then a matrix runs the smoke test with the runner's Docker and with rootless Podman (a lingering user manager supplies the runtime directory and delegated cgroup controllers), building both example image targets with that CLI archive. It uses no repository secrets.
