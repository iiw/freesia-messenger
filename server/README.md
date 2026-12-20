# Freesia server

The Freesia message server: one Go binary and one PostgreSQL database. It implements the protocol of [the Internet-Draft](../spec/draft-buzanov-freesia.md); its internals are described in [docs/architecture.md](../docs/architecture.md). Clients are served from elsewhere: this server never serves the client.

## Running a server with Docker Compose

You need a machine with a public IP address, a domain name pointing to it, Docker with Compose v2.24 or newer, and ports 80 and 443 free.

1. Copy the configuration template and fill it in:

   ```bash
   cd server
   cp .env.example .env
   ```

   Generate the values it asks for:

   ```bash
   openssl rand -hex 32                          # POSTGRES_PASSWORD, FREESIA_ADMIN_TOKEN
   docker compose run --rm --no-deps server secret-path   # FREESIA_SECRET_PATH
   docker compose run --rm --no-deps server vapid         # FREESIA_VAPID_PRIVATE_KEY
   ```

   `.env` holds secrets: never commit it or share it.

2. Start the stack:

   ```bash
   docker compose up -d
   ```

   The server obtains a Let's Encrypt certificate for `FREESIA_DOMAIN` by itself as it starts and keeps it in the database. See that it worked:

   ```bash
   docker compose logs server
   ```

   After `listening`, a line `TLS certificate` names the day it is valid until. A line `no TLS certificate` gives the reason instead: usually the domain does not point to this machine, or port 80 or 443 is closed. The server tries again by itself.

3. Issue an invite code and give it to a user together with the server address `wss://<domain><secret path>`:

   ```bash
   docker compose exec server freesia invite create --note Alice
   ```

   The code is shown only once. The server stores only its hash.

The address is a secret of its own: whoever does not know the secret path sees an ordinary, empty web site. Share it only with your users.

## Managing the server

The admin commands run inside the server container and call the admin API, which listens on `127.0.0.1:8081` only:

```
docker compose exec server freesia invite create --note Alice [--max-boxes 1000] [--max-bytes 50GB]
docker compose exec server freesia invite list
docker compose exec server freesia invite show <id>
docker compose exec server freesia invite update <id> [--note …] [--max-boxes …] [--max-bytes …]
docker compose exec server freesia invite disable <id>
docker compose exec server freesia invite enable <id>
docker compose exec server freesia invite delete <id>
docker compose exec server freesia stats
```

Add `--json` to get the API's JSON. A disabled code keeps its data: its boxes can be read and deleted, but nothing new can be written. `invite delete` deletes the code together with every box created with it, irreversibly; it asks for the id again (`--yes` skips the question).

A leaked code is deleted, not disabled: disabling would keep the thief's boxes on the user's quota and freeze the user's chats with them. Then issue the user a new code; their client starts again with it.

The admin API itself (`/admin/v1/invites`, `/admin/v1/stats`) takes `Authorization: Bearer <FREESIA_ADMIN_TOKEN>`. Reach it from another machine only through an SSH tunnel or a VPN.

## Configuration

All settings are environment variables, in Docker Compose read from `.env`.

