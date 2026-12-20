# Docker commands hang on docker-credential-desktop

## Situation

`docker compose up --build` or `docker pull` started from the Bash tool prints nothing and never finishes; `ps aux | grep docker-credential` shows a `docker-credential-desktop get` process that sits there. Docker Desktop's credential helper waits for macOS keychain access, which a background shell cannot grant.

## Solution

Public images need no credentials, so run Docker with a config that has no credential store:

```sh
mkdir -p "$TMP/dockercfg"
echo '{}' > "$TMP/dockercfg/config.json"
ln -sf ~/.docker/cli-plugins "$TMP/dockercfg/cli-plugins"   # keeps `docker compose` available
DOCKER_CONFIG="$TMP/dockercfg" docker compose -p freesiacheck -f compose.yaml -f compose.proxy.yaml up -d --build
```

Kill only the hung processes your own command started.

## How to verify

The same command finishes; on 2026-12-11 `server/compose.yaml` with `compose.proxy.yaml` started `postgres:19` and the server, and `freesia stats`, `freesia invite create` and `invite list` worked inside the container.

## Pitfalls

`docker compose config` needs `server/.env` to exist. Make a temporary one with generated values (`openssl rand -hex 32`), and delete it afterwards: `server/.env` holds secrets and is git-ignored, never committed.

## Source

Server deployment check, 2026-12-11.
