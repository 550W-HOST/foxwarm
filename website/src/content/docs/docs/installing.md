---
title: Install Foxwarm
description: Install Foxwarm on Linux, WSL, macOS, Windows or Docker, then start, stop, update and locate your instance.
sidebar:
  order: 1
---

The Foxwarm server runs on **Linux x64** (including x64 WSL), **macOS arm64** (Apple Silicon) and **Windows x64**, or in Docker on Linux x64. On Windows and Apple Silicon Macs you can also use a desktop app ([Windows](#windows-desktop-app), [macOS](#macos-desktop-app)).

| Platform | Command |
| --- | --- |
| Linux x64 or x64 WSL | `curl -fsSL https://foxwarm.net/install-foxwarm.sh \| bash` |
| macOS, Apple Silicon | `curl -fsSL https://foxwarm.net/install-foxwarm.sh \| bash` |
| Windows x64, in PowerShell | `irm https://foxwarm.net/install-foxwarm.ps1 \| iex` |
| Docker | See [Docker](#docker) |

Run the command from the directory where you want Foxwarm installed. The installer downloads the latest prebuilt release, creates `./foxwarm` for the program and `./foxwarm-data` for configuration, conversations and Agent files, starts Foxwarm and prints the WebUI sign-in link. The program's `data_dir` file remembers the data location.

Nothing is compiled during installation. Existing TypeScript installations should follow the [migration guide](/docs/typescript-migration/).

## Packages

Each [release](https://github.com/550W-HOST/foxwarm/releases/latest) provides:

| Package | Use |
| --- | --- |
| [`foxwarm-linux-x64-native.tar.gz`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-linux-x64-native.tar.gz) | Linux server compiled to native code (default on Linux) |
| [`foxwarm-linux-x64.tar.gz`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-linux-x64.tar.gz) | Linux server; uses the installed ASP.NET Core 10 runtime |
| [`foxwarm-osx-arm64-native.tar.gz`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-osx-arm64-native.tar.gz) | Apple Silicon Mac server compiled to native code (default on macOS) |
| [`foxwarm-osx-arm64.tar.gz`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-osx-arm64.tar.gz) | Apple Silicon Mac server; uses the installed ASP.NET Core 10 runtime |
| [`foxwarm-win-x64-native.zip`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-win-x64-native.zip) | Windows server compiled to native code (default on Windows) |
| [`foxwarm-win-x64.zip`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-win-x64.zip) | Windows server; uses the installed ASP.NET Core 10 runtime |
| [`foxwarm-desktop-win-x64-setup.exe`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-desktop-win-x64-setup.exe) | Windows x64 desktop app installer; see [Windows desktop app](#windows-desktop-app) |
| [`foxwarm-desktop-win-x64.zip`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-desktop-win-x64.zip) | The same Windows desktop app as a portable ZIP |
| [`foxwarm-desktop-osx-arm64.zip`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-desktop-osx-arm64.zip) | Apple Silicon Mac desktop app; macOS 15 or later, see [macOS desktop app](#macos-desktop-app) |
| [`foxwarm-node-win-x64-setup.exe`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-node-win-x64-setup.exe) | Foxwarm Node for Windows x64, which connects this computer to a Foxwarm server as a Node; see [Foxwarm Node for Windows](#node-app-windows) |
| [`foxwarm-node-osx-arm64.zip`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-node-osx-arm64.zip) | Foxwarm Node for Apple Silicon Macs; macOS 15 or later, see [Foxwarm Node for macOS](#node-app-macos) |
| [`foxwarm-android-node.apk`](https://foxwarm.net/android) | Android Node app; Android 11 or later, sideload installation; see [Android Node](#android-node) |
| [`SHA256SUMS`](https://github.com/550W-HOST/foxwarm/releases/latest/download/SHA256SUMS) | Checksums of the release files |

Each release also includes:

- `foxwarm-code-<version>.fwassets`: the Code editor for server packages. The desktop apps already include it. When Code is missing, the WebUI's Code page shows the command that installs it.
- `native-cli-node-*`: the standalone [Node](/docs/nodes/) client for Linux, macOS and Windows. Node bootstrap commands download it for you.
- The Docker image `ghcr.io/550w-host/foxwarm`, tagged with the version (for example `0.9.4`), the minor version (`0.9`) and `latest`; see [Docker](#docker).

Older versions are on the [releases page](https://github.com/550W-HOST/foxwarm/releases); replace `latest/download` in a link with `download/v<version>` to fetch a specific version.

The installers use the native package; `--framework-dependent` (`-FrameworkDependent` on Windows) selects the package that uses the installed ASP.NET Core 10 runtime. The native packages replaced the self-contained ones, which also included .NET: on Linux in 0.9.4, on macOS and Windows in 0.9.6.

## Android Node

Scan this code on an Android 11 or later phone, or open [foxwarm.net/android](https://foxwarm.net/android), to download `foxwarm-android-node.apk`. Open the APK and allow your browser to install apps when prompted. This sideloaded app connects your phone as a Node and needs an existing Foxwarm server.

<a href="https://foxwarm.net/android"><img src="/android-download.svg" width="240" height="240" alt="QR code to download Foxwarm Android Node" /></a>

In the WebUI, switch to Full mode, open **Nodes → New nodes** at the top of the sidebar and choose **Android**. Create a credential, and scan the pairing QR code in step 2 with the app. Follow the app’s prompts to enable accessibility and connect.

Before installing, verify the signature with the Android SDK’s `apksigner verify --print-certs foxwarm-android-node.apk`. The signer certificate SHA-256 fingerprint is:

```text
F9:E3:C6:5A:44:F3:08:23:D2:FF:23:DE:F4:70:8F:6E:8B:0C:42:42:18:70:85:69:3C:72:45:36:D9:34:65:D6
```

Later releases use the same signing key and can update the app in place while keeping its data. If you installed a debug-signed development build, uninstall it before installing the release and pair again; uninstalling clears the saved credential.

<a id="node-app-windows"></a>

## Foxwarm Node for Windows

Foxwarm Node connects a Windows computer to an existing Foxwarm server as a Node, so Agents can run commands and work with files on it. It runs in the notification area and needs Windows 10 or 11 on x64.

Download [Foxwarm Node for Windows](https://foxwarm.net/node/windows). The app isn't signed yet, so Edge and Windows ask before you run it:

1. Edge holds the download and says the file isn't commonly downloaded. Point to the download, choose **⋯**, then **Keep**.
2. Edge asks you to make sure you trust the file (Publisher: Unknown). Open the arrow next to **Delete** and choose **Keep anyway**.
3. Open the downloaded file. If Windows says **Windows protected your PC**, choose **More info**, then **Run anyway**.

Setup installs Foxwarm Node for your Windows account, without administrator rights, into `%LOCALAPPDATA%\Programs\Foxwarm Node`, and adds it to the Start menu and to **Settings → Apps**. **Start Foxwarm Node when I sign in to Windows** is selected by default. Once installed, the app starts without these questions.

To connect this computer, open **Nodes → New nodes** in the WebUI (Full mode), choose **Windows**, **Foxwarm Node app** and **The one I'm using now**, check the name and choose **Connect**. When Edge asks whether to open Foxwarm Node, choose **Open**; Edge selects **Cancel** by default. Foxwarm Node names the server and the Node and asks you to confirm; choose **Connect**. Agents on that server can then run commands and read and change files on this computer without asking. To connect another computer, choose **Another computer** and **Create pairing code** in the WebUI, copy the code, then choose **Paste pairing code** in Foxwarm Node's menu on that computer. One computer can connect to up to five Foxwarm servers, as a Node on each: connect from another server's **New nodes** the same way. A pairing code from a server that is already connected replaces that connection.

Foxwarm Node keeps Agent files in `%USERPROFILE%\Foxwarm\agents` (for further servers, `%USERPROFILE%\Foxwarm\<server>\agents`), and its connections, settings and logs in `%LOCALAPPDATA%\Foxwarm\Node`. Its menu shows each connection and its running commands, and can pause a connection, pause all of them or stop commands; with several servers, each has its own submenu. When it shows **Update available**, choose it to download the new setup and run it; the update keeps the connections. To uninstall, select Foxwarm Node in **Settings → Apps**. Uninstall asks whether to remove this computer's connections too, and keeps the files in the Agent folders.

<a id="node-app-macos"></a>

## Foxwarm Node for macOS

Foxwarm Node connects a Mac to an existing Foxwarm server as a Node. It runs in the menu bar and needs macOS 15 or later on Apple Silicon; on an Intel Mac, use the [Node client](/docs/nodes/) instead.

Download [Foxwarm Node for macOS](https://foxwarm.net/node/macos), open the ZIP and drag **Foxwarm Node** to **Applications**, then open it from there. Started from Downloads, it asks to be moved first. The app isn't signed or notarized yet, so macOS blocks its first start:

1. macOS says **“Foxwarm Node” Not Opened**. Choose **Done**.
2. Open **System Settings → Privacy & Security**. In **Security**, next to **“Foxwarm Node” was blocked to protect your Mac.**, choose **Open Anyway**.
3. macOS asks **Open “Foxwarm Node”?** Choose **Open Anyway** and confirm with Touch ID or your password.

If you prefer Terminal, remove the quarantine from the app you decided to trust instead: `xattr -dr com.apple.quarantine "/Applications/Foxwarm Node.app"`.

To connect this Mac, open **Nodes → New nodes** in the WebUI (Full mode), choose **macOS**, **Foxwarm Node app** and **The one I'm using now**, check the name and choose **Connect**. When Safari asks **Do you want to allow this website to open “Foxwarm Node”?**, choose **Allow**; **Always Allow** skips this question for that server next time. Foxwarm Node names the server and the Node and asks you to confirm; choose **Connect**. To connect another Mac, choose **Another computer** and **Create pairing code** in the WebUI, copy the code, then choose **Paste pairing code** in Foxwarm Node's menu on that Mac. One Mac can connect to up to five Foxwarm servers, as a Node on each: connect from another server's **New nodes** the same way. A pairing code from a server that is already connected replaces that connection; with several servers, each has its own submenu.

macOS asks before a command or file operation from Foxwarm Node uses your Documents, Desktop or Downloads folder or a removable or network volume, or before a command controls another app; the Agent waits until you answer. Agent files are in `~/Foxwarm/agents` (for further servers, `~/Foxwarm/<server>/agents`), outside those folders. To let Agents use protected folders without asking, turn on Foxwarm Node in **System Settings → Privacy & Security → Full Disk Access**. Because the app isn't signed, macOS may ask again after an update.

Foxwarm Node keeps its connections and settings in `~/Library/Application Support/Foxwarm/Node` and its logs in `~/Library/Logs/Foxwarm Node`. When its menu shows **Update available**, choose it to download the new version, quit Foxwarm Node, replace the app in Applications and open it again; macOS asks as on the first start. To uninstall, choose **More → Uninstall Foxwarm Node…** in its menu. It asks whether to remove this Mac's connections too, keeps the files in the Agent folders and moves the app to the Trash. If you deleted the app yourself, also delete `~/Library/LaunchAgents/net.foxwarm.node.plist` and the two folders above.

## Requirements

| | Linux x64 / WSL | macOS arm64 | Windows x64 |
| --- | --- | --- | --- |
| tmux (optional, preferred for background start) | ✓ | ✓ | — |
| curl or wget, tar | ✓ | included with macOS | — |
| sha256sum or shasum | ✓ | shasum is included | — |
| ICU and OpenSSL libraries (present on most Linux systems) | ✓ | uses macOS system libraries | — |
| ASP.NET Core 10 runtime | only for the framework-dependent package | only for the framework-dependent package | only for the framework-dependent package |

Linux packages, including semantic history search, need glibc 2.34 or later (for example Ubuntu 22.04, Debian 12, RHEL 9).

Optional tools used by some features:

- **Node.js** on `PATH` prepares chart, image and React artifacts that agents show in the WebUI, and runs the `browser_*` tools. Everything else works without it.
- **Chromium or Chrome** for the `browser_*` tools, which are available on a machine only when both Node.js and a browser are installed. Select a browser with `PUPPETEER_EXECUTABLE_PATH`, or install one under a common name. Foxwarm keeps the browser's own sandbox on; where Chromium cannot create one (running as root, restricted containers), point `PUPPETEER_EXECUTABLE_PATH` at a launcher script suited to that environment.
- **Git** for the Code workbench's source control view.

## Linux x64 or x64 WSL

```bash
curl -fsSL https://foxwarm.net/install-foxwarm.sh | bash
```

To choose directories or a release:

```bash
curl -fsSL https://foxwarm.net/install-foxwarm.sh | bash -s -- \
  --dir "$PWD/foxwarm" \
  --data-dir "$PWD/foxwarm-data" \
  --version 0.14.0
```

`--package FILE` installs an already downloaded package, and `--no-start` installs without starting. You can read the [installer](https://github.com/550W-HOST/foxwarm/blob/main/install-foxwarm.sh) before running it.

To switch an existing installation to another package, rerun the installer with `--native` or `--framework-dependent`, or with `--package FILE` of the other type. Its program directory, data and configuration stay the same.

### Moving from the self-contained Linux package

Since 0.9.4 the native package replaces `foxwarm-linux-x64-self-contained.tar.gz`. An installation of the self-contained package switches to the native package at its next update and keeps its data and configuration. Later updates stay on the native package.

- To update through 0.9.4, run `./foxwarm/foxwarmctl update 0.9.4`. The 0.9.4 release also publishes the native package under the old name for this; run `update` again afterwards to reach later releases.
- Releases after 0.9.4 don't publish that name, so a plain `update` of such an installation fails. To update it directly to 0.9.5 or later, rerun the installer from the directory you originally installed from, with the same `--dir` if you used one:

```bash
curl -fsSL https://foxwarm.net/install-foxwarm.sh | bash
```

The installer downloads the native package, checks your data with it while the old release keeps running, then switches and restarts Foxwarm.

## macOS (Apple Silicon)

Requires **macOS 15 or later**. Intel Macs are not supported. The [macOS desktop app](#macos-desktop-app) is a separate download.

```bash
curl -fsSL https://foxwarm.net/install-foxwarm.sh | bash
```

The same options as Linux apply, including `--native` and `--framework-dependent`. No Homebrew ICU or OpenSSL installation is needed. Install tmux if you want an attachable console; otherwise Foxwarm starts in the background with file logs.

The packages are tested on macOS 15 on Apple Silicon. Semantic history search and the browser tool are included but not yet verified on macOS.

Since 0.9.6 the native package replaces `foxwarm-osx-arm64-self-contained.tar.gz`. A self-contained installation switches to the native package at its next update and keeps its data and configuration; the 0.9.6 release publishes the native package under the old name for this. After 0.9.6, a plain `update` of a self-contained installation fails; rerun the installer instead, with the same `--dir` if you used one.

These packages are not signed or notarized for distribution. The curl installer does not add quarantine, but archives downloaded with a browser can be quarantined by Gatekeeper. After verifying the archive against the release's `SHA256SUMS` and deciding to trust it, remove quarantine from that archive before installing it:

```bash
xattr -d com.apple.quarantine foxwarm-osx-arm64-native.tar.gz
curl -fsSLO https://foxwarm.net/install-foxwarm.sh
bash install-foxwarm.sh --package foxwarm-osx-arm64-native.tar.gz
```

If you already extracted the archive and Gatekeeper blocks its executables, clear quarantine only on that extracted package with `xattr -dr com.apple.quarantine /path/to/extracted-package`. Do not disable Gatekeeper system-wide.

## Windows PowerShell

```powershell
irm https://foxwarm.net/install-foxwarm.ps1 | iex
```

The installer starts Foxwarm in the background and opens the WebUI when it is ready. To read the script first or choose options, download it:

```powershell
Invoke-WebRequest https://foxwarm.net/install-foxwarm.ps1 -OutFile install-foxwarm.ps1
.\install-foxwarm.ps1 -InstallDir .\foxwarm -DataDir .\foxwarm-data
```

It also accepts `-Version`, `-Package FILE`, `-Native`, `-FrameworkDependent` and `-NoStart`. As on Linux, rerunning it with `-Native`, `-FrameworkDependent` or a `-Package` of the other type switches an existing installation and keeps its data. If script execution is blocked, run the downloaded file with `powershell -ExecutionPolicy Bypass -File .\install-foxwarm.ps1`.

Since 0.9.6 the native package replaces `foxwarm-win-x64-self-contained.zip`, the same way as on [macOS](#macos-apple-silicon): a self-contained installation moves to the native package with its next update to 0.9.6, or by rerunning the installer.

## Windows desktop app

Download [`foxwarm-desktop-win-x64-setup.exe`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-desktop-win-x64-setup.exe) from the [latest release](https://github.com/550W-HOST/foxwarm/releases/latest) and run it. It installs Foxwarm for your Windows account, without administrator rights, into `%LOCALAPPDATA%\Programs\Foxwarm`, and adds it to the Start menu and to **Settings → Apps**. Select **Start Foxwarm when I sign in to Windows** if Foxwarm should start in the tray when you sign in.

Foxwarm runs inside a window with a tray icon. Closing the window keeps it running in the tray; **Exit** in the tray icon's menu stops it. It keeps its data under `%LOCALAPPDATA%\Foxwarm\Desktop`. It needs the Microsoft Edge WebView2 Runtime, which Windows 10 and 11 normally include; if it is missing, Setup says so and offers Microsoft's download page. The desktop app listens only on this computer; install the server if other devices should connect.

To update, run the setup of the new release. It exits the running Foxwarm first and keeps your data and the sign-in choice.

To uninstall, select Foxwarm in **Settings → Apps** and uninstall it. This exits Foxwarm if it is running and removes the program, its Start menu entry and the sign-in start. Your data stays in `%LOCALAPPDATA%\Foxwarm\Desktop`; delete that folder to remove it too.

### Portable ZIP

[`foxwarm-desktop-win-x64.zip`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-desktop-win-x64.zip) contains the same app without installation: extract it and open **Foxwarm.Desktop.exe**. To update, exit Foxwarm from the tray and replace the extracted folder. The portable app and an installed one use the same data, and only one of them runs at a time; exit one before starting the other.

## macOS desktop app

Download [`foxwarm-desktop-osx-arm64.zip`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-desktop-osx-arm64.zip) from the [latest release](https://github.com/550W-HOST/foxwarm/releases/latest). It requires macOS 15 or later on Apple Silicon. The app is not signed or notarized for distribution, so a browser download is quarantined by Gatekeeper. After verifying the archive against the release's `SHA256SUMS` and deciding to trust it, remove quarantine from that archive and extract **Foxwarm.app** into Applications:

```bash
xattr -d com.apple.quarantine foxwarm-desktop-osx-arm64.zip
ditto -x -k foxwarm-desktop-osx-arm64.zip /Applications
```

If you already extracted the app and Gatekeeper blocks it, clear quarantine only on the app with `xattr -dr com.apple.quarantine /Applications/Foxwarm.app`.

Foxwarm.app runs Foxwarm inside a window and keeps its data under `~/Library/Application Support/Foxwarm/Desktop`. Closing the window keeps Foxwarm running; **Quit Foxwarm** in its menu stops it. Like the Windows app, it listens only on this computer and includes the Code editor.

## Open the WebUI

Use the sign-in link printed by the installer, typically:

```text
http://127.0.0.1:3001/#token=...
```

If you no longer have it, print it again with `./foxwarm/foxwarmctl link` (`.\foxwarm\foxwarmctl.cmd link` on Windows), or read the token from `state/token` in your data directory. Treat the token and the link like a password.

<a id="other-devices"></a>

A new installation listens on port 3001 of this computer only. To let other devices connect, open the WebUI on this computer, go to **Nodes › New nodes** and turn on **Allow other devices to connect**. It takes effect at once and stays on after a restart; without a network connection, it waits for the restart. If this computer moves to another network, turn the switch off and on again to use the new address. Every device on the same network can then open the sign-in page, and the connection isn't encrypted, so use it only on a network you trust. Turning it off takes effect after a [restart](#restart).

The switch isn't shown where Foxwarm is reached another way: when `url` is set to anything other than this computer's own `localhost` or `127.0.0.1`, in a container, in the desktop app, or on a computer with a public IP address of its own. If other devices can already connect when the computer gets a public IP address, the switch stays so that you can turn it off; then [restart](#restart) Foxwarm. For access over the internet, use a [reverse proxy](#reverse-proxy) with HTTPS.

The switch edits `bot.httpHost` in `state/config.yaml`. You can also set it yourself and restart:

```yaml
bot:
  httpPort: 3001
  httpHost: 0.0.0.0   # also accept other devices; 127.0.0.1 accepts only this computer
```

Without a `bot.httpHost` setting, Foxwarm listens on all network addresses (`0.0.0.0`). Installations created by earlier installers and the Docker image work this way; updating an installation never changes its address or its `config.yaml`. Anyone who can reach the port still needs the token.

`httpHost` takes an IPv4 or IPv6 address of this computer, such as `127.0.0.1`, `::1` or one of its LAN addresses. Host names, including `localhost`, are not accepted. The desktop app ignores both settings.

<a id="reverse-proxy"></a>

### Behind a reverse proxy

When a reverse proxy or tunnel serves Foxwarm under another address, set that public address as `url` in `state/config.yaml`:

```yaml
url: https://foxwarm.example.com/
```

Alternatively, have the proxy pass the original `Host` header, or send it as `X-Forwarded-Host`. Without either, Foxwarm can't tell that a request comes from its own page: the WebUI loads, but actions that change something, such as saving settings, fail with `403`. Keep any path prefix in `url`, for example `https://example.com/foxwarm/`.

The WebUI can't be embedded in a frame on another site; it only allows frames from its own address.

On a new installation, Foxwarm opens **Connect a model**. Follow [Set up your first model](/docs/model-setup/) to connect a provider.

<a id="restart"></a>

## Start, stop, update and inspect

The installer places `foxwarmctl` in the program directory:

| Action | Linux, WSL, macOS | Windows |
| --- | --- | --- |
| Start in the background | `./foxwarm/foxwarmctl start` | `.\foxwarm\foxwarmctl.cmd start` |
| Stop | `./foxwarm/foxwarmctl stop` | `.\foxwarm\foxwarmctl.cmd stop` |
| Restart | `./foxwarm/foxwarmctl restart` | `.\foxwarm\foxwarmctl.cmd restart` |
| Status | `./foxwarm/foxwarmctl status` | `.\foxwarm\foxwarmctl.cmd status` |
| Print the sign-in link | `./foxwarm/foxwarmctl link` | `.\foxwarm\foxwarmctl.cmd link` |
| Update to the latest release | `./foxwarm/foxwarmctl update` | `.\foxwarm\foxwarmctl.cmd update` |
| Watch the console | `./foxwarm/foxwarmctl attach` | logs under `state\logs` |
| Run in the foreground | `./foxwarm/foxwarmctl run` | `.\foxwarm\foxwarmctl.cmd run` |
| Show the installed release | `./foxwarm/foxwarmctl version` | `.\foxwarm\foxwarmctl.cmd version` |

On Linux and macOS, start uses the tmux session `foxwarm` when tmux is available (`FOXWARM_TMUX_SESSION` changes the name); detach with <kbd>Ctrl</kbd>+<kbd>b</kbd>, then <kbd>d</kbd>. Without tmux, Foxwarm starts as a detached background process and keeps running when the terminal or SSH connection closes. `attach` then shows the paths of `state/logs/foxwarm.stdout.log` and `foxwarm.stderr.log` in the data directory. `status` reports the PID and launch mode. Both modes keep a `foxwarm.pid` file in the program directory; stale PID files are ignored. Stop waits up to 60 seconds for running work to finish, then ends the process.

`update` downloads and checks the new release while the old one keeps running, then stops Foxwarm, switches to the new release, starts it again if it was running and removes the old release. Add a version, such as `update 0.14.0`, to install a specific release; it must publish the package type you have installed, because `update` keeps that type. Rerunning the installer on an existing installation also updates it, and can switch the package type (see [Linux](#linux-x64-or-x64-wsl)), but it starts Foxwarm at the end even if it was stopped. Add `--no-start` (`-NoStart` on Windows) to keep it stopped. See [data, updates, and backups](/docs/data-upgrades-backups/) before upgrading important data.

Logs are under `state/logs/` in the data directory.

## Docker

The image runs the native Linux build of Foxwarm and includes Node.js and Chromium:

```bash
mkdir -p foxwarm-data
sudo chown 1000:1000 foxwarm-data
curl -fsSLO https://foxwarm.net/seccomp-chromium.json
docker run -d --name foxwarm --init -p 3001:3001 \
  --security-opt seccomp=seccomp-chromium.json \
  --shm-size 1g -v "$PWD/foxwarm-data:/data" \
  ghcr.io/550w-host/foxwarm:latest
```

The container runs Foxwarm as the non-root `node` user (uid 1000) with passwordless `sudo`, so Agents can still install packages. The mounted data directory must be writable by uid 1000; Foxwarm does not change its ownership and refuses to start otherwise. A data directory written by an earlier image that ran as root needs a one-time `sudo chown -R 1000:1000 foxwarm-data` before upgrading. The seccomp profile, a copy of the repository's [`docker/seccomp-chromium.json`](https://github.com/550W-HOST/foxwarm/blob/main/docker/seccomp-chromium.json), is Docker's default plus the namespace calls Chromium's sandbox needs, so browser tools work with the sandbox on and without extra capabilities. Without it, the first browser call fails with a sandbox error.

Open `http://localhost:3001/` using the token from `foxwarm-data/state/token`. Tags follow releases, such as `0.9.0`, `0.9` and `latest`; to update, pull the new image and recreate the container. First-run model setup works the same way as a local installation.

The repository's `docker-compose.yml` runs the same image with a healthcheck, plus an optional paired sandbox Node built from the checkout:

```bash
git clone https://github.com/550W-HOST/foxwarm.git foxwarm
cd foxwarm
mkdir -p foxwarm-data/state foxwarm-data/agents
sudo chown -R 1000:1000 foxwarm-data
docker compose up -d foxwarm
```

If you change `bot.httpPort`, update the port mapping and healthcheck as well. Leave `bot.httpHost` at its default in the container; a loopback address there is unreachable through the port mapping. For a model or embedding service on the Docker host, use a host-reachable address; `localhost` inside Foxwarm's container refers to that container.

## Optional components

- **Semantic history search:** disabled by default. It needs an embedding service; see [search requirements](/docs/history-search/#enable-semantic-search).
- **Code workbench:** the desktop apps include the editor; the server packages and the Docker image don't. Each release publishes it as `foxwarm-code-<version>.fwassets` (see [Packages](#packages)). On a server installation without Code, the WebUI's Code page shows a command to run on the computer running Foxwarm: it downloads that file, checks it against the release's `SHA256SUMS` and installs it, and Code works after a page reload. To build the workbench from source instead, see the [workbench setup](https://github.com/550W-HOST/foxwarm/blob/main/packages/vscode-web/README.md).
- **HEIC/HEIF images:** require additional native decoders. See [image prerequisites](https://github.com/550W-HOST/foxwarm/blob/main/docs/native-image-prerequisites.md). PNG/JPEG use the bundled image support.

## Running from source

For development, run a source checkout instead of a release. The [development guide](https://github.com/550W-HOST/foxwarm/blob/main/docs/development.md) lists the build tools it needs:

```bash
git clone https://github.com/550W-HOST/foxwarm.git foxwarm
cd foxwarm
mkdir -p ../foxwarm-data
printf "%s\n" "$PWD/../foxwarm-data" > data_dir
npm start
```

`npm start` builds the checkout and starts it in tmux; `npm run restart` rebuilds and restarts, and `npm run stop` stops it. On Windows use `npm run start:windows`, `restart:windows`, `stop:windows` and `status:windows`. For source changes and tests, see the repository's [development guide](https://github.com/550W-HOST/foxwarm/blob/main/docs/development.md).
