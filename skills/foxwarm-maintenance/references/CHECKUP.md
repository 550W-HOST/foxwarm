# Checkup

Look at the installation, report what needs attention and suggest fixes. Change nothing during a checkup: no memory edits, restarts, deletions, rule or timer changes. Ask before each change you suggest.

## Collect

Run these together on `master`; on another Node they would describe that machine (`ctl node select master`). They only read. `ctl skill load foxwarm-maintenance` shows the skill directory.

```bash
python3 "<skill directory>/scripts/checkup.py" "$fw_agentdir/../.."
curl -sI https://github.com/550W-HOST/foxwarm/releases/latest | grep -i '^location'
git -C "$fw_agentdir/../.." log -1 --format=%cd
B='backup|restic|borg|rsync|rclone|snapshot'
crontab -l 2>/dev/null | grep -iE "$B"
# Linux
(systemctl list-timers --all --no-pager; systemctl --user list-timers --all --no-pager) 2>/dev/null | grep -iE "$B"
# macOS
launchctl list | grep -iE "$B"
```

On Windows, in PowerShell (`python` if there is no `py`):

```powershell
py -3 "<skill directory>\scripts\checkup.py" "$env:fw_agentdir\..\.."
curl.exe -sI https://github.com/550W-HOST/foxwarm/releases/latest | Select-String '^location'
git -C "$env:fw_agentdir\..\.." log -1 --format=%cd
Get-ScheduledTask | Where-Object TaskName -match 'backup|restic|borg|rclone|snapshot' | Get-ScheduledTaskInfo | Select-Object TaskName, LastRunTime, LastTaskResult
```

```text
ctl session list --scope all --count 50
ctl node list
ctl agent list
```

The script takes the data root. If it finds no `state/` there, `paths.agentsDir` puts the Agents elsewhere: find the data root as in [Data layout](../SKILL.md#data-layout-and-ownership) and add `--agents-dir "$fw_agentdir/.."`. `--days N` changes how far back it looks at model requests (7 by default). Without Python 3, read the same facts from `state/timers.json` (`recentRuns`), `state/channels.json`, `state/logs/foxwarm.log` and the sizes of the Agents' `memory/*.md`, and say that model requests weren't checked.

## Judge

**Memory.** Read every top-level memory file of the Agents, largest first (`ctl memory read <file> --agent <name>`). All of it goes into every request, so quote the exact lines and say where each should go. Describe a line that looks like a credential instead of quoting it, and suggest storing it as a secret:

| Found | Suggest |
| --- | --- |
| Progress, dates, what was finished | Delete; the conversations keep it |
| Repeated, contradictory or outdated lines | Keep one; ask which is right when you can't tell |
| Rules for one project in a general Agent such as `main` | Move to an Agent for that project |
| Steps followed again and again | Make a skill (`agent-skill-creator`) |
| Reference material needed only sometimes | Move to the Agent's `docs/`, leaving a one-line pointer |

An `agents/00_SYSTEM.md` in the result replaces the bundled prompt, so prompt updates don't arrive: see [Framework prompt](POST-UPGRADE.md#framework-prompt).

**Running.**

- Version: compare `running.version` with the release in the `location` line. For a source checkout, compare with `git fetch --dry-run` and `git status -sb`. On Windows, `foxwarmctl.cmd status` shows the version. In the desktop app, ask the user which version they installed.
- `timers.withFailures`: report timers whose latest run failed or that fail often. Earlier failures followed by successes need no action.
- `modelRequests.failures`: report errors that repeat; a few among many attempts are normal retries. Name the model and what the error means. A `note` there means that only the newest requests were counted, so don't call it the week's total.
- `channelErrors`: they cover the current log and may be over. A last error older than the last start, or followed by normal messages, isn't current. **Management › Channels** shows the present state; you can't query it, so ask the user to look when unsure.
- Sessions in state `llm-failed` stopped on an error. Say which, and that Continue retries once the cause is fixed.
- Nodes that are offline: ask whether that's expected, such as a laptop that is switched off.
- Disk: report above 85% used or below 5 GB free.
- Backup: the schedules, a Foxwarm timer or a Git log may show one. If nothing does, say you found no backup and ask where it goes and when it last ran. A backup covers the whole data root: [Backup and Restore](BACKUP-RESTORE.md).

**Permissions.** `chats.external` lists the outside chats that reach each Agent. `channelsOfUnknownType` are channels missing from the configuration; mention them only if the user recognizes one as a chat app. In `state/config.yaml`, `allowAllUsers` and `guestAgent` let further people in; look only at those keys, because the file can hold credentials. For an Agent that people other than the user can talk to:

- `unknown` in `agentsWithRules` means that the Agent settings couldn't be read: say that permissions and inheritance weren't checked, and use the test below.
- An empty `agentsWithRules` means that only the global policy limits it. That policy is `state/tool-authorization.yaml`; without that file it can run commands and read files on `master`.
- Otherwise test what matters with its real Session:

```text
ctl config explain-auth --compact --probes @probes
  values: {"probes": [
    {"sessionId": "<session>", "source": "node", "nodeId": "master", "name": "exec", "args": {"command": "id"}},
    {"sessionId": "<session>", "source": "builtin", "name": "write_memory", "args": {"filePath": "MEMORY.md", "content": "x"}},
    {"sessionId": "<session>", "source": "builtin", "name": "send_to_session", "args": {"sessionId": "main", "message": "x"}}]}
```

A result of `allow` for any of them is a finding. The fix is the channel assistant setup in the `agent-management` skill, on a Node without private files. Until then, suggest detaching the chat or letting in only named users.

## Report

Write in the user's language, for someone who hasn't seen the data. Say what things mean instead of quoting field names from the script. Give each cause one number, so the numbers match the count in the first line:

1. First line: whether anything needs attention, and how many things.
2. Those things, most serious first: exposed permissions and missing backups, then what is broken now, then memory and updates. For each, one or two sentences on what you saw, what it affects and what you suggest.
3. One sentence naming what is fine.
4. What you couldn't check, and the question that would settle it.

Put the whole report in your reply, then ask which ones to fix. For memory, show the lines before and after, and edit only once the user agrees.

## Every week

If the user wants this regularly, agree on the time and create a timer. A new Session for each run keeps this conversation clean:

```text
ctl timer create --cron '0 9 * * 1' --new-session --session-prefix checkup --message 'Check this Foxwarm installation with the Checkup reference of the foxwarm-maintenance skill. Only look and report. If nothing needs attention, say so in one sentence.'
```

Write the message in the user's language. In Simple mode leave out `--new-session` and `--session-prefix`, so the report arrives in this conversation.
