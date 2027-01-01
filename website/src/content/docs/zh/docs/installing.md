---
title: 安装 Foxwarm
description: 在 Linux、WSL、macOS、Windows 或 Docker 上安装 Foxwarm，以及启动、停止、更新和定位实例。
---

Foxwarm 服务器支持 **Linux x64**（包括 x64 WSL）、**macOS arm64**（Apple Silicon）和 **Windows x64**，也可以在 Linux x64 上用 Docker 运行。Windows 和 Apple Silicon Mac 上还可以使用桌面版（[Windows](#windows-桌面版)、[macOS](#macos-桌面版)）。

| 平台 | 命令 |
| --- | --- |
| Linux x64 或 x64 WSL | `curl -fsSL https://foxwarm.net/install-foxwarm.sh \| bash` |
| macOS（Apple Silicon） | `curl -fsSL https://foxwarm.net/install-foxwarm.sh \| bash` |
| Windows x64（PowerShell） | `irm https://foxwarm.net/install-foxwarm.ps1 \| iex` |
| Docker | 见 [Docker](#docker) |

在你想安装 Foxwarm 的目录下运行命令。安装脚本会下载最新的预编译版本，创建 `./foxwarm` 存放程序、`./foxwarm-data` 存放配置、对话和 Agent 文件，然后启动 Foxwarm 并输出 WebUI 登录链接。程序目录里的 `data_dir` 文件会记住数据位置。

安装过程不编译任何东西。已有的 TypeScript 版安装请参考[迁移指南](/zh/docs/typescript-migration/)。

## 安装包

每个 [Release](https://github.com/550W-HOST/foxwarm/releases/latest) 提供：

| 安装包 | 用途 |
| --- | --- |
| [`foxwarm-linux-x64-native.tar.gz`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-linux-x64-native.tar.gz) | Linux 服务器，编译为原生程序（Linux 默认） |
| [`foxwarm-linux-x64.tar.gz`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-linux-x64.tar.gz) | Linux 服务器，使用系统已安装的 ASP.NET Core 10 运行时 |
| [`foxwarm-osx-arm64-native.tar.gz`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-osx-arm64-native.tar.gz) | Apple Silicon Mac 服务器，编译为原生程序（macOS 默认） |
| [`foxwarm-osx-arm64.tar.gz`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-osx-arm64.tar.gz) | Apple Silicon Mac 服务器，使用系统已安装的 ASP.NET Core 10 运行时 |
| [`foxwarm-win-x64-native.zip`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-win-x64-native.zip) | Windows 服务器，编译为原生程序（Windows 默认） |
| [`foxwarm-win-x64.zip`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-win-x64.zip) | Windows 服务器，使用系统已安装的 ASP.NET Core 10 运行时 |
| [`foxwarm-desktop-win-x64-setup.exe`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-desktop-win-x64-setup.exe) | Windows x64 桌面版安装程序，见 [Windows 桌面版](#windows-桌面版) |
| [`foxwarm-desktop-win-x64.zip`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-desktop-win-x64.zip) | 同一 Windows 桌面版的便携版 ZIP |
| [`foxwarm-desktop-osx-arm64.zip`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-desktop-osx-arm64.zip) | Apple Silicon Mac 桌面版；需要 macOS 15 或更新版本，见 [macOS 桌面版](#macos-桌面版) |
| [`foxwarm-node-win-x64-setup.exe`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-node-win-x64-setup.exe) | Windows x64 版 Foxwarm Node，把这台电脑作为节点连接到 Foxwarm 服务器，见 [Windows 版 Foxwarm Node](#node-app-windows) |
| [`foxwarm-node-osx-arm64.zip`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-node-osx-arm64.zip) | Apple Silicon Mac 版 Foxwarm Node；需要 macOS 15 或更新版本，见 [macOS 版 Foxwarm Node](#node-app-macos) |
| [`foxwarm-android-node.apk`](https://foxwarm.net/android) | Android Node 应用；需要 Android 11 或更新版本，通过 APK 侧载安装，见 [Android Node](#android-node) |
| [`SHA256SUMS`](https://github.com/550W-HOST/foxwarm/releases/latest/download/SHA256SUMS) | Release 中各文件的校验和 |

每个 Release 还包含：

- `foxwarm-code-<版本>.fwassets`：服务器安装包使用的 Code 编辑器，桌面版已自带。缺少 Code 时，WebUI 的 Code 页面会给出安装命令。
- `native-cli-node-*`：Linux、macOS 和 Windows 的独立[节点](/zh/docs/nodes/)客户端，Node 的引导命令会自动下载。
- Docker 镜像 `ghcr.io/550w-host/foxwarm`，标签有完整版本号（如 `0.9.4`）、次版本号（`0.9`）和 `latest`，见 [Docker](#docker)。

旧版本见 [Releases 页面](https://github.com/550W-HOST/foxwarm/releases)；把链接里的 `latest/download` 换成 `download/v<版本>` 即可下载指定版本。

安装脚本使用原生安装包；`--framework-dependent`（Windows 上为 `-FrameworkDependent`）选择使用系统 ASP.NET Core 10 运行时的安装包。原生安装包取代了同样不需要安装 .NET 的自带运行时安装包：Linux 从 0.9.4 起，macOS 和 Windows 从 0.9.6 起。

## Android Node

在 Android 11 或更新版本的手机上扫描二维码，或打开 [foxwarm.net/android](https://foxwarm.net/android)，下载 `foxwarm-android-node.apk`。打开 APK，并按提示允许浏览器安装应用。此应用把手机连接为 Node；需要已有的 Foxwarm 服务器。

<a href="https://foxwarm.net/android"><img src="/android-download.svg" width="240" height="240" alt="下载 Foxwarm Android Node 的二维码" /></a>

在 WebUI 中切换到完整模式，点侧栏顶部的**节点 → 添加节点**，选择 **Android**。创建凭据后，用应用扫描第二步的配对二维码。按应用提示启用无障碍服务并连接。

安装前，可用 Android SDK 的 `apksigner verify --print-certs foxwarm-android-node.apk` 验证签名。签名证书的 SHA-256 指纹为：

```text
F9:E3:C6:5A:44:F3:08:23:D2:FF:23:DE:F4:70:8F:6E:8B:0C:42:42:18:70:85:69:3C:72:45:36:D9:34:65:D6
```

后续 Release 使用同一签名密钥，可直接安装更新并保留应用数据。若已安装使用调试密钥签名的开发版，需要先卸载再安装正式版，然后重新配对；卸载会清除保存的凭据。

<a id="node-app-windows"></a>

## Windows 版 Foxwarm Node

Foxwarm Node 把 Windows 电脑作为节点连接到已有的 Foxwarm 服务器，让 Agent 在这台电脑上运行命令、处理文件。它在通知区域中运行，需要 x64 的 Windows 10 或 11。

下载 [Windows 版 Foxwarm Node](https://foxwarm.net/node/windows)。应用暂未签名，Edge 和 Windows 会在运行前询问：

1. Edge 会拦截下载，提示此文件不常被下载。指向该下载项，选择 **⋯**，然后选择**保留**。
2. Edge 提示请确认你信任此文件（发布者：未知）。展开**删除**旁的箭头，选择**仍然保留**。
3. 打开下载的文件。如果 Windows 提示 **Windows 已保护你的电脑**，选择**更多信息**，然后选择**仍要运行**。

安装程序为当前 Windows 账户安装 Foxwarm Node，不需要管理员权限，安装位置是 `%LOCALAPPDATA%\Programs\Foxwarm Node`，并在开始菜单和**设置 → 应用**中添加它。**登录 Windows 时启动 Foxwarm Node** 默认已勾选。安装后，应用启动时不再出现这些询问。

要连接这台电脑，在 WebUI（完整模式）中点侧栏顶部的**节点 → 添加节点**，选择 **Windows**、**Foxwarm Node 应用**和**正在用的这台**，确认名称后选择**连接**。Edge 询问是否打开 Foxwarm Node 时，选择**打开**；Edge 默认选中的是**取消**。Foxwarm Node 会显示服务器和节点名称并请你确认，选择**连接**。此后，该服务器上的 Agent 无需询问即可在这台电脑上运行命令、读取和修改文件。要连接另一台电脑，在 WebUI 中选择**另一台电脑**，点**创建配对码**并复制，再在那台电脑上的 Foxwarm Node 菜单中选择**粘贴配对码**。一台电脑最多可以连接 5 个 Foxwarm 服务器，在每个服务器上各是一个节点：在另一个服务器的**添加节点**中按同样的步骤连接即可。来自已连接服务器的配对码会替换该服务器的连接。

Foxwarm Node 把 Agent 文件保存在 `%USERPROFILE%\Foxwarm\agents`（之后添加的服务器保存在 `%USERPROFILE%\Foxwarm\<服务器>\agents`），把连接、设置和日志保存在 `%LOCALAPPDATA%\Foxwarm\Node`。它的菜单显示每个连接的状态和正在运行的命令，可以暂停某个连接、全部暂停或停止命令；连接多个服务器时，每个服务器有自己的子菜单。菜单出现**有可用更新**时，选择它下载新的安装程序并运行；更新会保留所有连接。卸载时，在**设置 → 应用**中选择 Foxwarm Node 并卸载。卸载时会询问是否同时移除这台电脑的所有连接，各 Agent 文件夹中的文件会保留。

<a id="node-app-macos"></a>

## macOS 版 Foxwarm Node

Foxwarm Node 把 Mac 作为节点连接到已有的 Foxwarm 服务器。它在菜单栏中运行，需要 Apple Silicon 上的 macOS 15 或更新版本；Intel 芯片的 Mac 请改用[节点客户端](/zh/docs/nodes/)。

下载 [macOS 版 Foxwarm Node](https://foxwarm.net/node/macos)，打开 ZIP，把 **Foxwarm Node** 拖到“应用程序”，然后从那里打开。如果从“下载”文件夹启动，它会先请你移动它。应用暂未签名或公证，macOS 会阻止它第一次启动：

1. macOS 提示未打开“Foxwarm Node”时，选择**完成**。
2. 打开**系统设置 → 隐私与安全性**。在**安全性**中，“Foxwarm Node”已被阻止的提示旁，选择**仍要打开**。
3. macOS 再次询问是否打开“Foxwarm Node”时，选择**仍要打开**，然后用触控 ID 或密码确认。

如果习惯使用终端，也可以改为对你决定信任的应用移除隔离标记：`xattr -dr com.apple.quarantine "/Applications/Foxwarm Node.app"`。

要连接这台 Mac，在 WebUI（完整模式）中点侧栏顶部的**节点 → 添加节点**，选择 **macOS**、**Foxwarm Node 应用**和**正在用的这台**，确认名称后选择**连接**。Safari 询问是否允许此网站打开“Foxwarm Node”时，选择**允许**；选择**始终允许**后，下次连接该服务器时不再询问。Foxwarm Node 会显示服务器和节点名称并请你确认，选择**连接**。要连接另一台 Mac，在 WebUI 中选择**另一台电脑**，点**创建配对码**并复制，再在那台 Mac 上的 Foxwarm Node 菜单中选择**粘贴配对码**。一台 Mac 最多可以连接 5 个 Foxwarm 服务器，在每个服务器上各是一个节点：在另一个服务器的**添加节点**中按同样的步骤连接即可。来自已连接服务器的配对码会替换该服务器的连接；连接多个服务器时，每个服务器有自己的子菜单。

当 Foxwarm Node 的命令或文件操作要使用“文稿”“桌面”“下载”文件夹或可移除宗卷、网络宗卷，或者命令要控制其他应用时，macOS 会先询问你，Agent 会等到你回答。Agent 文件保存在这些文件夹之外的 `~/Foxwarm/agents`（之后添加的服务器保存在 `~/Foxwarm/<服务器>/agents`）。如果希望 Agent 无需询问即可使用受保护的文件夹，在**系统设置 → 隐私与安全性 → 完全磁盘访问权限**中打开 Foxwarm Node。由于应用未签名，更新后 macOS 可能会再次询问。

Foxwarm Node 把所有连接和设置保存在 `~/Library/Application Support/Foxwarm/Node`，把日志保存在 `~/Library/Logs/Foxwarm Node`。菜单出现**有可用更新**时，选择它下载新版本，退出 Foxwarm Node，替换“应用程序”中的应用后重新打开；macOS 会像第一次启动时一样询问。卸载时，在菜单中选择**更多 → 卸载 Foxwarm Node…**。它会询问是否同时移除这台 Mac 的所有连接，保留各 Agent 文件夹中的文件，并把应用移到废纸篓。如果你自己删除了应用，还要删除 `~/Library/LaunchAgents/net.foxwarm.node.plist` 和上面两个文件夹。

## 环境要求

| | Linux x64 / WSL | macOS arm64 | Windows x64 |
| --- | --- | --- | --- |
| tmux（可选，后台启动时优先使用） | ✓ | ✓ | — |
| curl 或 wget、tar | ✓ | 系统自带 | — |
| sha256sum 或 shasum | ✓ | 系统自带 shasum | — |
| ICU 和 OpenSSL 库（多数 Linux 系统已自带） | ✓ | 使用 macOS 系统库 | — |
| ASP.NET Core 10 运行时 | 仅 framework-dependent 安装包需要 | 仅 framework-dependent 安装包需要 | 仅 framework-dependent 安装包需要 |

Linux 安装包（包括语义历史检索）需要 glibc 2.34 或更新版本（例如 Ubuntu 22.04、Debian 12、RHEL 9）。

部分功能会用到的可选工具：

- `PATH` 上的 **Node.js**：用于准备 Agent 在 WebUI 中展示的图表、图片和 React artifact，也用于运行 `browser_*` 工具，其他功能不需要它。
- **Chromium 或 Chrome**：`browser_*` 工具需要它；只有 Node.js 与浏览器都已安装时，该机器才提供这些工具。可通过 `PUPPETEER_EXECUTABLE_PATH` 指定浏览器。Foxwarm 保持浏览器自身的沙箱开启；在 Chromium 无法创建沙箱的环境（以 root 运行、受限容器）中，请让 `PUPPETEER_EXECUTABLE_PATH` 指向适合该环境的启动脚本。
- **Git**：Code 工作台的源代码管理视图。

## Linux x64 或 x64 WSL

```bash
curl -fsSL https://foxwarm.net/install-foxwarm.sh | bash
```

指定目录或版本：

```bash
curl -fsSL https://foxwarm.net/install-foxwarm.sh | bash -s -- \
  --dir "$PWD/foxwarm" \
  --data-dir "$PWD/foxwarm-data" \
  --version 0.15.0
```

`--package FILE` 安装已下载的安装包，`--no-start` 只安装不启动。运行前可以先阅读[安装脚本](https://github.com/550W-HOST/foxwarm/blob/main/install-foxwarm.sh)。

要把已有安装切换到另一种安装包，用 `--native` 或 `--framework-dependent`，或用另一种类型的 `--package FILE` 重新运行安装脚本。程序目录、数据和配置都保持不变。

### 从自带运行时的 Linux 安装包迁移

从 0.9.4 起，原生安装包取代了 `foxwarm-linux-x64-self-contained.tar.gz`。使用自带运行时安装包的安装会在下次更新时切换到原生安装包，数据和配置保持不变，之后的更新也会继续使用原生安装包。

- 要经由 0.9.4 更新，运行 `./foxwarm/foxwarmctl update 0.9.4`。0.9.4 版本为此也以旧文件名发布了原生安装包；之后再运行一次 `update` 即可更新到最新版本。
- 0.9.4 之后的版本不再发布这个文件名，直接运行 `update` 会失败。要把这样的安装直接更新到 0.9.5 或更高版本，请在当初安装时所在的目录重新运行安装脚本；如果安装时用了 `--dir`，请传入相同的 `--dir`：

```bash
curl -fsSL https://foxwarm.net/install-foxwarm.sh | bash
```

安装脚本会下载原生安装包，在旧版本继续运行时用它检查数据，然后切换并重启 Foxwarm。

## macOS（Apple Silicon）

需要 **macOS 15 或更新版本**。不支持 Intel Mac。[macOS 桌面版](#macos-桌面版)需单独下载。

```bash
curl -fsSL https://foxwarm.net/install-foxwarm.sh | bash
```

参数与 Linux 相同，包括 `--native` 和 `--framework-dependent`。不需要通过 Homebrew 安装 ICU 或 OpenSSL。需要可连接的控制台时可安装 tmux；没有 tmux 时，Foxwarm 会在后台启动并写入文件日志。

安装包已在 Apple Silicon 的 macOS 15 上测试。语义历史检索和浏览器工具已包含在内，但尚未在 macOS 上验证。

从 0.9.6 起，原生安装包取代了 `foxwarm-osx-arm64-self-contained.tar.gz`。使用自带运行时安装包的安装会在下次更新时切换到原生安装包，数据和配置保持不变；0.9.6 版本为此也以旧文件名发布了原生安装包。0.9.6 之后，这样的安装直接运行 `update` 会失败，请改为重新运行安装脚本；如果安装时用了 `--dir`，请传入相同的 `--dir`。

安装包未做发行签名或公证。curl 安装脚本不会添加隔离标记；浏览器下载的归档可能带有 Gatekeeper 隔离标记。先用 Release 的 `SHA256SUMS` 校验归档，确认信任后，仅移除该归档的隔离标记再安装：

```bash
xattr -d com.apple.quarantine foxwarm-osx-arm64-native.tar.gz
curl -fsSLO https://foxwarm.net/install-foxwarm.sh
bash install-foxwarm.sh --package foxwarm-osx-arm64-native.tar.gz
```

如果已经解压且 Gatekeeper 阻止运行，可以对该解压目录执行 `xattr -dr com.apple.quarantine /path/to/extracted-package`。不要关闭系统全局的 Gatekeeper。

## Windows PowerShell

```powershell
irm https://foxwarm.net/install-foxwarm.ps1 | iex
```

安装脚本会在后台启动 Foxwarm，就绪后打开 WebUI。如果想先阅读脚本或指定选项，先下载：

```powershell
Invoke-WebRequest https://foxwarm.net/install-foxwarm.ps1 -OutFile install-foxwarm.ps1
.\install-foxwarm.ps1 -InstallDir .\foxwarm -DataDir .\foxwarm-data
```

脚本还支持 `-Version`、`-Package FILE`、`-Native`、`-FrameworkDependent` 和 `-NoStart`。与 Linux 一样，用 `-Native`、`-FrameworkDependent` 或另一种类型的 `-Package` 重新运行脚本，会切换已有安装并保留数据。如果系统禁止运行脚本，用 `powershell -ExecutionPolicy Bypass -File .\install-foxwarm.ps1` 运行下载的文件。

从 0.9.6 起，原生安装包取代了 `foxwarm-win-x64-self-contained.zip`，方式与 [macOS](#macosapple-silicon) 相同：使用自带运行时安装包的安装在更新到 0.9.6 时，或重新运行安装脚本后，会切换到原生安装包。

## Windows 桌面版

从[最新 Release](https://github.com/550W-HOST/foxwarm/releases/latest)下载并运行 [`foxwarm-desktop-win-x64-setup.exe`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-desktop-win-x64-setup.exe)。它为当前 Windows 账户安装 Foxwarm，不需要管理员权限，安装位置是 `%LOCALAPPDATA%\Programs\Foxwarm`，并在开始菜单和**设置 → 应用**中添加 Foxwarm。如果希望登录时让 Foxwarm 在托盘中启动，勾选**登录 Windows 时启动 Foxwarm**。中文 Windows 上安装程序显示中文界面，其他语言的系统显示英文。

Foxwarm 在窗口中运行，带托盘图标。关闭窗口后它继续在托盘中运行；在托盘图标菜单中选择 **Exit** 才会退出。数据保存在 `%LOCALAPPDATA%\Foxwarm\Desktop`。需要 Microsoft Edge WebView2 Runtime，Windows 10 和 11 通常已自带；如果缺少，安装程序会提示并提供微软的下载页面。桌面版只在本机监听；需要其他设备访问时请安装服务器版。

更新时，运行新版本的安装程序即可。它会先退出正在运行的 Foxwarm，并保留数据和登录启动的选择。

卸载时，在**设置 → 应用**中选择 Foxwarm 并卸载。卸载会在 Foxwarm 运行时先退出它，然后删除程序、开始菜单项和登录启动项。数据仍保留在 `%LOCALAPPDATA%\Foxwarm\Desktop`；如需一并删除，请删除该文件夹。

### 便携版 ZIP

[`foxwarm-desktop-win-x64.zip`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-desktop-win-x64.zip) 是不需要安装的同一个应用：解压后打开 **Foxwarm.Desktop.exe**。更新时，从托盘退出 Foxwarm，再替换解压出的文件夹。便携版和安装版使用同一份数据，同一时间只能运行其中一个；启动其中一个前，请先退出另一个。

## macOS 桌面版

从[最新 Release](https://github.com/550W-HOST/foxwarm/releases/latest)下载 [`foxwarm-desktop-osx-arm64.zip`](https://github.com/550W-HOST/foxwarm/releases/latest/download/foxwarm-desktop-osx-arm64.zip)。需要 Apple Silicon 上的 macOS 15 或更新版本。应用未做发行签名或公证，浏览器下载的归档会带有 Gatekeeper 隔离标记。先用 Release 的 `SHA256SUMS` 校验归档，确认信任后，仅移除该归档的隔离标记，再把 **Foxwarm.app** 解压到“应用程序”：

```bash
xattr -d com.apple.quarantine foxwarm-desktop-osx-arm64.zip
ditto -x -k foxwarm-desktop-osx-arm64.zip /Applications
```

如果已经解压且 Gatekeeper 阻止打开，只对该应用执行 `xattr -dr com.apple.quarantine /Applications/Foxwarm.app`。

Foxwarm.app 在窗口中运行 Foxwarm，数据保存在 `~/Library/Application Support/Foxwarm/Desktop`。关闭窗口后 Foxwarm 继续运行；在其菜单中选择 **Quit Foxwarm** 才会退出。与 Windows 桌面版一样，它只在本机监听，并自带 Code 编辑器。

## 打开 WebUI

使用安装脚本输出的登录链接，通常是：

```text
http://127.0.0.1:3001/#token=...
```

如果找不到链接，运行 `./foxwarm/foxwarmctl link`（Windows 上是 `.\foxwarm\foxwarmctl.cmd link`）重新输出，或者读取数据目录下 `state/token` 中的 token。请像对待密码一样保管 token 和链接。

<a id="other-devices"></a>

新安装只允许本机访问 3001 端口。要让其他设备连接，在这台电脑上打开 WebUI，进入**节点 › 添加节点**，打开**允许其他设备连接**。它立即生效，重启后也保持打开；这台电脑没有联网时，要等重启后才生效。电脑换了网络后，把开关关掉再打开，就能使用新地址。打开后，同一网络里的设备都能打开登录页，而且连接没有加密，请只在信任的网络里打开。关闭它要等[重启](#restart)后才生效。

如果 Foxwarm 是通过别的方式访问的，就不会显示这个开关：`url` 设置成了 `localhost`、`127.0.0.1` 以外的地址、在容器里运行、使用桌面版，或者这台电脑自己有公网 IP 地址。如果电脑拿到公网 IP 地址时已经允许其他设备连接，开关会保留，方便你关掉；关掉后请[重启](#restart) Foxwarm。要从互联网访问，请使用带 HTTPS 的[反向代理](#reverse-proxy)。

这个开关修改的是 `state/config.yaml` 里的 `bot.httpHost`。也可以自己修改，然后重启：

```yaml
bot:
  httpPort: 3001
  httpHost: 0.0.0.0   # 也允许其他设备访问；127.0.0.1 只允许本机访问
```

没有设置 `bot.httpHost` 时，Foxwarm 在所有网络地址（`0.0.0.0`）上监听。早期安装脚本创建的安装和 Docker 镜像就是这样；更新安装不会改变它的监听地址，也不会改动 `config.yaml`。能访问到该端口的人仍然需要 token 才能登录。

`httpHost` 填写本机的 IPv4 或 IPv6 地址，例如 `127.0.0.1`、`::1` 或某个局域网地址，不接受主机名（包括 `localhost`）。桌面版忽略这两项设置。

<a id="reverse-proxy"></a>

### 在反向代理后面

如果通过反向代理或隧道用另一个地址访问 Foxwarm，请在 `state/config.yaml` 中把这个公开地址设为 `url`：

```yaml
url: https://foxwarm.example.com/
```

也可以让代理保留原始的 `Host` 请求头，或者用 `X-Forwarded-Host` 传过来。两者都没有时，Foxwarm 无法确认请求来自它自己的页面：WebUI 能打开，但保存设置等修改类操作会返回 `403`。如果有路径前缀，请写进 `url`，例如 `https://example.com/foxwarm/`。

WebUI 不能嵌入其他网站的框架（iframe）中，只允许来自它自己地址的框架。

新安装的 Foxwarm 会先显示**连接模型**页面。按照[配置第一个模型](/zh/docs/model-setup/)连接模型服务。

<a id="restart"></a>

## 启动、停止、更新和查看

安装脚本会把 `foxwarmctl` 放在程序目录：

| 操作 | Linux、WSL、macOS | Windows |
| --- | --- | --- |
| 后台启动 | `./foxwarm/foxwarmctl start` | `.\foxwarm\foxwarmctl.cmd start` |
| 停止 | `./foxwarm/foxwarmctl stop` | `.\foxwarm\foxwarmctl.cmd stop` |
| 重启 | `./foxwarm/foxwarmctl restart` | `.\foxwarm\foxwarmctl.cmd restart` |
| 查看状态 | `./foxwarm/foxwarmctl status` | `.\foxwarm\foxwarmctl.cmd status` |
| 输出登录链接 | `./foxwarm/foxwarmctl link` | `.\foxwarm\foxwarmctl.cmd link` |
| 更新到最新版本 | `./foxwarm/foxwarmctl update` | `.\foxwarm\foxwarmctl.cmd update` |
| 查看控制台 | `./foxwarm/foxwarmctl attach` | 日志在 `state\logs` |
| 前台运行 | `./foxwarm/foxwarmctl run` | `.\foxwarm\foxwarmctl.cmd run` |
| 查看已安装的版本 | `./foxwarm/foxwarmctl version` | `.\foxwarm\foxwarmctl.cmd version` |

在 Linux 和 macOS 上，安装了 tmux 时会在 tmux 会话 `foxwarm` 中启动（可用 `FOXWARM_TMUX_SESSION` 改名）；按 <kbd>Ctrl</kbd>+<kbd>b</kbd> 再按 <kbd>d</kbd> 可以退出而不停止。没有 tmux 时会自动在后台启动，关闭终端或 SSH 连接后继续运行。此时 `attach` 会显示数据目录下 `state/logs/foxwarm.stdout.log` 和 `foxwarm.stderr.log` 的路径。`status` 会报告 PID 和启动方式。两种方式都会在程序目录写入 `foxwarm.pid`，过期的 PID 文件会被忽略。停止时最多等待 60 秒让正在进行的工作结束，之后结束进程。

`update` 会在旧版本继续运行时下载并检查新版本，然后停止 Foxwarm、切换到新版本、如果之前在运行就重新启动，并删除旧版本。加上版本号可以安装指定版本，例如 `update 0.14.0`；那个版本必须提供你正在使用的安装包类型，因为 `update` 不改变安装包类型。对已有安装重新运行安装脚本也会更新，还可以切换安装包类型（见 [Linux](#linux-x64-或-x64-wsl)），但结束时会启动 Foxwarm，即使它原本是停止的；要保持停止，加上 `--no-start`（Windows 上是 `-NoStart`）。升级重要数据前请阅读[数据、更新与备份](/zh/docs/data-upgrades-backups/)。

日志在数据目录的 `state/logs/` 下。

## Docker

镜像运行 Foxwarm 的原生 Linux 版本，包含 Node.js 和 Chromium：

```bash
mkdir -p foxwarm-data
sudo chown 1000:1000 foxwarm-data
curl -fsSLO https://foxwarm.net/seccomp-chromium.json
docker run -d --name foxwarm --init -p 3001:3001 \
  --security-opt seccomp=seccomp-chromium.json \
  --shm-size 1g -v "$PWD/foxwarm-data:/data" \
  ghcr.io/550w-host/foxwarm:latest
```

容器以非 root 的 `node` 用户（uid 1000）运行 Foxwarm，并提供免密 `sudo`，因此 Agent 仍可安装软件包。挂载的数据目录必须允许 uid 1000 写入；Foxwarm 不会修改它的属主，不可写时不会启动。早期以 root 运行的镜像写入的数据目录，升级前需要执行一次 `sudo chown -R 1000:1000 foxwarm-data`。seccomp 配置文件即仓库中 [`docker/seccomp-chromium.json`](https://github.com/550W-HOST/foxwarm/blob/main/docker/seccomp-chromium.json) 的副本，是 Docker 默认配置加上 Chromium 沙箱所需的命名空间调用，因此浏览器工具可在保持沙箱开启、无需额外权限的情况下工作。缺少该配置时，第一次调用浏览器工具会报沙箱错误。

使用 `foxwarm-data/state/token` 中的 token 打开 `http://localhost:3001/`。镜像标签跟随版本，例如 `0.9.0`、`0.9` 和 `latest`；更新时拉取新镜像并重新创建容器。首次配置模型的方式与本地安装相同。

仓库里的 `docker-compose.yml` 运行同一个镜像并带有健康检查，另有一个可选的配套沙箱节点（从仓库构建）：

```bash
git clone https://github.com/550W-HOST/foxwarm.git foxwarm
cd foxwarm
mkdir -p foxwarm-data/state foxwarm-data/agents
sudo chown -R 1000:1000 foxwarm-data
docker compose up -d foxwarm
```

如果修改了 `bot.httpPort`，也要同步修改端口映射和健康检查。容器中请保持 `bot.httpHost` 的默认值；设为回环地址后，通过端口映射将无法访问。要访问 Docker 宿主机上的模型或 embedding 服务，请使用宿主机可达的地址；容器内的 `localhost` 指的是 Foxwarm 容器本身。

## 可选组件

- **语义历史检索**：默认关闭，需要 embedding 服务，见[检索要求](/zh/docs/history-search/#开启语义检索)。
- **Code 工作台**：桌面版已自带编辑器，服务器安装包和 Docker 镜像不包含。每个 Release 都以 `foxwarm-code-<版本>.fwassets` 发布它（见[安装包](#安装包)）。服务器安装缺少 Code 时，WebUI 的 Code 页面会给出一条命令，在运行 Foxwarm 的电脑上执行：它会下载这个文件，用 Release 的 `SHA256SUMS` 校验后安装，刷新页面即可使用。如需从源码构建工作台，见[工作台配置说明](https://github.com/550W-HOST/foxwarm/blob/main/packages/vscode-web/README.md)。
- **HEIC/HEIF 图片**：需要额外的原生解码库，见[图片依赖说明](https://github.com/550W-HOST/foxwarm/blob/main/docs/native-image-prerequisites.md)。PNG/JPEG 使用内置的图片支持。

## 从源码运行

开发时可以直接运行源码 checkout。需要的构建工具见仓库的[开发指南](https://github.com/550W-HOST/foxwarm/blob/main/docs/development.md)：

```bash
git clone https://github.com/550W-HOST/foxwarm.git foxwarm
cd foxwarm
mkdir -p ../foxwarm-data
printf "%s\n" "$PWD/../foxwarm-data" > data_dir
npm start
```

`npm start` 会构建并在 tmux 中启动；`npm run restart` 重新构建并重启，`npm run stop` 停止。Windows 上使用 `npm run start:windows`、`restart:windows`、`stop:windows` 和 `status:windows`。修改源码和运行测试请看仓库的[开发指南](https://github.com/550W-HOST/foxwarm/blob/main/docs/development.md)。
