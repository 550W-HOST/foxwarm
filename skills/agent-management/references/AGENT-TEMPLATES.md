# Agent templates

A template is what New agent in the WebUI offers: a purpose with its memory, permissions, first message and optional timer. Read this to create an Agent from one yourself, to write one, for example when the user wants to reuse a setup, or to change one.

The user's own templates are folders in the shared skills directory, `<agents directory>/@skills/agent-templates/<id>/`. They show in New agent for administrators. Changing one doesn't change Agents already made from it. The built-in ones in [agent-templates/](agent-templates/) have the same format; copy the closest one and edit it. Leave the built-in files alone, since updates replace them.

## Create an Agent from a template

Use this when the user asks you for an Agent and a built-in template fits: `project-lead` for a lasting project, `weekly-check` for watching one machine, `channel-assistant` for answering other people in a chat app, `topic-watch` for following news.

1. Read `template.json` and the file in the user's language, `zh-CN.md` or `en.md`: `ctl skill load agent-management references/agent-templates/<id>/template.json`.
2. Show the user the name, what the Agent does, its permissions with the reason, the Node and directory, and the schedule with the message it sends, if there is one. Ask for the name when the template has `asksName`, for the answer to `fieldLabel`, and for anything in `needs` that is missing. Create it only after they agree. Keep the template's permissions; don't widen them, even when a Node is missing. The one exception is `weekly-check` when the user wants the machine Foxwarm is installed on checked: tell them it can then run any command there, and once they agree pass `node: "master"`. Leave the schedule of `topic-watch` off while the model can't search the web.
3. Create it:

   ```text
   ctl skill run agent-management --script scripts/create-from-template.py --args @args
     values: { "args": { "template": "project-lead", "language": "en", "name": "<project name>", "answer": "<answer>", "directory": "<absolute path>", "background": "<what the user has told you>" } }
   ```

   `name` is for templates with `asksName`: it becomes the display name and goes into the memory. `answer` may have several lines; leave it out when the user has nothing to add and the template doesn't require it. `background` is what the user already told you that the new Agent needs, such as goals, decisions and preferences; it can't see your conversation. Optional arguments are `agentId` (default: the template's; for a project, choose a short one from its name, and another when it is taken), `node`, and `timer: true`, only when the user wants the schedule. `restrictedWorker` and `channelAssistant` need a `node` other than `master`. The script writes the memory, sets the rules, creates the main Session and sends it the template's first request with the background. If it fails after creating the Agent, check with `ctl agent list` what exists, tell the user, and add only what is missing.
4. Tell the user the Agent's name, and that it has started and answers them in its own conversation. Link that conversation by writing `<sessionId> msg#1` as plain text. Don't ask the user to pass anything on, and don't wait for a report.

Your Agent becomes the new Agent's creator, so your own rules bind it too. A project lead created this way can't inherit from a shared Agent it adds later. If the user expects to want that, suggest New agent in the WebUI instead.

The script reads only the built-in templates. For one of the user's own, suggest New agent.

## Files

- `template.json`
- `en.md`, `zh-CN.md`, or one of them, which is then shown in both languages

`template.json`:

| Field | Meaning |
| --- | --- |
| `permissions` | Required: `none`, `readOnly`, `restrictedWorker` or `channelAssistant`. `none` adds no limits; see [templates](../SKILL.md#templates) for what the others allow |
| `agentId` | Suggested Agent ID; default the folder name |
| `icon` | `workflow`, `git-pull-request`, `stethoscope`, `book-open-check`, `messages-square`, `newspaper` or `bot` (default) |
| `asksName` | `true` to ask for a name, such as a project's. It becomes the Agent's display name, its ID is made from it, and it replaces `{{name}}` in the memory and first message |
| `directory` | `true` when the Agent can't work without a directory, which the form then requires. Otherwise it is optional: among the questions with a `directoryLabel`, else under More settings |
| `field` | `{"id": "focus", "required": false}`: one question for the user. The answer, which may have several lines, replaces `{{focus}}` in the memory and first message. When an optional one is left empty, the line with `{{focus}}` is removed, and so is the heading above it if nothing else is left there |
| `timer` | `{"cron": "0 9 * * 1"}`: a schedule the user can turn on in the form |
| `onMaster` | `true` when a template whose permissions don't work on `master` may be used there after all: the form offers it as a choice, which then sets no extra limits |
| `needs` | Any of `node` (a Node other than `master`), `channel`, `webSearchModel`. The page says which are missing |

`en.md` and `zh-CN.md` have the page's text as YAML front matter, then the memory as Markdown:

| Key | Text |
| --- | --- |
| `name`, `summary` | Two or three words, and one sentence |
| `sample` | Markdown: what a good result looks like |
| `firstRun` | What happens after the first message |
| `permissionReason` | Why it needs this preset, and which instructions in the memory the preset doesn't enforce |
| `firstMessage` | Put in the new Session's message box; the user sends it |
| `firstMessageNoDirectory` | Optional: the first message when no directory was given |
| `masterLabel` | With `onMaster`; required: what to select to use `master`, such as "Check this machine" |
| `nameLabel`, `namePlaceholder` | With `asksName`; the label is required |
| `directoryLabel`, `directoryHint` | Optional: what the form calls the directory, and one sentence on what it is for. With a label, the form asks for the directory up front |
| `fieldLabel`, `fieldPlaceholder` | With `field`; the label is required |
| `timerLabel`, `timerMessage` | With `timer`: the schedule in words, and the message it sends (required). New agent shows the message to the user as it is, so say in it what the run changes, such as committing to a new branch |

## Writing one

- Someone who has never used Foxwarm should be able to fill in the form. Ask only what the Agent can't find out itself, and write the page's text without terms such as child session, node or preset.
- Give each answer a section of its own in the memory, such as `## Topics` with `{{focus}}` as its only line, not the end of a sentence. It then reads well with several lines and disappears when it is empty.
- Under `readOnly`, `restrictedWorker` and `channelAssistant` the Agent can't create timers, use MCP tools, change its own memory or ask with a question form. Have the memory tell it to ask in its reply, and to give the user the line to add when its memory should change.
- Use `none` only when the work needs what the presets refuse, such as creating Sessions and Agents. Say so in `permissionReason`, and have the memory name what the Agent must ask about first.
- `restrictedWorker` and `channelAssistant` don't work on `master`, and New agent doesn't create an Agent that would start there with them; add `node` to `needs`. Use `onMaster` only when the user is the only one who talks to the Agent.
- Have the first message look and report before it changes anything. Have the timer message say what to reply when there is nothing to report.
- Have the memory say what to do when the working directory is missing or isn't the expected one: stop, tell the user and ask, instead of using another. Without a chosen directory on `master`, Sessions start in the Agent's own folder; if the directory is optional, say what to do then too.
- Leave out names, addresses and credentials of one project. If the Agent needs one, ask for it with `field`.
- When it's written, ask the user to open New agent: the template is at the end of the list, or a line there says what is wrong with it.
