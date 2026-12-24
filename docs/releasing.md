# Release packages

Foxwarm releases are prebuilt packages. Installing one compiles nothing and needs neither Node.js nor the .NET SDK.

## Packages

| Asset | Contents |
| --- | --- |
| `foxwarm-linux-x64.tar.gz` | Server for Linux x64; runs on the installed ASP.NET Core 10 runtime |
| `foxwarm-linux-x64-native.tar.gz` | Server for Linux x64 compiled to native code (NativeAOT); needs no .NET runtime |
| `foxwarm-osx-arm64.tar.gz` | Server for Apple Silicon Macs; runs on the installed ASP.NET Core 10 runtime |
| `foxwarm-osx-arm64-native.tar.gz` | Server for Apple Silicon Macs compiled to native code; needs no .NET runtime |
| `foxwarm-win-x64.zip` | Server for Windows x64; runs on the installed ASP.NET Core 10 runtime |
| `foxwarm-win-x64-native.zip` | Server for Windows x64 compiled to native code; needs no .NET runtime |
| `foxwarm-desktop-win-x64-setup.exe` | Per-user Inno Setup installer of the Windows desktop app; the same files as the ZIP |
| `foxwarm-desktop-win-x64.zip` | Windows desktop app compiled to native code, with Code OSS and YAML support; needs no .NET runtime |
| `foxwarm-desktop-osx-arm64.zip` | macOS desktop app for Apple Silicon compiled to native code: the `Foxwarm.app` bundle |
| `foxwarm-code-<version>.fwassets` | Platform-independent Code OSS workbench and YAML extension for server installations |
| `foxwarm-android-node.apk` | Release-signed Android Node app for Android 11 and later |
| `SHA256SUMS` | SHA-256 checksums of the assets |

Server and Desktop asset names carry no version, so `releases/latest/download/<asset>` always names the newest release; each application archive has a single top-level directory such as `foxwarm-0.9.0-linux-x64/` (`Foxwarm.app` for the macOS desktop app). Every application package except the macOS desktop app contains `release.json` (version, target, runtime identifier, whether it is self-contained and whether it is native, its asset name and source commit). Server packages also contain the installation control script: `foxwarmctl` on Linux and macOS, `foxwarmctl.ps1` and `foxwarmctl.cmd` on Windows.

Native and framework-dependent server packages run in file mode. They use `FoxwarmHosted=false`, as do Desktop and the default Docker image. For hosted deployments, use the `hosted` image target (or `master-host` for the operator tenant). Development builds include hosted support by default.

Each server package includes the published Core: WebUI, skills, templates, Node client bundles, browser and Code extensions, artifact compiler resources, ToolScript worker and native libraries for its platform. Artifact preparation still runs the collected compiler under a `node` found on `PATH`; it is optional at runtime. Server packages keep the Code workbench assets and HEIF decoders as separate optional installations. Desktop includes the complete pinned Code OSS workbench, all built-in language extensions, the pinned YAML extension, and their licenses and third-party notices.

The native Linux package replaced the self-contained Linux package in 0.9.4. It is Main compiled ahead of time with NativeAOT: the `Foxwarm` executable, its native libraries and the same resources, with no `Foxwarm.dll` and no .NET runtime. It needs glibc 2.34 or later (Ubuntu 22.04, Debian 12, RHEL 9 and later) and the system ICU and OpenSSL libraries. Its bundled native libraries are the LanceDB library for semantic search, SkiaSharp (no system dependencies beyond the C/C++ runtime), SQLite, the PTY helper library, the ToolScript worker and the artifact compiler's esbuild and sharp/libvips.

The native macOS arm64 and Windows x64 packages replaced the self-contained ones of those platforms in 0.9.6, in the same way. Windows server packages and the Windows desktop app ship no Visual C++ runtime: the ToolScript worker (`monty.exe`) and the LanceDB library are built with the static C runtime, and the NativeAOT executables and the Windows App SDK and WebView2 libraries need only the Universal C runtime, which Windows 10 and later include.

