---
name: timer-automation
description: "Create, inspect, update, and delete Foxwarm session timers, including one-shot and cron schedules. Load this before using timer tools."
---

# Timer Automation

Use this skill when you need to schedule future work for a session, inspect existing timers, modify a timer without recreating it, or remove a timer.

Before polling an external service, check whether it can push. When it can (GitHub, Cloudflare and many monitors send webhooks) and Foxwarm is reachable from it, an inbound webhook reacts when the event happens and can run the same kind of quiet handler script. Webhooks are access identities that the user adds in Management Center › Config file, described in the `access-control` skill (`ctl skill load access-control references/identities.md`); agents cannot create them, so propose the configuration instead. Keep polling timers for sources that cannot push, for instances the source cannot reach, and as an infrequent check for deliveries a webhook missed.

Timers are managed with the `ctl timer` commands. `ctl timer --help` lists them and `ctl timer <verb> --help` shows each command's options.

In hosted mode (Foxwarm Cloud), each space has its own time zone, and timer results include it as `timeZone`, even when the list is empty. Cron schedules and `at` values without an offset use that zone; a date alone means midnight there. `nextRunLocal` gives the next run in that zone, with its offset. When the space time zone changes, repeating timers follow the new zone and one-time timers keep their instant. Other installations use the system time zone.

## Commands

- `timer create` (`create_timer`) — create a one-shot or recurring timer.
- `timer list` (`list_timers`) — list timers for the current session, or for `--session-id` when you are allowed to manage that session.
- `timer update` (`update_timer`) — update an existing timer in place; `timer pause` and `timer resume` change only its paused state.
- `timer delete` (`delete_timer`) — delete a timer.

Policy rules name the builtin in parentheses.

## Examples

Create a one-shot reminder in this session:

```text
timer create --after-seconds 3600 --message 'Check whether the long build finished and report status.'
```

Create a recurring timer that opens a new session on every firing:

```text
timer create --cron '0 9 * * 1-5' --message 'Run weekday morning maintenance checks.' --new-session --session-prefix weekday-maintenance
```

Update only the message of an existing timer (long text can be passed as `@name` with `values`):

```text
timer update abcd1234 --message @message
  values: { "message": "Use the updated checklist, then report findings." }
```

Reschedule an existing timer:

```text
timer update abcd1234 --cron '0 0 L * *'
```

Pause a timer, then resume it later:

```text
timer pause abcd1234
timer resume abcd1234
```

A paused timer keeps its schedule and settings but does not fire. `timer resume` resumes it from the next scheduled occurrence; ticks missed while paused are not replayed. A paused one-time timer whose time has already passed fires once when resumed. Pausing does not stop a run already in progress. `timer update --paused` can be combined with other changes, and later updates keep the timer paused.

Delete a timer:

```text
timer delete abcd1234
```

## Inspecting timers

`timer list` returns each timer's schedule, `nextRunAt` (null while paused or when nothing is scheduled), `paused`, and `lastRun`, the most recent result: `delivered` or `failed` for message timers; `completed`, `paused` (the script is waiting for continuation), `failed`, or `skipped` (the previous run was still active) for ToolScript timers, with its `runId` when there is one. Use `ctl script get <run-id>` for the run's output. One-time timers are removed after they fire, so they have no results to list.

## Scheduling Rules

For both `create_timer` and schedule-changing `update_timer`, pass exactly one schedule field:

- `afterSeconds`: positive number of seconds from now; creates a one-shot timer.
- `at`: absolute future time as an ISO string or epoch milliseconds; creates a one-shot timer.
- `cron`: recurring schedule expression.

For `update_timer`, omit schedule fields when you only want to change metadata such as `message`, `paused`, `newSession`, `sessionPrefix`, or `agentName`. If you provide a schedule, provide only one of `afterSeconds`, `at`, or `cron`.

`newSession=true` on a message timer means every firing creates a new session instead of delivering into the owner session. `sessionPrefix` and `agentName` are only meaningful with `newSession=true`.

## ToolScript timers

Set `action: "toolscript"` and supply a complete `script` specification instead of a message. These timers must belong to the calling Session. Message timers retain the default `action: "message"`, including their existing other-Session and new-Session targets.

<foxwarm-if master-node="true">
```text
timer create --action toolscript --cron '*/10 * * * *' --script @script
  values: { "script": { "node": "master", "filePath": "checks/monitor.py", "args": {"check": "disk"} } }
```
</foxwarm-if>
<foxwarm-if master-node="false">
```text
timer create --action toolscript --cron '*/10 * * * *' --script @script
  values: { "script": { "node": "devbox", "filePath": "checks/monitor.py", "args": {"check": "disk"} } }
```
</foxwarm-if>

`script` accepts the normal `run_script` source/input fields: `code` or `filePath`, source `node`, `args` or `argsJson`, `mode`, and `timeoutSecs`. Files are read and authorized anew at firing. Omitted/current source Node and relative paths use the owner's current routing; explicit source selection does not change VM placement or nested tools' default Node. Inline code cannot specify a source Node. A supplied replacement `script` replaces the whole specification, not individual keys. Switching action requires its new payload and clears stale fields. `newSession` target fields apply only to message timers.

A normal check adds no Session history or initial model request. The script can call `send_to_session` with its own canonical Session ID when a notification is useful; this self-send is available only inside real ToolScript, retains normal permissions and configured handoff confirmation fields, and queues a real wake. `print`/return remain run diagnostics, not messages. Explicit called tools keep their own effects, including background exec completion notifications; an explicit `request_model_without_context` still requests a model.

Checks in the Main server process can progress during an owner model request. Worker checks run at existing cooperative owner safe points; an outstanding provider/tool await or earlier history/admin operation can delay a tick. Only one initial slice per timer runs at once; overlapping cron ticks are skipped, not queued. Failed or paused checks do not automatically wake a model. Cron keeps its schedule; pauses remain available through the existing ToolScript run inspection and `continue_script` tools. A final nested `wait` cannot put the unattended owner into Session wait state. Manual model continuations retain ordinary caller-turn semantics. Delete prevents later ticks, not prior effects. Timers/checkpoints survive restarts under their existing best-effort scheduling; there is no missed-cron replay or exactly-once delivery.

## Cron Syntax

Foxwarm accepts five cron fields, or six with seconds first.

Accepted shape:

```text
*    *    *    *    *    *
┬    ┬    ┬    ┬    ┬    ┬
│    │    │    │    │    └ day of week (0-7; 0 or 7 is Sunday; names like MON are accepted)
│    │    │    │    └───── month (1-12; names like JAN are accepted)
│    │    │    └────────── day of month (1-31, or L)
│    │    └─────────────── hour (0-23)
│    └──────────────────── minute (0-59)
└───────────────────────── second (0-59, optional)
```

Useful supported forms include:

- Wildcards and lists: `*`, `1,2,3`
- Ranges: `1-5`
- Steps: `*/15`, `1-10/2`
- Month/day aliases: `JAN`, `MON`
- `?` in day-of-month/day-of-week fields
- `#` for nth weekday of the month, e.g. `0 0 * * 2#3` for the third Tuesday
- Predefined macros: `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`
- Last occurrences with `L`:
  - day-of-month `L`: last day of the month, e.g. `0 0 L * *` or `0 0 0 L * *`
  - day-of-week `1L`-`7L`: last given weekday of the month, e.g. `0 0 0 * * 1L` for the last Monday

Unsupported / caveats:

- `W` (nearest weekday) is not supported.
- `@reboot` is not supported.

If a cron expression is invalid, `create_timer` / `update_timer` fail with a clear invalid cron error instead of creating a broken timer.
