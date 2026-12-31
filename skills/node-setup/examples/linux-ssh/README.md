# Linux SSH executable Node provider

This independently runnable reference adapter exposes existing Linux machines through the optional [generic executable-provider protocol reference](https://github.com/550W-HOST/foxwarm/blob/main/docs/executable-node-provider-protocol.md). It is optional example code, not a Core SSH backend. Core has no SSH-specific configuration type, routing branch, dependency or model tool.

The local adapter requires Python 3 and an OpenSSH client as optional administrator-provided prerequisites; they are not installed by loading this skill. Each target requires Python 3, Bash and Linux `/proc`. It does not require the Foxwarm CLI, pairing credentials or a resident Foxwarm daemon. Commands run as the configured SSH account with that account's filesystem and network permissions. **This is not an OS, VM or network sandbox.**

The adapter and adjacent `target.py` are resources of `node-setup`. Copy this whole directory or use the absolute skill directory returned by `ctl skill load`. No source checkout or protocol-document file is needed to run it. The linked protocol is optional deeper reading. Registration below is administrator opt-in; loading the skill registers nothing.

## Private configuration

Save connection configuration outside the repository. For example:

```json
{
  "nodes": [
    {
      "id": "build-linux",
      "label": "Linux build machine",
      "target": "build-account@host.example",
      "cwd": "~/work",
      "stateDir": "~/.local/state/foxwarm-ssh-provider",
      "sshArgs": ["-F", "/path/to/private/ssh_config"]
    }
  ]
}
```

`target` and `id` are required. Label defaults to ID; cwd defaults to the target home directory; the state directory defaults to the value shown. `sshArgs` is an optional array of fixed OpenSSH arguments. These are administrator inputs, never model-controlled command fragments.

Configure authentication and trusted host keys through normal OpenSSH configuration, identity files, certificates, `known_hosts` and, when needed, an explicitly configured `IdentityAgent` socket. Core's provider child environment is intentionally allowlisted; do not assume that Main's `SSH_AUTH_SOCK` or all its environment variables are forwarded. `IdentityAgent` in `ssh_config` or `-oIdentityAgent=/path/to/agent.sock` selects a local agent explicitly.

The adapter enforces `BatchMode=yes` and `StrictHostKeyChecking=yes`. Enroll the correct target host key before use; an unknown or changed key fails closed. Do not disable host verification to make a connection or test pass. Interactive passwords and passphrase prompts are not supported by the one-shot transport.

## Foxwarm configuration

Add a normal executable provider to private startup configuration:

```yaml
nodeProviders:
  linux-machines:
    type: executable
    command: python3
    args:
      - /absolute/installed-skill/examples/linux-ssh/provider.py
      - --config
      - /path/to/private/linux-machines.json
    timeoutSeconds: 30
```

The example contains placeholders only. Keep real destinations, identities, private keys and configuration out of public source. Restart the configured Foxwarm instance through its normal administrator-controlled workflow after changing startup provider configuration; the adapter does not change an existing deployment itself.

The adapter can also be run directly for a single protocol request:

```sh
printf '%s' '{"protocol":"foxwarm-node-provider","providerId":"linux-machines","requestId":"example-request","operation":"describe"}' |
  python3 /absolute/installed-skill/examples/linux-ssh/provider.py --config /path/to/private/linux-machines.json
```

The configured provider identity is supplied by the request envelope; the adapter echoes it. `describe` reports no lifecycle actions. `list` checks each configured connection/default directory and advertises ready or offline state. A connection is not machine provisioning: this adapter deliberately does not implement create, ensure, inspect-machine or destroy.

## Agent use

Ordinary file and exec tools remain unchanged:

```text
node(action="list")
node(action="inspect", providerId="linux-machines")
node(action="select", nodeId="linux-machines/build-linux")
read(filePath="README.md")
exec(command="printf 'hello from Linux\n'", timeout=5)
```

Core qualifies the configured adapter-local `build-linux` identity as `linux-machines/build-linux`; direct protocol requests still use the local ID. Programmatic Node listing includes structured `nodes` and `providers`. The same Node appears in the WebUI directory and Session picker. File/exec capability does not imply Code, terminal or browser support. Standard file transfer for this adapter is described below. Selection routes execution; it does not create an Agent, assign work, reserve a machine or grant isolation.

File paths, home expansion, relative cwd, symlinks and file permissions use the target Linux namespace. Core applies edit and patch semantics over the adapter's basic filesystem operations. The reference does not restrict an SSH account to the configured cwd; configure a genuinely restricted account or independent containment if that is required.

## Command lifetime and retained data

Start creates a UUID-named execution directory on the target. A detached Python supervisor runs from a shared `runner-<digest>.py` file in `stateDir`. Each source version is installed atomically. A sweep can remove a version unused for 24 hours; already running supervisors have loaded their code. After the output pipe closes, a completed record normally contains only `output.log`, `status.json` and one process or retrieval marker. The supervisor and Bash command survive the initiating SSH and adapter processes exiting. Poll uses that UUID plus Linux process-start identity and boot identity rather than treating a reused PID as the same execution.

Core persists the provider reference in its existing exec registry. Foreground timeout or Stop ends waiting, not the command. The Nodes declare `execStop`: the Bash command leads its own process group, so an explicit stop of a background command (`ctl exec stop` or the WebUI) sends that group TERM, then KILL after the grace period, and the supervisor still records the real exit status. Background completion and wait use Core's existing tracking path. A fresh Core process can query the same target records without starting the command again. Lost records or a missing original process produce `lost`, not a successful exit. Query connection failures are errors and retain tracking.

### Command log retention

Give each target its own private `stateDir`. The SSH and container examples share the same Linux helper. **Copy out logs you need to keep.** On command completion, the helper periodically removes logs older than 24 hours from completion and trims collected records to the newest ones that fit both limits. There is no timer on an idle target.

| State filesystem | Log per command | Collected records after a sweep |
| --- | ---: | ---: |
| 64 MiB project quota | 4 MiB | 24 MiB or 1,024 records |
| 5 GiB sandbox or larger host | 64 MiB | 256 MiB or 8,192 records |

These are retention targets, not hard filesystem quotas. Running commands and finished results still awaiting retrieval are protected. Allow room for these, an extra half-log while merging each large output, and filesystem metadata. Between sweeps, new records can temporarily exceed the targets. When space is low, a start can reclaim collected or expired records before launching. This emergency pass skips the latest hour unless less than 1 MiB remains. The helper sets aside 1 MiB on disk for saving exit status and starting a cleanup command. If the volume fills, remove unwanted files promptly so the helper can restore that reserve.

`output.log` grows by appending only. Past the first half of the log budget, a notice points to `tail.previous.log` and `tail.log` in the same directory. These two files rotate; read them in that order to see recent output while the command is running. At end of output the helper appends an omitted-byte count and the retained tail to `output.log`. If the supervisor dies, check the tail paths in the `lost` response. For an exact, complete copy of a large or binary stream, redirect it into a workspace file.

A service started with `&` may keep stdout or stderr open. The helper reports the shell exit promptly; `exec-stop` then returns `finished`. While the service still has a writer, the supervisor continues draining the pipe and protects the record against deletion, including low-space cleanup. At EOF the tail is merged and normal retention applies. For a service that needs to run independently of the supervisor, redirect both streams to a workspace file, for example `server > server.log 2>&1 &`.

Existing commands keep their own supervisor through an upgrade. Previously completed records lack a retrieval marker, so they age out 24 hours after completion. This also applies to logs still open in services started by the old helper; restart those services if you need to keep following their logs. The first sweep can take longer on a large existing directory; it runs after the result is available.

A lost start acknowledgement may mean the target command was submitted. Do not automatically repeat a command after an unknown start outcome. Inspect the adapter's target records through the SSH account instead.

## Tests (source checkout only)

`src/nodes/linuxSshProvider.test.ts` is an opt-in integration fixture:

```sh
npm run build
FOXWARM_SSH_TEST=1 node --test lib/nodes/linuxSshProvider.test.js
```

It requires local `ssh`, `ssh-keygen`, `/usr/sbin/sshd`, and noninteractive `sudo` permission to start and stop its own dedicated sshd. It generates fresh client/host keys and an exact trusted-host file, binds only loopback on a disposable port, and cleans up the owned daemon and temporary files. It does not modify the machine's existing SSH service, hosts, Nodes or credentials. Use your normal resource-limited test runner when required by the development environment.

The fixture exercises real SSH transport and separately launched adapter processes, canonical file edits and patches, exact binary bytes, nonzero command exit, whitespace-bearing cwd, bounded large output, command survival after requests exit, completion delivery reattachment across two actual Core processes, unknown-host rejection and cancellation cleanup of an owned blocked SSH request. It is a local SSH fixture, not evidence of VM or network isolation. Generic controlled process fixtures separately exercise uncertain starts, transient/slow polls, lost execution, missing providers, permission fences and unavailable logs.

### File transfer

Core uses the same filesystem primitives for `copy_between_nodes` and remote file delivery. Binary writes support `w` (replace), `wx` (exclusive create), and `a` (append). Transfers use bounded chunks rather than one executable request per complete file, including files larger than the request-envelope limit. Relative transfer paths use the configured Node default directory, not its Session cwd. A later chunk failure may leave a partial file; there is no automatic retry, rollback or separate upload session. Native Main/CLI transfer behavior is unchanged.
