# Unit: example-linux-ssh-provider

Files: skills/node-setup/examples/linux-ssh/provider.py, skills/node-setup/examples/linux-ssh/target.py, skills/node-setup/examples/linux-ssh/README.md
Secondary files: skills/node-setup/tests/test_exec_records.py, scripts/test/loopbackSshFixture.cjs, packages/webui/test/mainHostProviderSsh.e2e.mjs, docs/executable-node-provider-protocol.md

## Purpose

An optional independently runnable reference implementation of the generic executable-provider protocol for existing Linux machines. The protocol is its only Core integration surface: there are no imports from private Core modules, SSH routing branches, SSH dependencies in Core, SSH-specific model tools or `type:ssh` configuration.

## Functions and responsibilities

| Function or component | Responsibility |
|---|---|
| `provider.py.main()` | Read private connection configuration and one public request envelope; describe/list configured machines or route exact Node primitives |
| `provider.py.remote()` | Standard noninteractive OpenSSH invocation, strict host verification, target helper transport and owned-child cleanup on request termination |
| `target.py.filesystem()` | Linux-native parent/stat/ranged read/readdir/whole write/recursive mkdir/remove over target paths and captured cwd |
| `target.py.start()` | Create a private UUID execution directory, preserve command data, launch a detached supervisor and return an actual target log/cwd receipt |
| `target.py.run_command()` / `capture()` / `CommandLog` | Run Bash independently of the request, drain merged output through bounded rotation and publish the shell exit/cwd independently of inherited writers |
| `target.py.terminal()` / `acknowledge()` | Mark a terminal query, then recognize retrieval of the empty log or its final byte |
| `target.py.runner()` | Publish the complete shared script by content digest, keeping source out of the supervisor's command line |
| `target.py.maintain()` / `reclaim()` / `records()` / `discard()` | Elect a detached supervisor to trim completed records; allow low-space starts to release records in advance |
| `target.py.identity()` / `poll()` | Match Linux boot/start identity rather than reused PID alone; read completion, observe running cwd or explicitly report lost records/process |
| `target.py.stop()` | Optional `exec-stop` (descriptor `execStop`): identity-checked TERM to the command's own process group, KILL after `graceMs`; reports `stopped`, `killed`, `finished` or `lost` while the supervisor records the real exit status |
| `loopbackSshFixture.cjs` | Shared owned loopback sshd with generated keys, exact trusted-host file and verified owned-PID cleanup; no host service/configuration changes |
| `linuxSshProvider.test.ts` / `mainHostProviderSsh.e2e.mjs` | Source and ordinary C# Main public-protocol interoperability over the shared real SSH fixture |
| `providerExecRestartTestFixture.ts` | Separate short-lived Core process for start or persisted-reference recovery |

## Contract and limits

- Configure as ordinary `type:executable`, using `python3 provider.py --config <private JSON>`. Connection targets, SSH arguments, account permissions, target cwd and state directory belong solely to this adapter.
- The adapter and adjacent target helper are bundled resources of `node-setup`; their basic execution needs no source checkout. Local optional administrator prerequisites are Python 3 and OpenSSH. Targets require Python 3, Bash and Linux `/proc`, not Foxwarm, pairing or a CLI daemon. Standard SSH identity/configuration and explicitly configured agent sockets are supported; Core's child-environment allowlist is not bypassed.
- The adapter enforces noninteractive authentication and strict host verification. Unknown/changed keys fail; production examples contain placeholders only. It never disables host checking for tests.
- Nodes are existing machines, advertised as remote with read-write filesystem and exec. List probes connectivity/default cwd; describe declares an empty lifecycle. There is no fictitious create/ensure/destroy operation.
- Commands use the SSH account's real filesystem and network authority. Configured cwd is not a jail. No VM, OS or network sandbox is claimed.
- File bytes use base64 and target-native byte offsets. Core retains canonical edits, patch semantics, formatting and permission checks. Raw logs are target files, not Main cache paths.
- Each start has a UUID reference and independent target execution directory. The supervisor and command survive SSH/adapter request exit. Poll distinguishes transient transport failure from explicit lost state and validates kernel process identity before reporting running.
- A missing launch acknowledgement remains unknown and must not be automatically replayed. The helper's [command log retention](#command-log-retention) is local to each target.
- No Code/PTY/browser support is implied. Standard cross-Node copy uses the adapter's bounded filesystem primitives. Provider lifecycle is optional, and the example does not change selection/cwd policy or manage Agent/worktree resources.

