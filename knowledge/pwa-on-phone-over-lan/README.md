# Trying the PWA on a phone over the local network

| File | Purpose |
|---|---|
| `serve_pwa.py` | Serves `clients/freesia-pwa` over HTTPS on port 8444 and the local CA certificate over plain HTTP on port 8445 |
| `bot.mjs` | A test contact for the phone: the PWA core in Node; writes a contact QR code and replies to every message after 8 s |

## Situation

The author wants to see the client on a phone. A page from `http://<LAN IP>` is not a secure context: service workers, OPFS, the camera and push need HTTPS, and the app refuses to start ("Missing: OPFS"). An HTTPS page may only open `wss://`, so the server needs TLS too. Push on iPhone also needs the app added to the Home Screen.

## Solution

The author keeps the test CA for future phone tests ("better to keep the keys and store them", 2026-12-12). It lives outside this repository, in the author's private test-stand repository (its local path is in Claude's memory; folder `lan/`; moved there from `~/.freesia-dev/lan/` on 2026-12-12): `ca.crt`/`ca.key` ("Freesia dev CA 2036 (local test)", valid until 2036-12-09; it replaced a 30-day CA on 2026-12-12 because the author wants the stand to last, so the iPhone must have the new one installed), the server certificate, `lan.sh`, `serve_pwa.py`, `new-server-cert.sh` (new server certificate for the current Wi-Fi address) and a `README.txt`. Start from there; do not make a new CA unless the old one has expired, or the phone has to reinstall it. Make the CA long-lived (ten years) and server certificates at most 825 days: iOS rejects a TLS server certificate valid for longer, even under a user-installed CA (Apple, "Requirements for trusted certificates in iOS 13 and macOS 10.15"); 800 days is used. A new CA needs `-CAcreateserial`, otherwise `openssl x509 -req` fails on the missing `ca.srl` and leaves an empty `server.crt`. The same private repository holds a lasting test stand (its own folder, README and scripts to build, deploy and check it). The landing page runs there too, as an app of its own on its own port (folder `landing/`, `landing/deploy.sh` after committing landing changes here). Stand addresses and secrets go there, never into this public repository.

To set everything up from scratch:

Work in the scratchpad: the CA key, the server key and the generated script never go into the repository. `IP=$(ipconfig getifaddr en0)`.

1. A local CA and a server certificate for the IP (iOS wants SAN, serverAuth and a short validity):
   ```sh
   openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 -subj "/CN=Freesia dev CA (local test)" \
     -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" -keyout ca.key -out ca.crt
   openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$IP" -keyout server.key -out server.csr
   printf "subjectAltName=IP:$IP\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature\nbasicConstraints=critical,CA:FALSE\n" > ext.cnf
   openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 800 -extfile ext.cnf -out server.crt
   mkdir pub && cp ca.crt pub/freesia-dev-ca.crt
   ```
2. The server: a copy of `server/scripts/dev.sh` with `HERE` set to the absolute `server/` path, `PORT=8443`, `FREESIA_TLS=files`, `FREESIA_TLS_CERT`/`FREESIA_TLS_KEY` pointing at `server.crt`/`server.key`, `FREESIA_LISTEN="0.0.0.0:$PORT"`, and `wss://$IP` in the printed `FREESIA_SERVER`. Push on: `FREESIA_PUSH=on FREESIA_VAPID_SUBJECT=mailto:dev@example.org` and `FREESIA_VAPID_PRIVATE_KEY` from `freesia vapid`. Edit the copy with an exact replacement and check `PORT`/`PGPORT` afterwards: a first attempt put 8443 on PostgreSQL.
3. The client: `python3 -I serve_pwa.py <repo>/clients/freesia-pwa <folder with server.crt as fullchain.pem and server.key>`.
4. The bot: `NODE_EXTRA_CA_CERTS=ca.crt OUT=<folder> node bot.mjs` with the server's env; show `contact.svg` on the Mac screen and scan it from the phone, or paste `contact.txt`.
5. On the phone (same Wi-Fi):
   - iPhone: open `http://$IP:8445/freesia-dev-ca.crt` in Safari, install the profile (Settings → Profile Downloaded), then enable it under Settings → General → About → Certificate Trust Settings. Open `https://$IP:8444`, Share → Add to Home Screen, start it from there.
   - Android: download the same file, then Settings → Security → Encryption & credentials → Install a certificate → CA certificate. Open `https://$IP:8444` in Chrome.
   - Afterwards remove the profile (iPhone: Settings → General → VPN & Device Management) or the CA (Android: Trusted credentials → User).

