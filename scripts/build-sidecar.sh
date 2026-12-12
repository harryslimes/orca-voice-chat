#!/usr/bin/env bash
# Builds the audio sidecar (sidecar/, Rust + cpal) into bin/<platform>-<arch>/, where the plugin
# looks for it. Orca installs a plugin from its Git tree with no build step, so the binaries are
# committed: commit them with the executable bit (git keeps it as mode 100755, and Orca's
# installer writes 100755 blobs as 0755).
#
#   scripts/build-sidecar.sh                    # every target this machine can build
#   scripts/build-sidecar.sh linux-x64 win32-x64
#
# Linux and Windows cross-build from Linux with cargo-zigbuild (zig as the linker):
#   rustup target add x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu x86_64-pc-windows-gnu
#   cargo install --locked cargo-zigbuild        # and zig 0.15 on PATH
# Linux targets glibc 2.28, so one binary runs on any desktop distro from 2018 on. cpal links
# libasound; no ALSA headers are needed, only a library to link against, so the script makes a
# stub libasound.so.2 from the symbols of the build machine's own (any arch will do) and the
# real one is found at run time.
#
# macOS needs a Mac (the CoreAudio frameworks only ship with Xcode's SDK):
#   rustup target add aarch64-apple-darwin x86_64-apple-darwin
#   scripts/build-sidecar.sh darwin-arm64 darwin-x64
# The binaries are ad-hoc signed (Apple Silicon refuses to run unsigned code).
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
# Never inside the plugin folder: Orca hashes every file in a dev folder (only .git, .orca and
# node_modules are skipped), and a cargo target dir is thousands of files over its limits.
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/orca-voice-audio-target}"
work="$CARGO_TARGET_DIR/stubs"

host_os="$(uname -s)"
if [ $# -gt 0 ]; then
  targets=("$@")
elif [ "$host_os" = Darwin ]; then
  targets=(darwin-arm64 darwin-x64)
else
  targets=(linux-x64 linux-arm64 win32-x64)
fi

alsa_stub() {
  local zig_target="$1" dir="$work/alsa-$1"
  local lib
  lib="${ALSA_LIB:-$(ls /usr/lib64/libasound.so.2 /usr/lib/x86_64-linux-gnu/libasound.so.2 /usr/lib/aarch64-linux-gnu/libasound.so.2 /usr/lib/libasound.so.2 2>/dev/null | head -1)}"
  [ -n "$lib" ] || { echo "need a libasound.so.2 to copy the symbol list from (set ALSA_LIB)" >&2; exit 1; }
  mkdir -p "$dir/pkgconfig"
  {
    nm -D --defined-only "$lib" | awk '$2 ~ /^[TW]$/ { sub(/@.*/, "", $3); print "void " $3 "(void) {}" }'
    nm -D --defined-only "$lib" | awk '$2 ~ /^[DBR]$/ { sub(/@.*/, "", $3); print "char " $3 "[64];" }'
  } | sort -u >"$dir/stub.c"
  zig cc -target "$zig_target" -shared -fPIC -Wl,-soname,libasound.so.2 -o "$dir/libasound.so" "$dir/stub.c"
  cat >"$dir/pkgconfig/alsa.pc" <<EOF
Name: alsa
Description: link-time stub of libasound
Version: 1.2.0
Libs: -L$dir -lasound
Cflags:
EOF
  echo "$dir/pkgconfig"
}

# cpal reaches PulseAudio (and pipewire-pulse) through the pure-Rust `pulseaudio` crate, whose
# 0.3.2 refuses a whole device list if any sink offers a passthrough encoding newer than MPEG-2
# AAC (PipeWire's HDMI sinks report TrueHD, 7). Without its list the sidecar falls back to ALSA
# and loses the device names. Patched here, at build time, by building from a copy whose
# Cargo.lock may change; the committed one stays as it is.
linux_tree() {
  local tree="$work/linux-tree" crate patched="$work/pulseaudio"
  cargo fetch --locked >/dev/null
  crate="$(ls -d "${CARGO_HOME:-$HOME/.cargo}"/registry/src/*/pulseaudio-0.3.2 | head -1)"
  rm -rf "$tree" "$patched"
  mkdir -p "$tree"
  cp -R "$root/sidecar/Cargo.toml" "$root/sidecar/Cargo.lock" "$root/sidecar/src" "$tree/"
  cp -R "$crate" "$patched"
  chmod -R u+w "$patched"
  perl -0pi -e 's/(Mpeg2Iec61937 = 6,)/$1\n    TruehdIec61937 = 7,\n    DtshdIec61937 = 8,/' "$patched/src/protocol/serde/format_info.rs"
  grep -q 'DtshdIec61937 = 8' "$patched/src/protocol/serde/format_info.rs" || { echo "pulseaudio patch didn't apply" >&2; exit 1; }
  printf '\n[patch.crates-io]\npulseaudio = { path = "%s" }\n' "$patched" >>"$tree/Cargo.toml"
  echo "$tree"
}

place() {
  local from="$1" to="$root/bin/$2"
  mkdir -p "$(dirname "$to")"
  cp "$from" "$to"
  chmod 755 "$to"
  printf '%-14s %8s bytes  %s\n' "$2" "$(wc -c <"$to" | tr -d ' ')" "$to"
}

cd "$root/sidecar"
for t in "${targets[@]}"; do
  case "$t" in
    linux-x64 | linux-arm64)
      arch=x86_64; [ "$t" = linux-arm64 ] && arch=aarch64
      pc="$(alsa_stub "$arch-linux-gnu.2.28")"
      tree="$(linux_tree)"
      (cd "$tree" && PKG_CONFIG_PATH="$pc" PKG_CONFIG_ALLOW_CROSS=1 \
        cargo zigbuild --release --target "$arch-unknown-linux-gnu.2.28")
      place "$CARGO_TARGET_DIR/$arch-unknown-linux-gnu/release/orca-voice-audio" "$t/orca-voice-audio"
      ;;
    win32-x64)
      cargo zigbuild --release --locked --target x86_64-pc-windows-gnu
      place "$CARGO_TARGET_DIR/x86_64-pc-windows-gnu/release/orca-voice-audio.exe" "$t/orca-voice-audio.exe"
      ;;
    darwin-arm64 | darwin-x64)
      [ "$host_os" = Darwin ] || { echo "$t: build on a Mac" >&2; exit 1; }
      arch=aarch64; [ "$t" = darwin-x64 ] && arch=x86_64
      MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-11.0}" \
        cargo build --release --locked --target "$arch-apple-darwin"
      out="$CARGO_TARGET_DIR/$arch-apple-darwin/release/orca-voice-audio"
      codesign --force --sign - "$out"
      place "$out" "$t/orca-voice-audio"
      ;;
    *)
      echo "unknown target $t (linux-x64 linux-arm64 win32-x64 darwin-arm64 darwin-x64)" >&2
      exit 1
      ;;
  esac
done