## Command log retention

Both Linux adapters send the same helper source. A shared `runner-<digest>.py` is installed atomically on first use after any low-space reclamation. Sweep versions unused for 24 hours. Running supervisors have already loaded their source. Python `-I` keeps the potentially large state directory off the supervisor's module path. Its command still inherits the requested environment. The supervisor uses the Linux process name `foxwarm-exec`. Existing per-execution `runner.py` files follow the old records through cleanup. Preserve the UUID reference and log path across upgrades. The helper owns retention; there is no Main timer, new protocol operation or daemon.

- Count 24 hours from **completion**, using the published status file time. Until then preserve uncollected results, including old records without markers. `exec-poll` can lose its reply. Only a subsequent log read through EOF (stat for an empty log) marks the result collected; both foreground and completion output follow that path. A dead supervisor's files can age out once the shell is also gone. Running commands are never timed out by this policy.
- After status publication, a nonblocking directory lock elects one supervisor for maintenance. Sweep on the first completion, then after 64 completions, 8 MiB of output or 15 minutes, whichever comes first at a later completion. Stream directory entries with a bounded heap, keeping newest collected results within 3/8 of the filesystem (at most 256 MiB), up to 1,024 entries on small volumes or 8,192 once the budget reaches 64 MiB. A low-space or low-inode start reclaims up to 64 eligible records before creating files. Emergency cleanup protects the most recent hour while at least 1 MiB remains. A 1 MiB allocated reserve can be released for status publication or a cleanup command; replenish it once at least 2 MiB is free. Incomplete launch directories age out after a day if no recorded process is alive. Inactive targets do no work. These bounds exclude protected records and in-flight writes.
- Measure capacity at the state directory: XFS project limits may be invisible on a regular file. Cap each log at 1/16 of capacity, clamped to 4–64 MiB. Keep the first half and rotate two quarter-sized live tails separately to preserve already published byte offsets. At EOF append the omission count and retained suffix, starting at a line boundary where possible. A single oversized line is truncated at the byte limit. Allow an extra half-log of working space during the merge. The command pipe drains even on storage failure.
- The supervisor blocks on pipe activity or a SIGCHLD wakeup descriptor. Normally EOF and assembly precede status publication. When descendants keep the pipe open, drain the bytes already queued at shell exit, publish the exit status and cwd immediately, then continue reading until EOF. There is no second completion. A shared lock on the stable log inode protects these deferred writes through final assembly; cleanup requires a nonblocking exclusive lock to discard a record, regardless of age or receipt-marker renames. `exec-stop` still reports `finished` after the shell exits.

## Validation

`test_exec_records.py` covers concurrent real shells, delivery and active-job protection, pressure before launch, legacy records, lost supervisors, byte offsets through live rotation, concurrent runner installation and inherited service output across completion and cleanup.

The opt-in Linux SSH test starts only its owned loopback sshd using temporary host/client keys, authorized keys, config, port and target data. It uses exact host-key trust, proves rejection after trust is removed and proves cancellation reaps an owned SSH child blocked in a target file read. The owned daemon uses PAM account/session processing with password and keyboard-interactive authentication disabled, keeping generated-key login under platform account policy instead of OpenSSH's non-PAM locked-account precheck. StrictModes and exact host trust remain enabled. Its captured daemon diagnostics are bounded and included only when initial native discovery fails. The existing host SSH service, account state and existing Node credentials/deployments are not changed.

It covers generic discovery/inspection, absent lifecycle, canonical write/edit/patch/read, exact binary bytes, 12 MiB bounded binary transfer round trips, real nonzero command exit, original shell EOF/newline behavior, quoted/Unicode/whitespace-bearing target cwd and exact-owner synchronization, background survival/completion, bounded large logs and reattachment across two actual Core process exits without another start. The environment is local real SSH transport, not an isolation demonstration. Controlled generic subprocess fixtures separately cover uncertain start, hard owner loss, transient/slow queries, lost state, missing configuration, denied authority and unavailable output.

The C# Main qualification uses the packaged public adapter and adjacent helper without source-tree imports. It exercises ordinary model/native ToolScript callers, structured discovery (the Node is listed; the Provider, having no lifecycle actions, appears only through inspection with an empty lifecycle), explicit unsupported operations, canonical files, bounded binary transfer, target cwd/raw logs and the exact provider reference across an actual Main exit/restart. The target directory count and single effect confirm no repeated start. Removing exact host trust makes discovery offline and prevents command submission.
