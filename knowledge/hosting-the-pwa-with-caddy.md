# Hosting the PWA with Caddy

## Situation

Putting `clients/freesia-pwa/` on a server that runs Caddy, as the project's own copy at `https://freesia-web.org` does (since 2026-12-20). The host's requirements are in the PWA's README ("Deploying"); Caddy's defaults break two of them.

## Essence

- Caddy's `file_server` redirects a request for an index file to its folder: `/index.html` → `/`. `index.html` is in the service worker's `SHELL`, so the worker caches the redirected response, and Safari then refuses the page ("Response served by service worker has redirections"; see [pwa-browser-testing.md](pwa-browser-testing.md)).
- Caddy does not know `.webmanifest` and sends `manifest.webmanifest` as `text/plain`, though `/etc/mime.types` of the server lists it. Browsers install a PWA only from a manifest sent as `application/manifest+json`.

## Solution

```
freesia-web.org {
	root * /srv/freesia-web/current
	encode zstd gzip
	header {
		Content-Security-Policy "frame-ancestors 'none'"
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options "nosniff"
		Referrer-Policy "no-referrer"
		Cache-Control "no-cache"
		-Server
	}
	@manifest path *.webmanifest
	header @manifest Content-Type "application/manifest+json"
	file_server {
		disable_canonical_uris
	}
	log {
		output discard
	}
}

www.freesia-web.org {
	redir https://freesia-web.org{uri} permanent
}
```

Caddy gets the Let's Encrypt certificates and redirects `http://` to `https://` by itself; the firewall must let 80/tcp, 443/tcp and 443/udp (HTTP/3) in. `www.` gets a certificate only once it has a DNS record. Deploy each version into a folder of its own and point `current` at it with `ln -sfn … current.new && mv -T current.new current`: the README asks for a switch "at once".

## Pitfalls

- A name added to DNS after Caddy started (here `www.`, a few minutes later) gets no certificate at once: Caddy failed its first try and waits out a growing pause, and the name answers with the TLS alert "internal error" meanwhile. `caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile --force`, run as any user on the server (it talks to Caddy's admin API on `localhost:2019`, no sudo), made it try again; the certificate came within 20 seconds.

## How to verify

- `curl -s -o /dev/null -w '%{http_code} %{redirect_url}' https://<host>/index.html` gives `200` and no redirect.
- `curl -sI https://<host>/manifest.webmanifest` shows `content-type: application/manifest+json`.
- In a real Chrome (headless over the DevTools protocol), `navigator.serviceWorker.ready` gives an active worker and `caches.keys()` holds `freesia-<VERSION>`. The Claude app's browser pane is no test of this: it did not register the worker on `https://freesia-web.org` either ("An unknown error occurred when fetching the script").

## Source

Setting up freesia-web.org, 2026-12-20: the author asked for Caddy with HTTPS only, automatic certificates, HTTP → HTTPS and `www` → bare domain. The two defaults above were found by the site check after the first deploy. The server's address and access live in the author's private stand repository.
