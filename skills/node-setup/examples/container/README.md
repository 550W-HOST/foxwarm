# Container executable Node provider

This reference adapter creates disposable Linux containers through Docker or Podman and exposes each container as a Foxwarm Node. It uses the optional [generic executable-provider protocol](https://github.com/550W-HOST/foxwarm/blob/main/docs/executable-node-provider-protocol.md) unchanged. Core has no container-specific configuration type, routing branch or model tool; this is optional example code that administrators register deliberately.

It drives the Docker or Podman CLI on Linux; rootless engines are recommended. The opt-in **Container Provider** workflow qualified it on Ubuntu 24.04 with rootless Podman and with Docker's standard rootful daemon. Other platforms and engines, including rootless Docker and Docker Desktop, are untested; run `mainHostProviderContainer.e2e.mjs` with your engine and image before relying on them. The adapter needs Python 3 and the engine CLI where the Main server runs; nothing is installed by loading this skill.

`provider.py` runs the same target helper as the [Linux SSH adapter](../linux-ssh/README.md) (`../linux-ssh/target.py`), sent through `<engine> exec` instead of SSH. Use the installed `node-setup` skill directory or copy the whole skill, not only this directory.

## What it provides

- **One container per Node.** `create` and `ensure` start a container from an administrator-defined profile; `destroy` removes it with everything written inside it. `inspect` reports the profile, image and state.
- **Models choose only a profile name.** Images, users, resource limits and every security setting come from the private profile file. Lifecycle requests carry no other parameters.
- **Offline by default.** Ordinary profiles always use `--network none`. [Delegated trees](#delegated-trees) can explicitly opt into a dedicated network.
- **Fixed hardening.** `--cap-drop ALL`, `--security-opt no-new-privileges`, `--init`, `--restart no` and `--pull never` are always applied.
- **Label-based inventory.** Container labels (`net.foxwarm.provider`, `net.foxwarm.node`, `net.foxwarm.profile` and a few more) are the inventory. Container names start with `foxwarm-` followed by a digest of the Provider ID; leave that prefix to this adapter. Labels identify containers by Provider ID only, so installations that share one engine account must use distinct Provider IDs, or separate engine accounts.
- **Command records** in `/var/tmp/foxwarm-provider` survive adapter exits and Main server restarts. Stopping or removing a container ends its commands, and Foxwarm then reports them as `lost`. Copy out any logs you need to keep. [Log retention and live tail files](../linux-ssh/README.md#command-log-retention) work as in the SSH example: logs expire 24 hours after completion, or sooner under pressure, and large logs retain the beginning and most recent output. Pausing only suspends them.
- **Stored secrets as environment variables.** Nodes declare `execEnv`, so a command can receive stored secrets through `exec`'s `secretEnv`. The values travel on the engine's standard input and reach only the command's process environment, not its script, records or log.
- Services started with `&` can keep writing after the shell returns. The supervisor retains their command record until the inherited output pipe closes. Redirect both stdout and stderr into a workspace file if the service needs independent logs.
- **Stopping background commands.** Nodes declare `execStop`. The command shell runs in its own process group, so `exec-stop` signals the command (TERM, then KILL after the grace period) while the supervisor still records its real exit status.
- **Optional Code and Terminal** for profiles with `"services": true`, served by the native CLI Node's `foxwarm-node --stdio` mode inside the container.

Cleanup is always an explicit `destroy`. There is no idle timeout, lease or automatic removal; the [development workflow](../../references/development-workflow.md) shows the coordinator's release step.

## Image

The image needs Linux, `python3`, `/bin/bash`, `/proc`, a `sleep` command supporting `sleep infinity`, and a working directory that the container user can write. [`Containerfile`](Containerfile) is an example: a Debian base with Git and a non-root `worker` user owning `/workspace` (target `base`), plus an optional `with-code` stage that adds the native CLI for Code and Terminal.

Build images yourself and reference them by local name, image ID or registry digest. The adapter never pulls, so a profile always runs the image you prepared. `create` checks the requirements and removes the container again if they are not met.

## Private configuration

Keep the profile file outside the repository. [`profiles.example.json`](profiles.example.json) shows the shape:

| Field | Meaning |
|---|---|
| `engine` | Required. Fixed argument prefix for the engine CLI, for example `["podman"]` or `["docker"]`. |
| `engineEnv` | Optional variables for the engine CLI, for example `XDG_RUNTIME_DIR`, `CONTAINER_HOST` or `DOCKER_HOST`. Core passes providers only a small allowlist of its own environment, so set engine connection variables here. |
| `maxNodes` | Optional limit on containers for this Provider, 1–100, default 20. |
| `profiles` | Required. Profile names map to profiles. |

Each profile accepts:

| Field | Meaning |
|---|---|
| `image` | Required local image name, ID or digest. |
| `description` | Optional one-line text appended to the profile choice that models see, for example `2 CPUs, 4 GB memory, no network.` |
| `user` | Optional `uid:gid` or user name; defaults to the image's user. Prefer a non-root user. |
| `workdir` | Optional absolute working directory, default `/workspace`. It becomes the Node's default directory. |
| `cpus`, `memory`, `pids` | Optional limits passed as `--cpus`, `--memory` and `--pids-limit`. Rootless engines need cgroup v2 controller delegation for these; omit a limit the host cannot enforce. |
| `runtime` | Optional OCI runtime such as `runsc` (gVisor) or `kata`, if installed. Register `runsc` with `"runtimeArgs": ["--overlay2=none"]` in Docker's `daemon.json`: its default rootfs overlay discards file changes when the container stops, so a Node started again with `ensure` would come back with an empty workspace. |
| `services` | Optional `true` to offer Code and Terminal; the image must provide `foxwarm-node` on `PATH`. |

Unknown fields are rejected, including per-profile `network`.

## Delegated trees

Enable this mode on a **dedicated local Linux Docker host**. It lets a lead create a team root and a coordinator create children there. Every Node is a peer container. The Main server owns authorization ancestry; Docker labels persist the parent ID and the budget paid at creation. The adapter never mounts the Docker socket. A team needing its own Docker Compose stack should get a separate VM.

1. Use rootful Docker with cgroup v2, no user namespace remapping and an image without `VOLUME` declarations. Use the default OCI runtime. From this directory run `docker build -t foxwarm-sandbox --target base -f Containerfile .`. Tree profiles require a numeric non-root `uid:gid`, `/workspace`, CPU, memory in `m`, a PID limit and `diskMiB`. Code services are unavailable in this mode.
2. On an XFS filesystem mounted with project quotas enforced (`prjquota`), check `sudo xfs_quota -x -c 'state -p' <mount>` for `Enforcement: ON`. Reserve an unused range of **200 project IDs** starting at `firstProject`. Create a dedicated empty directory owned by the adapter account. Never share the directory, project range or Provider ID with another installation. Keep these settings fixed while any resources exist. The trusted adapter account needs `findmnt`, `flock` support, and noninteractive `sudo -n` access to `xfs_quota`, `chown` and `rm` for this storage. Treat this account like a host administrator. Do not install the adapter inside the worker.
3. Use a private profile file like this, with your own storage directory and image:

```json
{
  "engine": ["docker"], "maxNodes": 12,
  "tree": {"directory": "/srv/sandboxes/workspaces", "firstProject": 20000},
  "profiles": {
    "team": {
      "image": "foxwarm-sandbox", "user": "1000:1000", "description": "Team root with room for two leaves.",
      "cpus": 1, "memory": "512m", "pids": 128, "diskMiB": 512,
      "children": {"milliCpu": 1000, "memoryMiB": 1024, "diskMiB": 1024, "nodes": 2}
    },
    "leaf": {
      "image": "foxwarm-sandbox", "user": "1000:1000", "description": "Worker, no children.",
      "cpus": 0.5, "memory": "512m", "pids": 96, "diskMiB": 512
    }
  }
}
```

The `team` container itself gets 1 CPU, 512 MiB RAM and 512 MiB disk. Another 1 CPU, 1024 MiB RAM, 1024 MiB disk and two Node slots are reserved for descendants. Each child is charged its own limits **plus its entire child reservation**. An idle parent cannot borrow the reserve. Stopped containers keep their charges and workspaces. Destroy children before parents; Main can do that with `cascade`. `maxNodes` counts root reservations including descendants. Set the number and sizes of roots to fit the host: there is no global CPU, memory or disk reservation across roots, nor guaranteed throughput. Docker enforces CPU, memory and PID ceilings per container. XFS applies `diskMiB` to `/workspace`. Budget an additional 64 MiB per Node for `/var/tmp` (command records, project number plus 100). This lets a worker run cleanup commands even with a full workspace. On that volume, the helper limits a log to 4 MiB and trims collected records to 24 MiB or 1,024 commands on each sweep. Leave the rest for active commands, uncollected results and temporary tail files. Other writes to `/var/tmp` can still exhaust it. The root filesystem is read-only. `/tmp` is a 32 MiB memory-backed filesystem. Image layers, engine metadata and external shared data are outside the project quota.

Networking defaults to `none`. At Provider scope, `tree.network` may name a dedicated Docker network; all profiles on that Provider then share its connectivity and may reach one another. `tree.sharedReadOnly` may name a trusted absolute directory to expose at `/shared` to **every** Node of that Provider. Keep separate trust domains on separate Providers. Outside these options, transfer selected files explicitly with `ctl node copy` under both endpoint permissions. Rootless Podman remains available for ordinary profiles; its UID mapping, delegated controllers and disk quota setup differ, so the Docker tree mode rejects it.

After a timeout, refresh the inventory. If creation reached Docker, the immutable labels count the full charge even without a receipt. The next `ensure` can start a stopped Node. **Removing a container by hand discards its files.** On the next allocation the adapter takes the workspace lock, obtains a full Docker inventory including stopped containers and deletes project directories without corresponding containers. This also recovers space after an interrupted allocation or removal. A failed inventory aborts allocation. Never point this directory at another engine or change the Provider ID: even a successful empty inventory authorizes cleanup. Keep the directory and registry together with the engine when restoring backups.

Containers use `--restart no`. After a Docker or host restart, `ensure` each stopped Node with its original ID and profile. The lead restores the root; the coordinator can restore workers. Files survive a stop. Processes do not resume automatically.

### Example sudoers scope

For sudo 1.9.10 or newer, the following argument expressions match the example's mount `/srv/sandboxes`, project pool 20000–20199 and UID/GID 1000. Replace `sandboxsvc`, paths and ranges together; check binary locations and validate the file with `visudo -cf` before installing. Keep the directory private to this one Provider. Docker access still grants administrator authority.

```sudoers
Cmnd_Alias FW_STATE = /usr/bin/xfs_quota ^-x -c state -p /srv/sandboxes$
Cmnd_Alias FW_SET = /usr/bin/xfs_quota ^-x -c project -s -p /srv/sandboxes/workspaces/foxwarm-200[0-9][0-9]/(work|state) 20[01][0-9][0-9] -c limit -p bhard\=[0-9]+m 20[01][0-9][0-9] /srv/sandboxes$
Cmnd_Alias FW_CLEAR = /usr/bin/xfs_quota ^-x -c limit -p bhard\=0 200[0-9][0-9] -c limit -p bhard\=0 201[0-9][0-9] /srv/sandboxes$
Cmnd_Alias FW_OWNER = /usr/bin/chown ^1000\:1000 /srv/sandboxes/workspaces/foxwarm-200[0-9][0-9]/(work|state)$
Cmnd_Alias FW_REMOVE = /usr/bin/rm ^-rf --one-file-system -- /srv/sandboxes/workspaces/foxwarm-200[0-9][0-9]$
sandboxsvc ALL=(root) NOPASSWD: FW_STATE, FW_SET, FW_CLEAR, FW_OWNER, FW_REMOVE
```

## Foxwarm configuration

```yaml
nodeProviders:
  sandbox:
    type: executable
    command: python3
    args:
      - /absolute/installed-skill/examples/container/provider.py
      - --config
      - /path/to/private/sandbox-profiles.json
    timeoutSeconds: 60
    # parentNode: an existing Node, when delegated coordinators should create containers under its grant
```

Restart the Main server through your normal administrator workflow after changing startup configuration. `timeoutSeconds` must cover starting the image plus the readiness check; after a create that timed out, check `list` and destroy any container it left behind. A single request can be tried directly:

```sh
printf '%s' '{"protocol":"foxwarm-node-provider","providerId":"sandbox","requestId":"try","operation":"list"}' |
  python3 /absolute/installed-skill/examples/container/provider.py --config /path/to/private/sandbox-profiles.json
```

An unreachable engine returns an error, never an empty inventory.

## Agent use

```text
node(action="inspect", providerId="sandbox")
node(action="create", providerId="sandbox", nodeId="sandbox/task-1234", parameters={"profile": "offline"})
create_child_session(agentName="worker", suffix="task-1234", node="sandbox/task-1234", taskId="task_1234", ...)
node(action="destroy", nodeId="sandbox/task-1234", confirmation="destroy node sandbox/task-1234")
```

Create doesn't select the Node or assign work. Give each assignment a fresh Node ID, for example one named after the assignment, and never reuse one: authorization rules that follow a Session's current Node compare IDs, so a reused ID would reach the new container from an old Session. `create` refuses an ID that still exists. The `agent-management` skill's restricted-worker template shows the rules for a worker Agent.

Node IDs use letters, digits, dots, underscores and hyphens. `create` generates one when it is omitted, but prefer an explicit ID derived from the assignment. Use `ensure` only to reconnect deliberately to a container that should still exist, such as a long-lived assistant's: it needs an explicit ID, creates the container if it is missing, starts or resumes it if it is stopped or paused, and never changes its profile.

## Security notes

- **Containers share the host kernel.** Namespaces, cgroups and seccomp contain ordinary mistakes and misuse, not kernel exploits. Use a `runtime` such as gVisor or Kata, or a virtual machine, when that matters.
- **Engine access is host-level authority.** The adapter runs as the Main server's account. Rootful Docker access is equivalent to root on the host; prefer rootless Podman or rootless Docker, or point `engineEnv` at a dedicated remote engine. Never mount an engine socket into a sandbox.
- **The official Main server image has no engine CLI.** When the Main server runs in that image, add the engine CLI in a derived image and point `engineEnv` at a remote engine (prefer `ssh://` or TLS). Mounting the host's engine socket into the Main server's container is not supported.
- **Everything inside is untrusted.** Command output, logs and status files are written inside the container, so its workload can forge them. Verify deliverables, for example by checking a Git bundle and rerunning tests, before relying on them.
- **No network does not mean no data.** Files you copy into a container are visible to anything running there.
- **Model-hosted tools bypass the container.** Web search or image generation built into a model come from the model configuration, not from the Node, so give restricted Agents a model without them.
- **Ordinary profiles have no adapter-enforced disk limit.** Container writable layers grow until `destroy`; set storage quotas in the engine if needed. With Docker, the classic `overlay2` storage driver on an xfs filesystem mounted with `pquota` accepts `"storage-opts": ["overlay2.size=20G"]` in `daemon.json` as a per-container limit; the containerd image store, Docker's default since version 29, doesn't support it.

## Code and Terminal

For a `services` profile, `list` declares `vscode-fs`, `vscode-git` and `vscode-pty`, and `connect` relays `<engine> exec -i <container> foxwarm-node --stdio`. The CLI needs no pairing, token or network in this mode. Closing the channel closes the CLI's input, which ends it and its terminals; terminals do not survive Main server restarts. These services are for administrators in the web interface; they are not model tools. Build the image's `with-code` stage with a native CLI archive that supports this mode; [`Containerfile`](Containerfile) shows how to check.

## Tests (source checkout only)

`../../tests/test_container_provider.py` checks that the adapter rejects disallowed inputs before starting an engine. `packages/webui/test/mainHostProviderContainer.e2e.mjs` qualifies the full path through a real C# Main server and a real engine:

```sh
FOXWARM_TEST_CONTAINER_ENGINE=podman FOXWARM_TEST_CONTAINER_IMAGE=localhost/foxwarm-sandbox:latest \
  FOXWARM_TEST_CONTAINER_CODE_IMAGE=localhost/foxwarm-sandbox-code:latest \
  node packages/webui/test/mainHostProviderContainer.e2e.mjs
```

It requires a built Main server, a running engine and locally built images from `Containerfile`; the Code image is optional and adds a terminal check. It creates and removes only containers labelled with its own Provider ID. The opt-in **Container Provider** GitHub workflow runs it against the runner's Docker and against rootless Podman, with a CLI Node built from the same commit.