Measured on Linux x64 from the 0.9.3 source: the native archive is 96.4 MiB (259 MiB unpacked, of which the LanceDB library is 116 MiB and the `Foxwarm` executable 45 MiB), against 127.8 MiB for the 0.9.3 self-contained archive and 82.5 MiB for the framework-dependent one.

macOS packages require **macOS 15 or later**, following the [.NET 10 supported operating systems](https://github.com/dotnet/core/blob/main/release-notes/10.0/supported-os.md). They use the system ICU and Apple cryptography libraries; no Homebrew ICU or OpenSSL installation is required. The macOS job checks bundled dylibs and entry executables for Homebrew library dependencies. Intel Macs are not packaged. These archives are not signed or notarized as distribution packages; browser downloads can carry Gatekeeper quarantine. See the [installation guide](https://foxwarm.net/docs/installing/#macos-apple-silicon) before using a browser-downloaded archive. The curl installer does not add quarantine.

The macOS desktop app is the AppKit host of `dotnet/Foxwarm.Desktop.Mac`, compiled with NativeAOT. Its archive holds `Foxwarm.app` exactly as the Apple SDK built and ad-hoc signed it, packed with `ditto` so that the signature, file modes and extended attributes survive. It therefore carries no `release.json`; its version is the bundle's `CFBundleShortVersionString`. Since 0.9.7 it includes the Code workbench: the pinned Code OSS and YAML resources and their notices are packed into the bundle's asset pack (`Contents/MonoBundle/foxwarm.assets`) before the Apple SDK signs the bundle. Its executable links only system libraries and the .NET runtime's `libSystem.*.Native` libraries; the bundled native libraries (LanceDB, SQLite, SkiaSharp, the PTY library, libvips) are loaded when a feature needs them. It is not Developer ID signed or notarized, and there is no installer or updater. Built from the 0.9.5 sources on the `macos-15` runner, before Code was bundled, the archive was 90.1 MiB and the bundle 224 MiB.

The Windows desktop app is the WinUI host of `dotnet/Foxwarm.Desktop`, compiled with NativeAOT since 0.9.6 (a self-contained managed app before). `Foxwarm.Desktop.exe` contains Main and the desktop shell; beside it are the Windows App SDK and WebView2 libraries and resources, the native libraries, the Code workbench and the Visual C++ runtime DLLs. It has no `.dll` assemblies of .NET and no .NET runtime. It needs the WebView2 Evergreen Runtime, which Windows 10 and 11 normally include. Built locally from the 0.9.5 sources, the archive is 166.1 MiB with Code (495 MiB unpacked, of which the executable is 51.6 MiB), against 189.6 MiB for the managed archive with Code measured at 0.9.2.

Since 0.9.7 the Windows job also compiles `scripts/release/foxwarm-desktop.iss` with a pinned Inno Setup into `foxwarm-desktop-win-x64-setup.exe`, from the same staged publication as the ZIP. It installs per user without elevation and has no updater; the ZIP remains the portable app. Built on a Windows test machine from 0.9.7 sources, the setup is 77.2 MiB (LZMA2 over the whole payload); compiling it took about 90 seconds on four cores.

## Code for server installations

Open Code in the running Foxwarm installation. If its assets are missing, the setup page provides Linux/macOS and PowerShell commands for that exact Foxwarm version. The commands download `foxwarm-code-<version>.fwassets` and the same release's `SHA256SUMS`, verify SHA-256, and place the pack as `foxwarm.assets` in the selected installation asset directory. Reload Code after installation; Main does not need a restart.

The Code pack contains the complete workbench and YAML resource namespace. Main serves it directly without extraction; existing extracted installations continue to work. Application releases similarly carry WebUI/login and first-party extension resources in one `foxwarm.assets` file; Windows Desktop also includes Code in that file. Files consumed by Node or native libraries remain loose. From a source checkout, `node scripts/asset-pack.mjs inspect PACK` prints the index and `extract PACK EMPTY_DIRECTORY` restores the original resources. It does not include or replace Main or instance data. The existing `npm run build:code` source option remains available. `npm run download:code` continues to select Microsoft's separately licensed development/internal-use distribution; it is not an alias for the Foxwarm release asset.

Measured with Foxwarm 0.9.2 and the pinned Code OSS 1.141.0 build (all 80 built-in extensions retained):

| Output | Size |
| --- | ---: |
| Unpacked Code OSS, including upstream notices | 182.73 MiB |
| Unpacked YAML extension | 3.54 MiB |
| Standalone Code release tar.gz | 49.17 MiB |
| Managed Desktop ZIP before adding Code | 139.24 MiB |
| Managed Desktop ZIP with Code and YAML | 189.55 MiB |

These are local archive-assembly measurements; later builds can differ with source or compression changes.

## Installed layout

```text
foxwarm/
  data_dir             data-directory pointer (same meaning as in a source checkout)
  foxwarmctl           control script copied from the selected release
  runtime/0.9.0/       extracted release
  runtime/current      symlink (Windows: junction) to the selected release
```

A new installation, whose data directory has neither `state/config.yaml` nor `state/token`, gets a `state/config.yaml` written by the installer: the release's `templates/config.example.yaml` followed by `bot.httpHost: 127.0.0.1`, so it listens on loopback only. The installer prints how to open it to other devices. Updates, existing data and Docker keep Main's own default (`0.0.0.0`) or whatever `config.yaml` already says; the installer never replaces that file. `foxwarmctl link` prints the sign-in link from `state/token`, `bot.httpHost` and `bot.httpPort`.

Main runs with `--installation-root` set to the program directory, so `data_dir` and relative settings resolve there. Framework-dependent packages start `dotnet Foxwarm.dll` with the `dotnet` found on `PATH`, because the apphost does not search `PATH` for a runtime installed outside the default location. Self-contained packages start their apphost, and native packages their native executable, both named `Foxwarm`.

`foxwarmctl update` and a rerun of the installer use the same sequence as a source restart: extract and run the new release's `--inspect-upgrade` while the old Main keeps running, stop Main (SIGKILL on Linux/macOS or process termination on Windows after 60 seconds), select the new release, start it if Main had been running, then delete every other release. A blocked inspection or failed download leaves the installation unchanged. `update` stays with the installed package type. Rerunning the installer with `--native` or `--framework-dependent` (`-Native` or `-FrameworkDependent` on Windows), or with a package file of the other type, switches an existing installation to that package, and an installation of a retired self-contained package is switched to the native one automatically; the installer downloads and verifies the package and hands it to the installation's own `update`, forcing it when the version is the same. For 0.9.4 only, the release published the native Linux archive also as `foxwarm-linux-x64-self-contained.tar.gz`, with its own `SHA256SUMS` line, so that such an installation's unmodified `update` reached the native package; the archive's `release.json` names the native asset, which later updates request. 0.9.6 did the same for macOS and Windows with `foxwarm-osx-arm64-self-contained.tar.gz` and `foxwarm-win-x64-self-contained.zip`; 0.9.7 dropped those aliases. An older self-contained installation that did not update through the alias release reruns the installer, which switches it to the native package. When a release lacks the asset an installation records, `update` says so and points to rerunning the installer.

On Linux and macOS, start uses tmux when available. Main runs as the process of one pane in window `foxwarm` of the tmux session `foxwarm` (`FOXWARM_TMUX_SESSION`), with `remain-on-exit` on that pane so an early exit stays visible. The control script recognizes its Main as the live pane in that window whose current directory is the program directory, and stops, restarts or removes only that pane: other windows in the session, and other panes in that window, are left alone. If another program holds the window, start refuses and stop/update do not touch it; set `FOXWARM_TMUX_SESSION` to run the installation in another session.

Without tmux, start uses `nohup` with closed terminal input and appends output to `state/logs/foxwarm.stdout.log` and `foxwarm.stderr.log` in the data directory, so Main survives terminal/SSH hangups. In this mode, `attach` prints the log paths. Both Unix modes write Main's PID to `foxwarm.pid` in the program directory. Status, stop, restart and update ignore a stale PID unless it still identifies this installation's Main; tmux pane discovery also recognizes older installations without a PID file. `status` prints `Running (PID N), release ...` followed by the launch mode and exits 0 when running, or 3 otherwise.

Windows uses the background launch and the data-root-specific control pipe of the [Windows controls](code-index/units/windows-service-scripts.md).

## Building

`scripts/release/package.mjs` publishes the packages from built delivery assets. It requires native Python 3 on `PATH` (`python` on Windows, `python3` on Linux/macOS):

```bash
npm ci && npm --prefix packages/webui ci
node scripts/test/prepare-browser.mjs --code-only  # required for Desktop, or restore the pinned CI assets
node scripts/release/package.mjs --code-only --output dist
node scripts/release/package.mjs --build-assets --output dist --target linux-x64
# Native packages build only on their own platform; the release job links Linux in a glibc 2.34 container:
node scripts/release/package.mjs --output dist --target linux-x64-native
# On Windows, using the same prepared Code assets and the libraries built by build-lancedb.sh and build-monty.sh:
node scripts/release/package.mjs --build-assets --output dist --native-libraries <native-libraries-directory> --target win-x64 --target win-x64-native --target desktop-win-x64
# On an Apple Silicon Mac:
node scripts/release/package.mjs --build-assets --output dist --target osx-arm64 --target osx-arm64-native
# The macOS desktop app also needs the .NET macos workload and the Xcode it supports
# (the release job pins workload 26.2.10233 and selects Xcode 26.3 through DEVELOPER_DIR):
node scripts/release/package.mjs --build-assets --output dist --target desktop-osx-arm64
node scripts/release/package.mjs --output dist --target linux-x64   # one package
```

NativeAOT does not cross-compile between operating systems: each native target builds only on its own platform. Windows packages, server and desktop, need `--native-libraries DIR`; `package.mjs` and `scripts/release/windows-imports.mjs EXTRACTED_PACKAGE` fail a package when a binary imports a DLL that is neither in it nor part of Windows. A native executable needs at least the glibc it was linked against, so the release job links the Linux one in `scripts/release/native-linux.Dockerfile` (UBI 9, glibc 2.34) and checks the result with `scripts/release/check-linux-libraries.sh`. The LanceDB library and the ToolScript worker in every release package are built from pinned, patched upstream source instead of using the LanceDB NuGet package's library and the official worker: `scripts/release/build-lancedb.sh OUTPUT_DIR` and `scripts/release/build-monty.sh OUTPUT_DIR` run natively on Windows (Git Bash) and macOS arm64 and, on Linux, in `scripts/release/rust-native-linux.Dockerfile` (UBI 9, glibc 2.34), then `package.mjs --native-libraries OUTPUT_DIR` packages them. They need Rust (the toolchains pinned in the sources, installed with rustup), `protoc` (`scripts/release/install-protoc.py` on Windows and macOS) and the platform's C compiler. Without `--native-libraries` the packages keep the NuGet library and the official worker, which is what ordinary builds use. `scripts/release/check-native-libraries.mjs EXTRACTED_PACKAGE OUTPUT_DIR` checks that a package contains only the built copies. Desktop is produced on Windows because WinUI manifest/XAML/resource generation uses Windows SDK tools. macOS arm64 targets must be built on an Apple Silicon macOS host: Clang builds the Darwin PTY library and its controlling-terminal helper during publish. With no `--target`, a host selects the published targets it can build. Use the explicit target lists above. For a cross-published target, the script installs the locked target-native esbuild and sharp packages (verified against `package-lock.json`) beside the host ones so the artifact runtime collector can find them. Tar archives use Python 3 on both GNU and BSD hosts, with sorted entries, commit timestamps, numeric root ownership and a fixed gzip header. `--directory-only` leaves the published directories under `dist/.work` instead of archiving them.

`scripts/release/smoke-server.sh PACKAGE [PORT] [--without-tmux]` and `scripts/release/smoke-server.ps1 -Package FILE [-Port N]` install a package into a temporary directory with the real installer, then check startup on the configured loopback address, the sign-in page, status, a forced reinstall through `update`, release cleanup and stop. The Windows smoke runs the installer and control script in Windows PowerShell, with non-ASCII program and data directories, and reports start and restart times. `scripts/release/smoke-upgrade.sh [--via-update ASSET] OLD NEW PORT [INSTALLER_OPTION...]` and `scripts/release/smoke-upgrade.ps1 -Old FILE -New FILE [-Port N] [-ViaUpdate ASSET] [-Native | -FrameworkDependent]` install and start OLD, then rerun the installer with NEW (or, with the via-update option, run the installation's own `update` against a download served as ASSET) to switch package type or release, and check that the token, configuration, Agent data and data directory are kept and that the new Main runs. `scripts/release/qualify-package.mjs EXTRACTED_PACKAGE [--vector]` exercises an extracted Linux x64, macOS arm64 or Windows x64 package: logging, the loopback listener, PTY, native ToolScript and, with `--vector`, indexing and search through the Vector child, with LanceDB loaded only there. `scripts/release/release-install.test.js` covers the Linux installer and control script with fixture packages, including tmux pane isolation, detached background lifecycle, launcher hangups, stale PIDs and checksum-tool fallback. `scripts/release/package.test.mjs` covers portable archives, merged checksums, macOS installer selection and the `shasum` fallback. The macOS smoke uses system Bash 3.2 and BSD utilities, with tmux and with a system-only PATH that excludes tmux; the self-contained background smoke also excludes `dotnet`.

## Publishing a release

The **Release packages** workflow builds all packages on every push to `main`, every `v*` tag and every manual run, and qualifies them as listed below. Pushes to `testing` build and qualify everything except the macOS server packages, macOS desktop app, macOS CLI and macOS Foxwarm Node app; run the workflow manually on a branch to qualify those before promoting it to `main`:

- the Linux framework-dependent package on the runner;
- the native Linux package: its glibc floor and library dependencies, installer/control smoke on the runner and on Ubuntu 22.04 without .NET, Main without CoreCLR, PTY, native ToolScript, the Vector child, detached exec across a Main restart, a framework-dependent installation switched to native, and the previous release's native installation upgraded to the new one on Ubuntu 22.04, by rerunning the installer and through its own `update`;
- both macOS arm64 packages, built on the official `macos-15` arm64 runner and exercised from their extracted archives: Main startup and file logging, detached exec surviving an actual Main restart with once-only recovery, PTY input/output/resize/cancel, native Monty/ToolScript, the Vector child for the native package, and installer/control start/status/update/stop with and without tmux; the previous release's native package upgraded by rerunning the installer and through its own `update`, and a framework-dependent installation switched to native;
- the macOS desktop app, built in its own `macos-15` job and exercised from the extracted ZIP: bundle contents, signature and the executable's linked libraries, packaged esbuild/sharp, startup with native sign-in observed through the Accessibility API, PTY, Setup, a native ToolScript turn with the exec helper, the Vector child (Main itself never loading LanceDB or libvips), Quit from the menu with every child process ended, restart with origin, token and data kept, a second launch reopening the running window, and Main-initiated shutdown;
- both Windows server packages, built on the Windows runner: DLL imports, the same feature qualification and detached-exec restart as macOS, installer/control smoke, the previous release's native package upgraded both ways and a framework-dependent installation switched to native; and the native Desktop package: DLL imports, no NativeAOT warning in the Desktop's own code, layout validation, then from the extracted ZIP WebView2 sign-in, Setup, a native ToolScript turn, the Vector child, no CoreCLR loaded, close to the notification area, reopen and Exit from the icon, restart with data kept, a sign-in start in the notification area and an exit request; and its installer: silent installation into a non-ASCII directory with files identical to the ZIP's, the shortcut, the Apps entry and the sign-in start, the registered sign-in command, installation over and uninstallation of the running app through its own shutdown, and the data kept with nothing else left;
- the Android Node release variant, signed with the release key and certificate-verified on tag runs; non-tag artifacts are debug-signed with a `-dev` version name;
- the container image built from the native Linux package, without a .NET runtime.

Tests and Release call the same `code-resources.yml` producer once per workflow run. It restores an exact cache of pinned Code/YAML outputs or builds on a miss using the read-only workflow token for GitHub API downloads. It then validates and packages the loose assets and shares the archive as a per-run artifact. Desktop and Chromium consumers never rebuild Code. The key includes the pins and loose asset preparation inputs; archive packaging runs even on a cache hit. Tag runs may reuse default-branch caches; a cache that exists only on another branch is not required, because the producer builds once on a miss.

For 14 days after a workflow run, the **Artifacts** section offers each release file by its filename. For example, downloading `foxwarm-desktop-win-x64.zip` gives you the Desktop ZIP directly. `SHA256SUMS` is a separate download covering the server and Desktop packages, Android APK, standalone CLI archives, and Code archive. The tag-only release job downloads those same files after the qualification and checksum jobs succeed. To publish:

1. Refresh built-in model knowledge: run `node scripts/known-models/refresh.mjs`, review the diff in `dotnet/Foxwarm/Models/KnownModels/known-models.json` (new model IDs, changed limits and prices), verify new or changed rows against each vendor's official documentation, and update `dotnet/Foxwarm/Models/KnownModels/known-models.overlay.json` (`recommended`, `families`, `aliases`, `services`) and `templates/models.example.yaml` if recommended models changed. Release notes should note that downgrading an installation whose `models.yaml` uses the `service:` shorthand to a version predating built-in service rows requires restoring explicit `providerType` and `baseUrl` on those providers.
2. Set `version` in the root `package.json` (and the root entries of `package-lock.json`) to the release version.
3. Push a tag `v<version>` for that commit. The workflow refuses a tag that differs from `package.json`.
4. After all qualification jobs pass, the workflow creates the GitHub release with the assets and pushes `ghcr.io/550w-host/foxwarm` tagged with the version, its minor version and `latest`, and `ghcr.io/550w-host/foxwarm-hosted` tagged the same way from the hosted image qualified in that run. Every push to `testing` also publishes `ghcr.io/550w-host/foxwarm-hosted` with the full commit SHA and `testing` tags.
5. Afterwards, move `PREVIOUS_RELEASE` at the top of `release.yml`, the release the upgrade checks start from, to the new release.

The container packages must be public on GitHub for anonymous `docker pull`; set their visibility once after the first push.

## Android signing

Configure `ANDROID_RELEASE_KEYSTORE_BASE64` (base64-encoded PKCS12 store, alias `foxwarm`) and `ANDROID_RELEASE_KEYSTORE_PASSWORD` (the store and key password) as repository Actions secrets before tagging. Tag runs and an explicit `workflow_dispatch` with `signAndroid: true` read these secrets. The dispatch verifies real release signing but keeps a `-dev` version name and uploads only workflow artifacts; GitHub release publication remains tag-only. Missing secrets or a signer certificate mismatch fail the Android job and prevent release publication. The workflow decodes the key into a temporary file and removes it after signing. Keep the key for future updates.

The public pin is `packages/android-node/release-certificate.sha256`; the signing and version-code contract is recorded in [Android Node APK](code-index/units/release-packages.md#android-node-apk). To exercise signing locally with a throwaway key, build the unsigned variant with `-PreleaseVersion=<root package version>`, then run `bash scripts/release/sign-android.test.sh packages/android-node/app/build/outputs/apk/release/app-release-unsigned.apk`. This checks successful signing and rejection against the production certificate pin without using release secrets.
