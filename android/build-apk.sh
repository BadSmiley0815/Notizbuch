#!/bin/sh
# Baut die Android-App (APK) ohne Android Studio/Gradle.
# Aufruf: build-apk.sh 1.6.0   -> dist/Notizbuch-1.6.0.apk
set -e
VER="$1"
[ -n "$VER" ] || { echo "Version fehlt"; exit 1; }
A=/home/claude/android
SDK23=/usr/lib/android-sdk/platforms/android-23/android.jar   # Ressourcen (aapt2)
SDK35=/home/claude/android-sdk/android-35/android.jar         # Java-Schnittstellen
STATIC=${STATIC:-/home/claude/build/app/static}
B=$A/out
rm -rf $B; mkdir -p $B/assets/static $B/gen $B/classes $B/res $A/dist

# Oberfläche (ohne Service Worker) + Brücke
cp -r $STATIC/. $B/assets/static/
rm -f $B/assets/static/sw.js
cp -r $A/assets/shell $B/assets/
python3 - "$B/assets/static" "$VER" > $B/assets/ui-bundled.json <<'PY'
import sys, os, hashlib, json
root, ver = sys.argv[1], sys.argv[2]
files = {}
for d, _, names in os.walk(root):
    for n in names:
        full = os.path.join(d, n); rel = os.path.relpath(full, root).replace(os.sep, '/')
        if rel in ('sw.js', '.meta.json'): continue
        files[rel] = hashlib.sha256(open(full, 'rb').read()).hexdigest()
joined = ''.join('%s:%s\n' % (k, files[k]) for k in sorted(files))
print(json.dumps({"hash": hashlib.sha256(joined.encode()).hexdigest(), "version": ver}))
PY

# Versionsnummer: 1.6.0 -> 10600
CODE=$(python3 -c "import sys;a=(sys.argv[1].split('-')[0].split('.')+['0','0'])[:3];print(int(a[0])*10000+int(a[1])*100+int(a[2]))" "$VER")
sed "s/@VERSION@/$VER/; s/@VERSIONCODE@/$CODE/" $A/AndroidManifest.xml > $B/AndroidManifest.xml

# Ressourcen
aapt2 compile --dir $A/res -o $B/res/res.zip
aapt2 link -I $SDK23 --manifest $B/AndroidManifest.xml -A $B/assets --java $B/gen \
  --min-sdk-version 26 --target-sdk-version 35 --version-code $CODE --version-name $VER \
  -o $B/base.apk $B/res/res.zip

# Java -> Dalvik
find $A/src $B/gen -name '*.java' > $B/sources.txt
javac -nowarn -Xlint:none -source 8 -target 8 -encoding UTF-8 -bootclasspath $SDK35 -d $B/classes @$B/sources.txt 2>&1 | grep -v -E 'JAVA_TOOL_OPTIONS|warning: \[options\]|^[0-9]+ warnings?$' || true
[ -f $B/classes/de/rausch/notizbuch/MainActivity.class ] || { echo "Kompilieren fehlgeschlagen"; exit 1; }
dalvik-exchange --dex --min-sdk-version=26 --output=$B/classes.dex $B/classes
(cd $B && cp base.apk unsigned.apk && zip -q -j unsigned.apk classes.dex)

# Ausrichten und signieren (immer mit demselben Schlüssel, sonst klappen Updates nicht)
zipalign -f -p 4 $B/unsigned.apk $B/aligned.apk
PW=$(sed -n 's/^storePassword=//p' $A/keystore.properties)
OUT=$A/dist/Notizbuch-$VER.apk
apksigner sign --ks $A/notizbuch-release.jks --ks-pass pass:$PW --ks-key-alias notizbuch --min-sdk-version 26 --out $OUT $B/aligned.apk 2>&1 | grep -v JAVA_TOOL || true
apksigner verify --min-sdk-version 26 $OUT 2>&1 | grep -v JAVA_TOOL
rm -f $OUT.idsig
echo "$OUT"
