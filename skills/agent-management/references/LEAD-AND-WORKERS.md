# A lead with workers, shared memory and roles

Read this before a lead Agent, such as one made from New agent's Project lead template, adds other Agents. To begin with, child Sessions in the lead's own Agent are enough. Tell the user what each new Agent does and what permissions it has, and create it after they agree.

| Agent | Add it when | Its memory holds | Inherits from |
| --- | --- | --- | --- |
| `<lead>` | It exists already | How to lead, and what the user wants from the lead alone | `<lead>-shared`, once that exists |
| `<lead>-shared` | The lead and the others need the same rules or project knowledge | Those rules and that knowledge: conventions, where things are, how to check the work | Nothing |
| `<lead>-worker` | The same kind of delegated work keeps coming up | How to carry out an assignment: stay in scope, what to check, what to report | `<lead>-shared` |
| `<lead>-product`, `<lead>-testing` and so on | Lasting work needs a different point of view | What that role looks at and what it hands over | `<lead>-shared` |

## Order matters

An Agent created by a model can inherit only from the Agents above it on its creator chain. A worker that the lead creates itself can therefore never inherit from `<lead>-shared`. So the lead creates the shared Agent, and a Session of the shared Agent creates the worker and the roles.

Decide about the shared Agent before creating the first worker, and create it now if you expect to need it. A worker made without it has to be replaced later: create a new one from the shared Agent, and give the user the command that [deletes](OPERATIONS.md#deletion) the old one.

The lead can inherit from the shared Agent only if the user created the lead, as New agent does. When a model created it, keep what the lead needs in its own memory too.

## Create them

Replace `<lead>` with your Agent ID and `<project>` with the project directory.

1. Create the shared Agent, write its memory and inherit from it. Move the rules that everyone needs out of your own memory. Record only what the user said or you checked. You read this memory too, so rules for carrying out assignments belong in the worker's.

   ```text
   ctl agent create <lead>-shared --no-create-main-session --display-name "<name>" --description "<what it holds>"
   ctl memory write MEMORY.md @memory --agent <lead>-shared
   ctl agent inherit <lead> <lead>-shared
   ```

   Skip the last command if a model created you: it is refused. Keep the shared rules you need in your own memory as well.

2. Have a Session of the shared Agent create the worker:

   ```text
   create_child_session({agentName: "<lead>-shared", suffix: "setup", message: "Run this command and report its output. Do nothing else.\nctl agent create <lead>-worker --no-create-main-session --inherit <lead>-shared --default-cwd <project> --display-name \"<name>\" --description \"<what work belongs here>\"", currentSessionTurnAction: "wait"})
   ```

   Sessions of another Agent don't start on your Node or in your directory. Add `--default-node <node>` when the project isn't on the default Node. Create roles with the same command.

3. Write the worker's memory with `ctl memory write MEMORY.md @memory --agent <lead>-worker`, and the same for each role. Leave out what the shared memory already says.

4. Check the result with `ctl agent list`, then delete the setup Session: `ctl session delete <lead>-shared/setup`.

Your own open Session keeps its current prompt; it already knows what you wrote. New Sessions read the new memory.

## Permissions and Node

A new Agent has no rules of its own, so a worker can do whatever the lead can. That suits trusted work in the user's own project. To limit a worker, for example when it handles untrusted input:

- Give it a Node other than `master` with `--default-node`, because the restricted rules refuse everything on `master`.
- Set the rules before its first Session starts. Load `references/memory-templates/restricted-worker.rules.json` with `ctl skill load agent-management`, then run `ctl agent set-rules <lead>-worker --rules @rules`. Start its memory from `restricted-worker.md`.

[Restrict an Agent](OPERATIONS.md#restrict-an-agent) explains what these rules allow.

## Give the worker an assignment

Create the Task, then the child Session under the worker:

```text
task({action: "create", title: "<title>", description: "<result, scope, limits, what counts as done>"})
create_child_session({agentName: "<lead>-worker", suffix: "<assignment>", taskId: "<task>"})
```

The Session's ID is `<lead>-worker/<assignment>` and its parent is your Session. Completing the Task reports to you. It doesn't know your conversation, so put the background it needs in the Task.

Use a new Session for each unrelated piece of work, and another new one for an independent review. When the user states a lasting rule for everyone, edit the shared Agent's memory: `ctl memory edit` with `--agent <lead>-shared`.