## How to verify

From the Mac: `curl --cacert ca.crt https://$IP:8444/` gives 200; `NODE_EXTRA_CA_CERTS=ca.crt node --test test/integration.test.js` in `clients/freesia-pwa` with the server's env passes over `wss://`.

## Updating a running local stand without losing its accounts

The stand's script (a copy of `dev.sh`) removes its PostgreSQL cluster and its secrets on exit, so stopping it the usual way erases every test account. To swap in a new server build (done 2026-12-18, server 751faa8):

1. `go build -o <stand>/run/freesia-<commit> ./cmd/freesia` in `server/`.
2. Save the running server's settings: `umask 077; ps eww -o command= -p <serve pid> | tr ' ' '\n' | grep -E '^(FREESIA_[A-Z_]+|TMPDIR)=' > <stand>/run/serve.env`. They hold the database URL, the secret path, the admin token and the VAPID key: keep them in the scratchpad only.
3. `kill -9` the stand's **shell** (`sh lan.sh`), so its cleanup trap never runs. PostgreSQL keeps running (it is a daemon of `pg_ctl`), and the old server goes on serving.
4. `kill -TERM` the old server, then start the new one as a background task: `set -a; . run/serve.env; set +a; exec run/freesia-<commit> serve 2>> run/server-<commit>.log`.
When the running server is a background task of the session, stopping that task (TaskStop) is step 4's `kill -TERM`; done so again for server e819315.
5. Check: `curl -sk https://localhost:9443/` gives 200, and `freesia stats` with the same env shows the old box count. Clients reconnect by themselves; the PWA on the iOS Simulator then sent a message with ✓.

To swap in a new PWA (done 2026-12-18, PWA 144): the stand's folder is a plain `git archive HEAD clients/freesia-pwa` (tests included, no local edits), and `serve_pwa.py` serves it by path on every request, so extract the new copy beside it and swap with two `mv` (the old one renamed `freesia-pwa.<old version>`); no restart. `curl -sk https://localhost:9444/sw.js | grep VERSION` shows the new number at once.

The PostgreSQL left this way is no longer stopped by anything: stop it with `pg_ctl -D <stand>/run/freesia-dev.*/pg stop` when the stand is no longer needed.

To bring the PWA on the stand up to date on the iOS Simulator: open the Home Screen app, Settings → App version → Check for update → Update. "This is the latest version." afterwards confirms it. Send simulator taps one at a time, each after a screenshot: a tap sent together with the one that changes the screen lands on the old layout (the composer moves up when the keyboard bar shows).

## Pitfalls

- The macOS firewall was off here; with it on, macOS asks to allow incoming connections for `freesia` and `python3`.
- The Claude desktop app's built-in browser pane did not trust this CA even after the author added it to the login keychain (2026-12-12): the page at `https://<IP>:8444` opened, but the service worker failed ("An unknown error occurred when fetching the script") and `wss://<IP>:8443` failed, so creating an account said "the server cannot be reached". Not known whether restarting the app helps. Use the PWA core in Node (`bot.mjs`) as a PWA participant instead.
- With the CA in the login keychain, Go trusts it (a `tls.Dial` to `<IP>:8443` succeeds), and the console client works over the LAN.
- The console client (Go) does not trust this CA on macOS: Go verifies with the system Keychain and ignores `SSL_CERT_FILE` there (checked 2026-12-12: `x509: “<IP>” certificate is not trusted`). For a second participant on the Mac use the PWA core in Node with `NODE_EXTRA_CA_CERTS`, as `bot.mjs` does.

## Source

The author's request to see the app on a phone, 2026-12-12.
