#!/usr/bin/env python3
"""Publish Foxwarm Node for win-x64 with NativeAOT and build its per-user setup.

Writes <output>/assets/downloads/foxwarm-node-win-x64-setup-latest-v<protocol>.exe with a
.sha256 sidecar, the staged program directory (<output>/staging) and BUILD-INPUTS.txt.
Run on Windows x64 with the pinned SDK and an ISCC.exe from install-inno-setup.ps1.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[3]
SDK = "10.0.403"
RUNTIME = "10.0.14"
# The downloads Worker's asset limit (design 4.3); package-cli.py enforces the same.
CEILING = 26_214_400


def run(*args, cwd=ROOT):
    return subprocess.check_output(args, cwd=cwd, text=True, stderr=subprocess.STDOUT)


def protocol():
    source = (ROOT / "dotnet/Foxwarm.NodeCore/NodeClient.cs").read_text(encoding="utf-8")
    return int(re.search(r"internal const int ProtocolMax = (\d+);", source).group(1))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--iscc", required=True, type=Path)
    parser.add_argument("--build", required=True, type=int, help="monotonic build number (commit time in seconds)")
    args = parser.parse_args()
    if (platform.system(), platform.machine()) != ("Windows", "AMD64"):
        parser.error("Publish win-x64 on Windows x64")
    output = args.output.resolve()
    publish = output / "publish"
    staging = output / "staging"
    downloads = output / "assets" / "downloads"
    for directory in (publish, staging):
        shutil.rmtree(directory, ignore_errors=True)
    downloads.mkdir(parents=True, exist_ok=True)
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    # SDK resolution starts at the invocation cwd; keep the pin job-local.
    with tempfile.TemporaryDirectory(prefix="fw-node-app-sdk-") as temporary:
        sdk = Path(temporary)
        (sdk / "global.json").write_text(json.dumps({"sdk": {"version": SDK, "rollForward": "disable", "allowPrerelease": False}}), encoding="utf-8")
        if run("dotnet", "--version", cwd=sdk).strip() != SDK:
            parser.error(f"Use SDK {SDK}")
        # Keep all trim/AOT diagnostics visible.
        subprocess.run([
            "dotnet", "publish", str(ROOT / "dotnet/Foxwarm.NodeApp/Foxwarm.NodeApp.csproj"),
            "-c", "Release", "-r", "win-x64", "-p:PublishAot=true", "-p:SelfContained=true",
            f"-p:RuntimeFrameworkVersion={RUNTIME}", f"-p:FoxwarmBuild={args.build}", "-o", str(publish),
        ], cwd=sdk, check=True)
        inventory = [
            platform.platform(),
            run("dotnet", "--info", cwd=sdk),
            run("dotnet", "list", str(ROOT / "dotnet/Foxwarm.NodeApp/Foxwarm.NodeApp.csproj"), "package", "--include-transitive", cwd=sdk),
        ]
    # The program directory: everything published except debug symbols, plus runtime notices.
    shutil.copytree(publish, staging, ignore=shutil.ignore_patterns("*.pdb"))
    if not (staging / "browser-host.bundle.cjs").is_file():
        raise SystemExit("browser-host.bundle.cjs is missing; run npm run build:host first")
    nuget = Path(os.environ.get("NUGET_PACKAGES", str(Path.home() / ".nuget/packages")))
    notices = staging / "notices"
    notices.mkdir(exist_ok=True)
    for package, prefix in [
        ("microsoft.netcore.app.runtime.nativeaot.win-x64", "dotnet"),
        ("microsoft.aspnetcore.app.runtime.win-x64", "aspnetcore"),
    ]:
        files = {path.name.lower(): path for path in (nuget / package / RUNTIME).iterdir()}
        shutil.copyfile(files["license.txt"], notices / f"{prefix}-LICENSE.txt")
        shutil.copyfile(files["third-party-notices.txt"], notices / f"{prefix}-NOTICES.txt")
    shutil.copyfile(ROOT / "LICENSE", staging / "LICENSE.txt")
    executable = staging / "FoxwarmNode.exe"
    if not executable.is_file():
        raise SystemExit("FoxwarmNode.exe was not published")
    # The setup, named after its download channel.
    subprocess.run([
        str(args.iscc), f"/DAppVersion={version}", f"/DSourceDir={staging}", f"/O{downloads}",
        str(ROOT / "scripts/release/foxwarm-node.iss"),
    ], check=True)
    channel = downloads / f"foxwarm-node-win-x64-setup-latest-v{protocol()}.exe"
    (downloads / "foxwarm-node-win-x64-setup.exe").replace(channel)
    size = channel.stat().st_size
    if size > CEILING:
        raise SystemExit(f"{channel.name} is {size} bytes, above the {CEILING}-byte ceiling")
    digest = hashlib.sha256(channel.read_bytes()).hexdigest()
    # LF on Windows too: the channel manifest step compares the sidecar byte for byte.
    (downloads / (channel.name + ".sha256")).write_text(f"{digest}  {channel.name}\n", encoding="utf-8", newline="\n")
    installed = sum(path.stat().st_size for path in staging.rglob("*") if path.is_file())
    summary = {
        "version": version,
        "build": args.build,
        "setup": channel.name,
        "setupBytes": size,
        "sha256": digest,
        "executableBytes": executable.stat().st_size,
        "installedBytes": installed,
    }
    inventory.append(json.dumps(summary, indent=2))
    (output / "BUILD-INPUTS.txt").write_text("\n".join(inventory), encoding="utf-8")
    (output / "size.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
