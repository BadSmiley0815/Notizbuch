"""Startet Mock-DSM und einen frischen Notizbuch-Server für Tests (https://127.0.0.1:8770) – auch unter Windows.
Gleiches Verhalten wie start.sh; Zertifikat per openssl oder (falls vorhanden) mit dem Python-Paket cryptography."""
import os, shutil, signal, subprocess, sys, tempfile, time, urllib.request, ssl

T = os.path.dirname(os.path.abspath(__file__))
R = os.path.dirname(T)
W = os.environ.get("NB_TEST_DIR") or os.path.join(tempfile.gettempdir(), "nbtest")


def stop(name):
    f = os.path.join(W, name)
    try:
        pid = int(open(f).read().strip())
    except (OSError, ValueError):
        return
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", str(pid), "/F", "/T"], capture_output=True)
        else:
            os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
    os.remove(f)


def cert(tls):
    c, k = os.path.join(tls, "cert.pem"), os.path.join(tls, "key.pem")
    if os.path.exists(c):
        return c, k
    try:
        import datetime
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import rsa
        from cryptography.x509.oid import NameOID
        import ipaddress
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
        now = datetime.datetime.now(datetime.timezone.utc)
        crt = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
               .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(days=1))
               .not_valid_after(now + datetime.timedelta(days=3650))
               .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), False)
               .sign(key, hashes.SHA256()))
        open(c, "wb").write(crt.public_bytes(serialization.Encoding.PEM))
        open(k, "wb").write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL,
                                              serialization.NoEncryption()))
    except ImportError:
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", k, "-out", c,
                        "-days", "3650", "-subj", "/CN=127.0.0.1"], check=True, capture_output=True)
    return c, k


def main():
    os.makedirs(W, exist_ok=True)
    stop("dsm.pid")
    stop("server.pid")
    time.sleep(0.4)
    for d in ("data", "import"):
        shutil.rmtree(os.path.join(W, d), ignore_errors=True)
        os.makedirs(os.path.join(W, d))
    os.makedirs(os.path.join(W, "tls"), exist_ok=True)
    c, k = cert(os.path.join(W, "tls"))
    flags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
    dsm = subprocess.Popen([sys.executable, os.path.join(T, "mock_dsm.py"), "5999"],
                           stdout=open(os.path.join(W, "dsm.log"), "w"), stderr=subprocess.STDOUT,
                           creationflags=flags, start_new_session=os.name != "nt")
    open(os.path.join(W, "dsm.pid"), "w").write(str(dsm.pid))
    env = dict(os.environ, NOTES_DATA=os.path.join(W, "data"), NOTES_IMPORT=os.path.join(W, "import"),
               NOTES_PORT="8770", NOTES_HOST="127.0.0.1", NOTES_DSM_URL="http://127.0.0.1:5999",
               NOTES_PASSWD=os.path.join(T, "passwd"), NOTES_GROUP=os.path.join(T, "group"),
               NOTES_TLS_CERT=c, NOTES_TLS_KEY=k)
    srv = subprocess.Popen([sys.executable, "server.py"], cwd=os.path.join(R, "server"), env=env,
                           stdout=open(os.path.join(W, "server.log"), "w"), stderr=subprocess.STDOUT,
                           creationflags=flags, start_new_session=os.name != "nt")
    open(os.path.join(W, "server.pid"), "w").write(str(srv.pid))
    ctx = ssl.create_default_context()
    ctx.check_hostname, ctx.verify_mode = False, ssl.CERT_NONE
    for _ in range(50):
        try:
            urllib.request.urlopen("https://127.0.0.1:8770/api/status", context=ctx, timeout=2)
            return 0
        except OSError:
            time.sleep(0.2)
    print("Server startet nicht:")
    print(open(os.path.join(W, "server.log")).read()[-2000:])
    return 1


if __name__ == "__main__":
    sys.exit(main())
