#!/bin/sh
# Run in the accepted static-musl builder after publish. No runtime downloads.
set -eu
out=$1
mkdir -p "$out/notices"
notices="$out/notices"
nuget="${NUGET_PACKAGES:-/root/.nuget/packages}"
cp /publish/Foxwarm.CliNode "$out/"
cp "$nuget/microsoft.netcore.app.runtime.nativeaot.linux-musl-x64/10.0.14/LICENSE.TXT" "$notices/dotnet-LICENSE.txt"
cp "$nuget/microsoft.netcore.app.runtime.nativeaot.linux-musl-x64/10.0.14/THIRD-PARTY-NOTICES.TXT" "$notices/dotnet-NOTICES.txt"
cp "$nuget/microsoft.aspnetcore.app.runtime.linux-musl-x64/10.0.14/LICENSE.txt" "$notices/aspnetcore-LICENSE.txt"
cp "$nuget/microsoft.aspnetcore.app.runtime.linux-musl-x64/10.0.14/THIRD-PARTY-NOTICES.TXT" "$notices/aspnetcore-NOTICES.txt"
# Record the actual Alpine versions; the accepted image's repositories are mutable.
version() { apk info -v | sed -n "s/^$1-\([0-9].*\)-r[0-9]*$/\1/p"; }
notice_inputs="$(dirname "$0")/notices"
copy_notice() {
    if [ ! -s "$notice_inputs/$2" ]; then
        printf 'Missing vendored notice for installed package version: %s\n' "$2" >&2
        exit 1
    fi
    cp "$notice_inputs/$2" "$notices/$1"
    printf '%s %s\n' "$1" "$3" >> "$notices/SOURCES.txt"
}
musl=$(version musl)
icu=$(version icu-static)
openssl=$(version openssl-libs-static)
zlib=$(version zlib-static)
gcc=$(version gcc)
copy_notice musl-COPYRIGHT.txt "musl-$musl.txt" "https://git.musl-libc.org/cgit/musl/plain/COPYRIGHT?h=v$musl"
copy_notice ICU-LICENSE.txt "icu-$icu.txt" "https://raw.githubusercontent.com/unicode-org/icu/release-$icu/LICENSE"
copy_notice OpenSSL-LICENSE.txt "openssl-$openssl.txt" "https://raw.githubusercontent.com/openssl/openssl/openssl-$openssl/LICENSE.txt"
copy_notice zlib-LICENSE.txt "zlib-$zlib.txt" "https://raw.githubusercontent.com/madler/zlib/v$zlib/LICENSE"
copy_notice GCC-COPYING3.txt "gcc-$gcc-COPYING3.txt" "https://raw.githubusercontent.com/gcc-mirror/gcc/releases/gcc-$gcc/COPYING3"
copy_notice GCC-RUNTIME-EXCEPTION.txt "gcc-$gcc-COPYING.RUNTIME.txt" "https://raw.githubusercontent.com/gcc-mirror/gcc/releases/gcc-$gcc/COPYING.RUNTIME"
{
    printf 'SDK image input: %s\n' "$SDK_IMAGE"
    printf 'ICU data input: %s\n' "$ICU_DATA_PATH"
    dotnet --info
    apk info -v
    gcc --version
    clang --version
    dotnet list dotnet/Foxwarm.CliNode/Foxwarm.CliNode.csproj package --include-transitive
    file /publish/Foxwarm.CliNode
    readelf -h -l -d /publish/Foxwarm.CliNode
} > "$out/BUILD-INPUTS.txt"
