# A lead with workers, shared memory and roles

## Run a disposable three-level team

When the user has requested a temporary team with separate permissions and disposable Nodes, use this workflow. For lasting roles, follow the shared-memory setup below. A temporary team needs no memory changes.

1. Use `ctl node list` and `ctl node inspect --provider-id <provider>` to find a local Provider with `dynamicParent: true`, a worker profile and a team profile with room for every worker. Check CPU, memory, disk and Node slots. The example team fits two leaves. The container guide (`ctl skill load node-setup examples/container/README.md`) calls these `team` and `leaf`. Use a fresh, short lowercase team ID. Each run gets its own root.
2. Start the team with **one** `ctl` call. Put each worker in `workers`, even for just one. Use distinct short lowercase names (`lead` is reserved). Each gets its own Node, permissions and Task. `command` is optional. Supply it when the user wants one specific command; it limits the worker to that command. Otherwise the worker gets read, write, edit and exec on its own Node. Include all inputs and what to return in `assignment`. The worker starts with an empty workspace.

   ```text
   command: skill run agent-management --script scripts/team.py --args @job
   values: {"job":{"team":"build-a73","providerId":"sandbox","teamProfile":"team","workerProfile":"leaf","workers":[{"name":"check","assignment":"Report the Python version.","command":"python3 --version"},{"name":"build","assignment":"Write and test /workspace/hello.py. Return the file path and test result."}]}}
   ```

3. Wait for the assigned Task to finish. The coordinator gets a Task with the exact call for `step: delegate`. It runs that call itself to provision and assign all workers and waits for all their results before completing its own Task. Each assignee reports with `task` action `complete`, using **its own** Task ID and `currentSessionTurnAction: "end_turn"`. Completion tells the creator. Do not poll or send duplicate reports.
4. Collect what you need **before** cleanup. The original lead copies each output, for example `ctl node copy sandbox/build-a73-build /workspace/hello.py master /path/to/hello.py` (without a `master` Node, use `@agent` and a path in this Agent's folder, such as `docs/hello.py`), then destroys the entire team with `ctl node destroy sandbox/build-a73 --cascade --confirmation "destroy node sandbox/build-a73"`. Check the result for every worker and the root, then report the result and cleanup to the user. Completing Tasks archives temporary Sessions; it does not remove Nodes. On failure, inspect the actual Tasks and Nodes before retrying. Stop or cancel outstanding work first. A refused cascade removes nothing; on an interrupted one check the confirmed removals and refresh the list. Use a new team ID for the next assignment.

After Docker or the host restarts, the lead can start a stopped root with `ctl node ensure --provider-id sandbox --node-id sandbox/build-a73 --parameters @profile` and `values.profile` set to `{"profile":"team"}`. The coordinator can do the same for each stopped worker with its exact ID and original worker profile, e.g. `sandbox/build-a73-build` and `{"profile":"leaf"}`. Stopped containers retain their files. Check which commands finished before resuming. If the container was deleted, its files are gone; plan a new assignment.

The [team script](../scripts/team.py) contains the rules. The coordinator can provision the named children and delegate; it must also grant each worker's operations, because creator rules apply at every level. The worker can work only on its own exact Node, complete its own Task and message its parent. Both layers end with deny. Assignment needs permission to send to a child and completion needs permission to send to the parent. The lead's own policies must permit all these actions, including Node creation, `create_agent`, `create_child_session`, `run_skill`, Task creation and completion, communication in both directions and final destroy. If a global or inherited rule blocks one, report it without weakening the rule.

For a team that runs its own Docker Compose stack, give it a dedicated VM. Keep the host engine socket out of worker containers.

## Lasting roles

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
