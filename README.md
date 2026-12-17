# Foxwarm 🦊

Foxwarm is a self-hosted runtime for AI agents. It combines persistent conversations, Agent memory, tool calling, and a WebUI with optional messaging Channels and execution Nodes.

[Website](https://foxwarm.net/) · [Documentation](https://foxwarm.net/docs/)

## What you can do

- Work with agents in the WebUI, with chat, files, code, and terminals in one place.
- Give each Agent its own workspace, memory, and Skills, and use separate Sessions for different tasks.
- Keep long conversations usable with layered context compaction and recall. Semantic history search is optional.
- Run file and shell tools locally or on configured Nodes, and connect tools through MCP.
- Use OpenAI-compatible or Anthropic model providers, including local gateways.

## Get started

Install Foxwarm on **Linux x64** (including x64 WSL), **macOS 15 or later on Apple Silicon** or **Windows x64**. The installers download a prebuilt [release](https://github.com/550W-HOST/foxwarm/releases); nothing is compiled. They start Foxwarm in the background, on Linux and macOS in tmux when it is available. Windows and Apple Silicon Macs also have a desktop app, and a [container image](#docker) is available.

### Linux x64, x64 WSL or macOS on Apple Silicon

```bash
curl -fsSL https://foxwarm.net/install-foxwarm.sh | bash
```

### Windows PowerShell

```powershell
irm https://foxwarm.net/install-foxwarm.ps1 | iex
```

For a new installation, the installer creates `./foxwarm` for the program and `./foxwarm-data` for data, then starts Foxwarm and prints a WebUI sign-in link. The program's `data_dir` file remembers the data location. `foxwarm/foxwarmctl` (`foxwarmctl.cmd` on Windows) starts, stops and updates the installation.

### First steps

1. Open the printed sign-in link. Treat it like a password.
2. In **Connect a model**, choose your service, paste your API key, select **List models** and then **Save and continue**.
3. Choose **Simple** or **Full** mode and start chatting.

The [quick start](https://foxwarm.net/docs/quick-start/) walks through these steps, and the [installation guide](https://foxwarm.net/docs/installing/) covers packages, requirements, custom paths, the desktop apps and control commands. The installer scripts are available to inspect: [Bash](install-foxwarm.sh) and [PowerShell](install-foxwarm.ps1). Existing TypeScript installations should follow the [migration guide](https://foxwarm.net/docs/typescript-migration/).

## Documentation

The [documentation site](https://foxwarm.net/docs/) covers installation, model setup, everyday use and administration, in English and [Chinese](https://foxwarm.net/zh/docs/). Good places to continue:

- [How Foxwarm works](https://foxwarm.net/docs/how-it-works/): the server, Agents, Sessions, Nodes and Channels
- [Using the WebUI](https://foxwarm.net/docs/webui/)
- [Model options and routing](https://foxwarm.net/docs/model-options/)
- [Agents, Sessions, and memory](https://foxwarm.net/docs/agents-sessions-memory/)
- [Nodes](https://foxwarm.net/docs/nodes/) and [Channels](https://foxwarm.net/docs/channels/)
- [Access control](https://foxwarm.net/docs/access-control/) and [external MCP clients](https://foxwarm.net/docs/mcp-inbound/)
- [Data, updates, and backups](https://foxwarm.net/docs/data-upgrades-backups/)
- [ToolScript examples](skills/toolscript-automation/examples/README.md)

## Docker

```bash
mkdir -p foxwarm-data
sudo chown 1000:1000 foxwarm-data
curl -fsSLO https://foxwarm.net/seccomp-chromium.json
docker run -d --name foxwarm --init -p 3001:3001 \
  --security-opt seccomp=seccomp-chromium.json \
  --shm-size 1g -v "$PWD/foxwarm-data:/data" \
  ghcr.io/550w-host/foxwarm:latest
```

The Linux x64 image runs the native Linux release package and includes Node.js and Chromium. Data is mounted at `/data`; the default port is 3001. Foxwarm runs as the non-root uid 1000 with passwordless `sudo`, so the data directory must be writable by that user, and browser tools need the seccomp profile shown above, a copy of [`docker/seccomp-chromium.json`](docker/seccomp-chromium.json). The repository's `docker-compose.yml` runs the same image with it; `docker build .` builds it from a checkout. See the [Docker installation steps](https://foxwarm.net/docs/installing/#docker). Optional Code workbench and HEIC/HEIF support need additional assets.

## Development

To build from source:

```bash
git clone https://github.com/550W-HOST/foxwarm.git foxwarm
cd foxwarm
npm run build-all
npm run start:notmux
```

`node scripts/release/package.mjs --build-assets --output dist` builds every release package; see [release packages](docs/releasing.md).

See the [development guide](docs/development.md) and [local test guide](docs/testing.md) for the workflow and test commands. The repository's [Code Index](docs/code-index/overview.md) maps the implementation and records design decisions. Read the relevant entries before changing source, update them with affected behavior, and run `npm run quality:code-index`.

## License

[MIT](LICENSE)