| Variable | Default | Meaning |
|---|---|---|
| `FREESIA_DATABASE_URL` | set by `compose.yaml` | PostgreSQL connection URL |
| `FREESIA_SECRET_PATH` | required | `/` and at least 22 characters of `A-Z a-z 0-9 - . _ ~` |
| `FREESIA_TLS` | `autocert` | `autocert`, `files` or `off` |
| `FREESIA_DOMAIN` | | Domain of the certificate in `autocert` mode |
| `FREESIA_TLS_CERT`, `FREESIA_TLS_KEY` | | Certificate files in `files` mode; reread when they change |
| `FREESIA_LISTEN` | `:443`, or `:8080` with `off` | Address of the main listener |
| `FREESIA_HTTP_LISTEN` | `:80` | `autocert`: Let's Encrypt checks and redirects to HTTPS |
| `FREESIA_TRUSTED_PROXY` | `127.0.0.1,::1` | `off` mode: addresses and prefixes of the reverse proxy; all others are dropped |
| `FREESIA_ROOT_PAGE` | | An HTML file shown at `/`, read as the server starts; without it `/` is an empty page. With Docker, see [A page of your own](#a-page-of-your-own) |
| `FREESIA_ADMIN_LISTEN` | `127.0.0.1:8081` | Address of the admin API |
| `FREESIA_ADMIN_TOKEN` | | At least 32 random bytes written in hex or base64 (`openssl rand -hex 32`); without it the admin API is off |
| `FREESIA_ADMIN_URL` | `http://` and `FREESIA_ADMIN_LISTEN` | Only for the admin commands (`freesia invite …`, `freesia stats`): the admin API they call |
| `FREESIA_STORAGE_LIMIT` | `0` (none) | Server-wide limit on stored data, for example `1TB` |
| `FREESIA_DEFAULT_MAX_BOXES` | `1000` | Box quota of new invite codes |
| `FREESIA_DEFAULT_MAX_BYTES` | `50GB` | Byte quota of new invite codes |
| `FREESIA_DATABASE_CONNECTIONS` | 4, or the number of CPUs where it is higher | Connections to PostgreSQL at most, at least 2. Every request that reads or writes holds one while it runs, and a large deletion may hold one for minutes (at most half of them run at once), so raise it for a busy server; PostgreSQL itself allows 100 by default |
| `FREESIA_MAX_SUBSCRIPTIONS` | `5000` | Subscriptions per connection, at least 1000 |
| `FREESIA_LIMIT_CONNECTIONS_PER_MINUTE`, `FREESIA_LIMIT_CONNECTIONS_BURST` | `60`, `30` | New connections per network address: so many a minute, with a burst |
| `FREESIA_LIMIT_FAILURES_PER_MINUTE`, `FREESIA_LIMIT_FAILURES_BURST` | `10`, `20` | Failed token and invite code checks per network address |
| `FREESIA_LIMIT_PUTS_PER_SECOND`, `FREESIA_LIMIT_PUTS_BURST` | `100`, `500` | `put` requests per network address: so many a second, with a burst |
| `FREESIA_PUSH` | `on` | `off` turns push notifications off: the server never contacts push services |
| `FREESIA_VAPID_PRIVATE_KEY` | | Push key, from `freesia vapid` |
| `FREESIA_VAPID_SUBJECT` | | Contact URI for push services, `mailto:` or `https://`; the server does not start with anything else while push is on, since push services refuse it. A push service that refuses pushes for any other reason is named in the log with its status, and one that cannot be reached with the reason |
| `FREESIA_PUSH_HOSTS` | the push services of common browsers | Push services the server may contact; `*.example.com` matches subdomains |

A network address is an IPv4 address or an IPv6 `/64`.

A quota is a ceiling, not a reservation: twenty codes of 50 GB each can try to use 1 TB, so set `FREESIA_STORAGE_LIMIT`. Set it below what your disk holds: the limit counts the bytes of the records only. On top of them PostgreSQL keeps its own log, usually up to 1 GB and more under load, and about 200 bytes for every record, which is much where records are short. Leave a fifth of the disk and at least 5 GB free, and more if backups go to the same disk.

A full disk stops PostgreSQL, and the server waits for it: clients get no answers, and no stored record is lost. Make room on the disk or enlarge it, then run `docker compose up -d` again. Never delete files of the database by hand. Deleted records give their space back to the database, not to the disk.

The server also bounds the memory that waiting data takes, to an eighth of the memory of the machine or of its container, at least 64 MB. Under load it lets connections take turns and closes those that have stopped or, when others wait for long, are slow; clients then reconnect and go on where they were. Open connections and their subscriptions have a budget of half of the memory of the machine or of its container, at least 128 MB: an idle connection is counted as 96 KB, so a machine with 1 GB holds about 5000 of them. How many connections one network address has is not limited, since many users can share one; when the budget is full, the address that has most gives way: one of its connections is closed to make room for a client of another address, once that client has shown a valid token or invite code, and its own client reconnects later. The headers of a request may take about 8 KB; behind a reverse proxy, its own limits apply as well. A machine with 1 GB of memory is enough for a small server.

### A page of your own

The container sees no file of the machine, so the page is mounted into it by `compose.page.yaml`. Put the page in `server/page/index.html`, readable by everyone (the server runs as an unprivileged user), and name the file in `.env` after the others:

```bash
mkdir -p page && cp ~/my-page.html page/index.html && chmod 755 page && chmod 644 page/index.html
echo 'COMPOSE_FILE=compose.yaml:compose.page.yaml' >> .env   # behind a proxy: compose.yaml:compose.proxy.yaml:compose.page.yaml
docker compose up -d
```

`.env` may hold one `COMPOSE_FILE` line only: if it has one already, add `:compose.page.yaml` to its end instead. The page is read as the server starts; after a change, run `docker compose restart server`. A page that cannot be read stops the server, and `docker compose logs server` says why.

## TLS modes

- **`autocert`** (default): the server gets and renews a Let's Encrypt certificate itself and listens on ports 443 and 80. Certificates are kept in the database, so restarts do not run into Let's Encrypt's limits. The certificate's private key therefore ends up in database backups.
- **`files`**: you manage the certificate, for example with certbot, mount the directory with its files into the container and set `FREESIA_TLS_CERT` and `FREESIA_TLS_KEY`. Renewed files are picked up without a restart. Port 443 only. See [Certificates from certbot](#certificates-from-certbot).
- **`off`**: plain HTTP behind a reverse proxy that handles HTTPS. The server accepts connections only from `FREESIA_TRUSTED_PROXY` and takes the client address from the last entry of `X-Forwarded-For`. Use `compose.proxy.yaml`: name both files in `.env`, so that every `docker compose` command of this guide uses them:

  ```bash
  COMPOSE_FILE=compose.yaml:compose.proxy.yaml
  ```

  The server then listens on `127.0.0.1:8080` for the proxy. If the stack already ran without the proxy, run `docker compose down` **before** you add the line, then `docker compose up -d`: the stack's network changes. The data stays; only `down -v` would delete it.

In the modes `autocert` and `files` the server looks at the certificate every 15 minutes and writes to its log when it cannot be obtained or read, when it ends soon without having been renewed, and when it has expired.

### Certificates from certbot

certbot keeps its files readable for root only, and the server does not run as root: it has the user id 65532. Do not mount `/etc/letsencrypt`, and do not mount single files either, because a renewed file would not reach the container. Let certbot copy the files into a directory of their own instead. Save this as `/etc/letsencrypt/renewal-hooks/deploy/freesia.sh` and make it executable (`chmod +x`):

```bash
#!/bin/sh
set -e
from=/etc/letsencrypt/live/chat.example.org
to=/srv/freesia-certs
install -d -m 700 -o 65532 -g 65532 "$to"
install -m 600 -o 65532 -g 65532 "$from/privkey.pem" "$to/privkey.pem"
install -m 600 -o 65532 -g 65532 "$from/fullchain.pem" "$to/fullchain.pem"
```

Run it once by hand as root; certbot runs it after every renewal. Then create `compose.override.yaml` next to `compose.yaml`, which Docker Compose reads by itself:

```yaml
services:
  server:
    volumes:
      - /srv/freesia-certs:/certs:ro
    ports: !override # port 80 stays free for certbot
      - "443:443"
      - "127.0.0.1:8081:8081"
```

and set in `.env`:

```bash
FREESIA_TLS=files
FREESIA_TLS_CERT=/certs/fullchain.pem
FREESIA_TLS_KEY=/certs/privkey.pem
```

### Behind a reverse proxy

A server behind nginx or Caddy next to a real website hides best: the TLS handshake and the headers are the proxy's, and the root shows a living site. Without a proxy, a careful probe can recognise Go's TLS stack. The server itself offers HTTP/1.1 only, not HTTP/2, and answers a request it cannot read with the same status and an empty body, without Go's own error texts. The proxy must pass WebSocket upgrades, keep long idle connections open and keep **no access log**: it would record your users' addresses and the secret path.

Caddy, passing only the secret path to Freesia and serving a website for everything else:

```
chat.example.org {
	log {
		output discard
	}
	handle /<secret path> {
		reverse_proxy 127.0.0.1:8080
	}
	handle {
		root * /srv/www
		file_server
	}
}
```

nginx:

```
server {
    listen 443 ssl;
    server_name chat.example.org;
    ssl_certificate     /etc/letsencrypt/live/chat.example.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/chat.example.org/privkey.pem;
    ssl_protocols TLSv1.3;
    access_log off;

    location = /<secret path> {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
        proxy_request_buffering off;
        proxy_buffering off;
        client_max_body_size 2m;
    }
    location / {
        root /srv/www;
    }
}
```

Without a website of your own, pass every path to Freesia unchanged instead: the root page, `404` and the secret path then behave exactly as without a proxy (an empty page at the root, or the page you set with `FREESIA_ROOT_PAGE`). Caddy:

```
chat.example.org {
	log {
		output discard
	}
	reverse_proxy 127.0.0.1:8080
}
```

nginx: the same `server` block with a single `location`:

```
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
        proxy_request_buffering off;
        proxy_buffering off;
        client_max_body_size 2m;
    }
```

## Push notifications

With `FREESIA_PUSH=on`, clients can subscribe their devices, and the server sends an empty push through Apple, Google or Mozilla when a record arrives: no content, only the fact that something arrived. The push service sees when a device is notified. Turn push off with `FREESIA_PUSH=off` if you do not want your server to contact them; clients then do not offer notifications.

Changing the VAPID key makes every device subscribe again on its next connection.

## Upgrading

Make a backup first (see below), then get the new sources and build them:

```bash
cd server
docker compose exec db pg_dump -U freesia -Fc freesia > ~/freesia-$(date +%F).dump
git pull
docker compose up -d --build
docker compose logs server
docker compose exec server freesia version   # e.g. "freesia 2, protocol 1"
```

Without `--build`, Docker Compose goes on with the old image and says nothing. The new version changes the database as it starts; a change that fails is undone whole, and the log names the reason. Clients reconnect by themselves. To go back to an older version after the database has changed, check it out, run `docker compose build`, and restore the backup as described below.

Docker Compose does not upgrade PostgreSQL across its major versions by itself: a new major version does not read the old files. Should `compose.yaml` ever name a newer one, make a dump with the old version, remove the volume, and restore the dump as described below.

## Backups and restoring

Back up the PostgreSQL database; it holds everything, records included:

```bash
docker compose exec db pg_dump -U freesia -Fc freesia > ~/freesia-$(date +%F).dump
```

Back up `.env` too, apart from the database and as carefully as a password: without the same `FREESIA_SECRET_PATH` no client finds the server again, and with another `FREESIA_VAPID_PRIVATE_KEY` notifications stop until each device connects.

**On a schedule.** A line in the crontab (`crontab -e`) of a user who may run `docker`, here every night at 3:30, keeping the backups of the last seven days (`%` must be written `\%` in a crontab):

```
30 3 * * * cd /path/to/freesia-messenger/server && docker compose exec -T db pg_dump -U freesia -Fc freesia > ~/backups/next.dump && mv ~/backups/next.dump ~/backups/freesia-$(date +\%F).dump && find ~/backups -name 'freesia-*.dump' -mtime +7 -delete
```

Make the folder first (`mkdir -m 700 ~/backups`). A dump that fails leaves `next.dump` and never replaces a good backup. A backup on the same disk is lost with it: copy the folder to another machine too, for example with `rsync` in the next line of the crontab. Try a restore now and then, on another machine.

For a large server, use a physical backup (`pg_basebackup` or WAL archiving). Keep backups for a short time: deleted data lives on in them, and a stolen backup stays dangerous for as long as any chat key could leak.

**Restoring.** A restored database has lost the records stored after the backup, and clients that saw them would take new records with the same numbers for old ones. Before clients connect, raise every box's head with `freesia restored N`, where N counts the restores of this server, this one included (1 the first time, 2 the second, …). Keep that number apart from the backups, for example as a line `# restores: 1` in the copy of `.env`, and raise it with every restore.

```bash
docker compose stop server
docker compose up -d --wait db
docker compose exec db dropdb -U freesia --if-exists --force freesia
docker compose exec db createdb -U freesia freesia
docker compose exec -T db pg_restore -U freesia -d freesia < ~/freesia-2026-12-01.dump
docker compose run --rm server restored 1
docker compose up -d
```

On a new machine, put the saved `.env` next to `compose.yaml` first; the same commands then work there.

Boxes deleted after the backup come back with it. The more recent the backup, the smaller this risk.

## Watching the server

The server has no health or metrics endpoint of its own. What to watch:

- **Is it up?** Any uptime monitor can ask for `https://<domain>/`: the server answers `200`, with the empty page or yours, and nothing else there tells a stranger what runs on the machine. Never give a monitor the secret path. `restart: unless-stopped` in `compose.yaml` starts the containers again after a crash or a reboot; `docker compose ps` shows their state.
- **The disk.** A full disk stops PostgreSQL (see [Configuration](#configuration)). A crontab line that writes when the disk holding Docker's data is over 80 % full; cron mails what a line prints to the user, where the machine can send mail (`MAILTO`):

  ```
  0 * * * * df --output=pcent /var/lib/docker | tail -1 | tr -dc 0-9 | awk '$1 > 80 { print "Freesia: the disk is " $1 "\% full" }'
  ```

- **The certificate** (`autocert`, `files`): the log says until when it is valid, and warns when it ends soon or has expired: `docker compose logs server | grep -i certificate`.
- **Use.** `docker compose exec server freesia stats` names the stored bytes against the quotas, the size of the database and the open connections.

## Privacy of the operator's logs

The server logs no box identifiers, tokens, IP addresses or the secret path. Keep it that way in everything around it: no access logs in a reverse proxy, short-lived backups. Compose keeps container logs locally with the `local` driver; set `logging: driver: none` for the server if you want none at all.

## Development

```bash
go test ./...                                   # unit tests
FREESIA_TEST_DATABASE_URL=postgres://… go test -p 1 ./...   # also the tests that need a database: end-to-end,
                                                # admin commands, push subscriptions, the TLS cache;
                                                # they drop and recreate the server's tables
scripts/dev.sh                                  # a throwaway server for client tests
```

`scripts/dev.sh` starts a temporary PostgreSQL cluster and the server with TLS and push off on a free loopback port, raises the per-address connection and failure limits (so that test runs one after another are not refused with 429; set the `FREESIA_LIMIT_*` variables to override), creates an invite code and prints `FREESIA_SERVER`, `FREESIA_INVITE`, `FREESIA_ADMIN_URL` and `FREESIA_ADMIN_TOKEN`. It needs Go and the PostgreSQL server binaries (`PG_BIN` if they are not on `PATH`) and removes everything when interrupted.
