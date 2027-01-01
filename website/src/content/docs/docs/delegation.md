---
title: Delegate work
description: Let an agent hand tasks to child Sessions or other Agents, watch and steer them, and track open work with Tasks.
---

When a task has independent parts, an agent can hand them to other Sessions and keep coordinating from its own. Each delegated part runs in a full Session: it has its own history, survives restarts and appears in the sidebar under the Session that started it. You can open it at any time to see what it is doing, or message it directly.

## Ask for parallel work

You do not need special syntax. Describe the split:

```text
Prepare the v0.5.0 release. In parallel, have one child session audit prorate() for
edge cases and another draft CHANGELOG.md from the git history. Wait for both, then
give me a short summary.
```

The agent creates the child Sessions, gives each a self-contained brief, waits for their reports and summarizes. While it waits it is not polling: the children's reports wake it up. With many children, the agent can also create them and collect their reports in one background script; see [Combine calls with ToolScript](/docs/tools-skills-mcp/#combine-calls-with-toolscript).

A child Session can:

- run on a different [Node](/docs/nodes/) from its parent, for example tests on a build server while the parent stays on `master`;
- use a different model or reasoning effort;
- start in a directory you name, such as `~/projects/tidepool` on that Node;
- start with a copy of the parent's current context (a *fork*) or with a fresh conversation and only the brief.

Children report back with an ordinary message to their parent. That report appears in the parent's timeline and links to the child.

## Watch and steer

Delegated work is not a black box. In Full mode, child Sessions are nested under their parent in the sidebar. Open one to see its tool calls and progress in real time. In Simple mode, work running in the background appears above the message box; select an entry to follow its progress.

To change course, send the child a message directly: *"Keep full precision here; invoices round later."* It arrives in the child's queue like any user message and the child adjusts. The parent sees the outcome in the child's report. If the parent should know about your instruction, mention it to the parent as well.

You can also continue a child after it reports, or reuse it for a follow-up in the same area instead of starting a new one.

## A fast thread for quick steps

For work with many small steps, such as operating a desktop application, an agent can run a *fast thread* beside its own turn: a second model works through the steps on the same conversation while the main model plans and checks. The agent starts it when it fits, or you can ask: *"Use a fast thread on `gateway/fast-model` for the clicking."* Its steps appear in the same timeline, and Stop ends both. Both models must use the `openai-responses` format over HTTP, not a WebSocket connection.

## Hand work to another Agent

A child Session can belong to a different Agent than its parent. The receiving Agent brings its own memory, Skills, [rules](/docs/access-control/) and default Node. Use this when the work needs a different role or tighter access, for example:

- a `docs` Agent with your style guide in its memory writes customer-facing text;
- a `ci-runner` Agent that may only run commands on `build-box` runs the test suite.

Agents can create these helper Agents themselves, including temporary ones that serve a single piece of work and are archived when it ends. A created Agent's rules can only narrow what its creators allow; see [Agents that create Agents](/docs/agents-sessions-memory/#agents-that-create-agents).

Sessions that are not parent and child can still exchange messages with `send_to_session` when their rules allow it.

### A temporary team with limited access

For work you don't want to run with the lead Agent's own access, such as trying out unfamiliar code, a lead Agent can set up a temporary team: a coordinator and several workers, each in its own container. A worker can use only its own container, and each team has a fixed share of CPU, memory and disk.

An administrator needs to prepare this first, on a Linux server with Docker and a disk that supports project quotas, by adding a [Node provider](/docs/nodes/#provider-created-nodes) for the containers. The [container example](https://github.com/550W-HOST/foxwarm/blob/main/skills/node-setup/examples/container/README.md#delegated-trees) has the requirements and the configuration. Then ask the lead Agent to load the `agent-management` Skill and run a temporary team. Save the results before the containers are destroyed: the files in them are deleted too.

## Track open work with Tasks

A **Task** is a shared, lightweight record of something that needs doing: a title, a description, an owner Session and notes. Agents use Tasks to assign work to a child and to keep track of what is still open across Sessions. When a Task is completed, the Session that created it is notified with the result.

In Full mode, **Tasks** in the status bar shows how many Tasks are active and open; **Management › Session tasks** lists them with their owners, progress and results. Open an unfinished Task to choose **Complete…** and enter a result, or **Cancel task…** and give a reason; the owner is notified when you cancel.

A Task whose Session has a question or approval for you is marked **Needs your answer** and moves to the top. Open it and answer right in its details. A completed Task shows its result first, then the commits named in it, the files sent and changed while it was worked on, and any subtasks that are still unfinished. The changed files leave out those changed by commands, and may include work the Session did for something else.

## Good habits

- Split work only where parts are really independent. Two Sessions editing the same files or using the same test environment at the same time will get in each other's way.
- Give each child one clear outcome. The agent writes the brief, but you can ask it to show you the plan first.
- Keep the final decision in the parent. Children report evidence; the parent, or you, decide what to do with it.
