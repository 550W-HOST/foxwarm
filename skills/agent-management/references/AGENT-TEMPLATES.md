# Agent templates

A template is what New agent in the WebUI offers: a purpose with its memory, permissions, first message and optional timer. Read this to write one, for example when the user wants to reuse a setup, or to change one.

The user's own templates are folders in the shared skills directory, `<agents directory>/@skills/agent-templates/<id>/`. They show in New agent for administrators. Changing one doesn't change Agents already made from it. The built-in ones in [agent-templates/](agent-templates/) have the same format; copy the closest one and edit it. Leave the built-in files alone, since updates replace them.

## Files

- `template.json`
- `en.md`, `zh-CN.md`, or one of them, which is then shown in both languages

`template.json`:

| Field | Meaning |
| --- | --- |
| `permissions` | Required: `readOnly`, `restrictedWorker` or `channelAssistant`. See [templates](../SKILL.md#templates) for what each allows |
| `agentId` | Suggested Agent ID; default the folder name |
| `icon` | `git-pull-request`, `stethoscope`, `book-open-check`, `messages-square`, `newspaper` or `bot` (default) |
| `directory` | `true` when the Agent works in one directory, which the form then asks for |
| `field` | `{"id": "focus", "required": false}`: one question for the user. The answer replaces `{{focus}}` in the memory; when an optional one is left empty, the line with `{{focus}}` is removed |
| `timer` | `{"cron": "0 9 * * 1"}`: a schedule the user can turn on in the form |
| `needs` | Any of `node` (a Node other than `master`), `channel`, `webSearchModel`. The page says which are missing |

`en.md` and `zh-CN.md` have the page's text as YAML front matter, then the memory as Markdown:

| Key | Text |
| --- | --- |
| `name`, `summary` | Two or three words, and one sentence |
| `sample` | Markdown: what a good result looks like |
| `firstRun` | What happens after the first message |
| `permissionReason` | Why it needs this preset, and which instructions in the memory the preset doesn't enforce |
| `firstMessage` | Put in the new Session's message box; the user sends it |
| `directoryLabel` | Optional, with `directory` |
| `fieldLabel`, `fieldPlaceholder` | With `field`; the label is required |
| `timerLabel`, `timerMessage` | With `timer`: the schedule in words, and the message it sends (required). New agent shows the message to the user as it is, so say in it what the run changes, such as committing to a new branch |

## Writing one

- Under all three presets the Agent can't create timers, use MCP tools, change its own memory or ask with a question form. Have the memory tell it to ask in its reply, and to give the user the line to add when its memory should change.
- `restrictedWorker` and `channelAssistant` don't work on `master`; add `node` to `needs`.
- Have the first message look and report before it changes anything. Have the timer message say what to reply when there is nothing to report.
- With `directory`, have the memory say what to do when the directory is missing or isn't the expected one: stop, tell the user and ask, instead of using another.
- Leave out names, addresses and credentials of one project. If the Agent needs one, ask for it with `field`.
- When it's written, ask the user to open New agent: the template is at the end of the list, or a line there says what is wrong with it.
