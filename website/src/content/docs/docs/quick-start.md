---
title: Quick start
description: Install Foxwarm, add a model and give an agent its first task.
---

This page takes the shortest path to a working agent. Each step links to the full guide if you need more options.

## 1. Install

Run the command for your platform from the directory where you want Foxwarm's program and data directories created.

**Linux x64, x64 WSL or macOS on Apple Silicon**

```bash
curl -fsSL https://foxwarm.net/install-foxwarm.sh | bash
```

**Windows x64 (PowerShell)**

```powershell
irm https://foxwarm.net/install-foxwarm.ps1 | iex
```

**Docker (Linux x64)**

```bash
mkdir -p foxwarm-data
sudo chown 1000:1000 foxwarm-data
curl -fsSLO https://foxwarm.net/seccomp-chromium.json
docker run -d --name foxwarm --init -p 3001:3001 \
  --security-opt seccomp=seccomp-chromium.json \
  --shm-size 1g -v "$PWD/foxwarm-data:/data" \
  ghcr.io/550w-host/foxwarm:latest
```

The installers download a prebuilt release; nothing is compiled. Windows and Apple Silicon Macs also have a desktop app that runs Foxwarm in a window, for use on that computer only ([Windows](/docs/installing/#windows-desktop-app), [macOS](/docs/installing/#macos-desktop-app)). See [Install Foxwarm](/docs/installing/) for packages and requirements.

When the installer finishes, it starts Foxwarm and prints a sign-in link such as `http://localhost:3001/#token=...`. Treat that link like a password.

With Docker, `docker run` doesn't print a sign-in link. Once the container is running, read the token with `sudo cat foxwarm-data/state/token` and open `http://localhost:3001/#token=<token>`.

## 2. Add a model

Open the sign-in link. A new installation first shows **Connect a model**. If the page offers **Use your ChatGPT plan**, you can choose **Continue with ChatGPT**, sign in and pick models without an API key; see [Use your ChatGPT plan](/docs/model-setup/#use-your-chatgpt-plan). With an API key:

1. Choose your service, for example **OpenAI** or **Anthropic**. For a local server, a gateway or any other compatible endpoint, choose **Other service** and enter its **Base URL** and **API type**.
2. Paste your API key and select **List models**. Foxwarm checks the key, shows **Connected** with the number of models found and selects the recommended ones.
3. Check the **Default model**, then select **Save and continue**.

Foxwarm then asks how you want to use it. **Simple** is one conversation where longer work runs in the background; **Full** is the complete workspace with several conversations side by side, files, terminals and every setting. You can switch at any time; see [Simple and Full mode](/docs/webui/#simple-and-full-mode). To change models later, choose **Model** in the **Foxwarm** menu at the bottom left of the sidebar in Simple mode, or open **Management › Models** in Full mode.

Prefer YAML? Choose **Edit YAML instead** on the first page and paste a provider configuration, for example:

```yaml
default: my-provider/my-model
providers:
  my-provider:
    providerType: openai-completions   # or openai-responses, anthropic
    baseUrl: https://api.example.com/v1
    apiKey: replace-with-your-key
    models:
      - my-model
```

[Set up your first model](/docs/model-setup/) explains each field.

## 3. Give an agent a task

After the first save, Foxwarm creates the `main` Agent's default Session `main` and opens it. It starts with a short welcome that explains Agents and Sessions and asks what to call you. Reply to it: your answer is also the first live test of the provider connection, and the Agent remembers what you tell it. When you say what you want to use Foxwarm for, it suggests a way to start, such as an Agent for a long project or a timer for something regular, and sets it up only if you agree. In Simple mode it keeps to this one conversation. You can also skip that and give it something real, in a directory you are happy for it to work in:

```text
Look at ~/projects/my-app. Run the tests and tell me which ones fail and why. Don't change anything yet.
```

You will see the agent's tool calls and results in the conversation. Commands run without asking you first. If you want to confirm each command before it runs, ask the agent to add an approval rule; [Access control](/docs/access-control/#confirm-every-command) shows the rule. The Session keeps its history, so you can come back later and continue where you left off, even after a restart.

## Where to go next

- [How Foxwarm works](/docs/how-it-works/): the server, Agents, Sessions, Nodes and Channels.
- [Agents, Sessions and memory](/docs/agents-sessions-memory/): give an agent lasting instructions and project knowledge.
- [Nodes](/docs/nodes/): run tools on another machine.
- [Channels and group chats](/docs/channels/): reach your agent from a chat app.
