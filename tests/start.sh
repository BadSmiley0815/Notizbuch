#!/bin/sh
# Startet Mock-DSM und einen frischen Notizbuch-Server für Tests: https://127.0.0.1:8770
T=$(cd "$(dirname "$0")" && pwd); R=$(dirname "$T")
W=${NB_TEST_DIR:-/tmp/nbtest}
pkill -f "mock_dsm.py 5999" 2>/dev/null; [ -f "${NB_TEST_DIR:-/tmp/nbtest}/server.pid" ] && kill $(cat "${NB_TEST_DIR:-/tmp/nbtest}/server.pid") 2>/dev/null; sleep 0.4
rm -rf "$W/data" "$W/import"; mkdir -p "$W/data" "$W/import" "$W/tls"
[ -f "$W/tls/cert.pem" ] || openssl req -x509 -newkey rsa:2048 -nodes -keyout "$W/tls/key.pem" -out "$W/tls/cert.pem" -days 3650 -subj "/CN=127.0.0.1" >/dev/null 2>&1
(setsid python3 "$T/mock_dsm.py" 5999 > "$W/dsm.log" 2>&1 &)
(cd "$R/server" && NOTES_DATA="$W/data" NOTES_IMPORT="$W/import" NOTES_PORT=8770 NOTES_HOST=127.0.0.1 \
  NOTES_DSM_URL=http://127.0.0.1:5999 NOTES_PASSWD="$T/passwd" NOTES_GROUP="$T/group" NOTES_TLS_CERT="$W/tls/cert.pem" NOTES_TLS_KEY="$W/tls/key.pem" \
  setsid sh -c 'echo $$ > "$0/server.pid"; exec python3 server.py' "$W" > "$W/server.log" 2>&1 &)
for i in $(seq 1 50); do curl -sk https://127.0.0.1:8770/api/status >/dev/null 2>&1 && exit 0; sleep 0.2; done
echo "Server startet nicht:"; tail -20 "$W/server.log"; exit 1
