#!/bin/sh
set -eu

case "$(dpkg --print-architecture)" in
  amd64) rid=linux-x64 ;;
  arm64) rid=linux-arm64 ;;
  *) exit 1 ;;
esac

# Delivery.targets collects runtime assets and notices for the selected image.
npm run build:assets
dotnet publish dotnet/Foxwarm/Foxwarm.csproj -c Release -r "$rid" --self-contained true \
  -p:FoxwarmHosted="$FoxwarmHosted" -p:PublishAot=true -p:StripSymbols=true \
  -p:DebugType=None -p:DebugSymbols=false -o /out
find /out \( -name '*.dbg' -o -name '*.pdb' -o -name '*.xml' \) -delete
test ! -e /out/Foxwarm.dll