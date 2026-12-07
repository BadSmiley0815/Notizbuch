#!/bin/sh
# Baut das Synology-Paket (SPK) aus server/ und spk/.
# Aufruf: tools/build-spk.sh <Version-Build>   z. B. 1.9.1-0044
# Die Windows- und Android-App (für die Auto-Updates) werden aus releases/ übernommen:
#   CLIENT_EXE=releases/Notizbuch-Setup-1.7.4.exe CLIENT_APK=releases/Notizbuch-1.7.9.apk
set -e
VER="$1"
[ -n "$VER" ] || { echo "Aufruf: $0 <Version-Build>"; exit 1; }
ROOT=$(cd "$(dirname "$0")/.." && pwd)
CLIENT_EXE=${CLIENT_EXE:-$(ls "$ROOT"/releases/Notizbuch-Setup-*.exe 2>/dev/null | sort -V | tail -1)}
CLIENT_APK=${CLIENT_APK:-$(ls "$ROOT"/releases/Notizbuch-*.apk 2>/dev/null | sort -V | tail -1)}
OUT=${OUT:-$ROOT/dist}
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT

mkdir -p "$W/pkg/app/client" "$OUT"
cp "$ROOT/server/server.py" "$ROOT/server/mcp.py" "$W/pkg/app/"
cp -a "$ROOT/server/static" "$W/pkg/app/static"
cp -a "$ROOT/spk/ui" "$W/pkg/ui"
find "$W/pkg" -name '__pycache__' -prune -exec rm -rf {} +

# Clients für die Auto-Updates (Prüfsumme SHA-512 wie electron-updater)
add_client() {   # Datei json-Name
  f="$1"; [ -f "$f" ] || return 0
  n=$(basename "$f")
  v=$(echo "$n" | sed -E 's/^Notizbuch-(Setup-)?([0-9.]+)\.(exe|apk)$/\2/')
  cp "$f" "$W/pkg/app/client/$n"
  sha=$(openssl dgst -sha512 -binary "$f" | base64 -w0)
  size=$(stat -c %s "$f")
  printf '{\n "version": "%s",\n "file": "%s",\n "size": %s,\n "sha512": "%s"\n}' "$v" "$n" "$size" "$sha" > "$W/pkg/app/client/$2"
}
add_client "$CLIENT_EXE" client.json
add_client "$CLIENT_APK" android.json

(cd "$W/pkg" && tar -czf "$W/package.tgz" --owner=0 --group=0 app ui)

mkdir -p "$W/spk"
cp "$W/package.tgz" "$W/spk/"
cp -a "$ROOT/spk/conf" "$ROOT/spk/scripts" "$ROOT/spk/WIZARD_UIFILES" "$ROOT/spk/PACKAGE_ICON.png" "$ROOT/spk/PACKAGE_ICON_256.png" "$W/spk/"
chmod 755 "$W/spk/scripts/"*
sum=$(md5sum "$W/package.tgz" | cut -d' ' -f1)
sed -e "s/^version=.*/version=\"$VER\"/" \
    -e "s/^checksum=.*/checksum=\"$sum\"/" \
    -e "s/^create_time=.*/create_time=\"$(date +%Y%m%d-%H:%M:%S)\"/" "$ROOT/spk/INFO" > "$W/spk/INFO"
(cd "$W/spk" && tar -cf "$OUT/Notizbuch-$VER.spk" --owner=0 --group=0 INFO PACKAGE_ICON.png PACKAGE_ICON_256.png WIZARD_UIFILES conf scripts package.tgz)
echo "$OUT/Notizbuch-$VER.spk"
