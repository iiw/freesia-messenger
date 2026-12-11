# Freesia: architecture

Status: draft. The protocol is specified in the Internet-Draft [draft-buzanov-freesia.md](../spec/draft-buzanov-freesia.md), product decisions are in [freesia-plan.md](../freesia-plan.md); this document describes how the code is structured.

## 1. Architecture

Freesia is a Go monolith: one binary, one process, one PostgreSQL 19 database. All data, records of every size included, lives in that database; the server keeps no files on disk. The code follows the **Modulith** principle (modular monolith): components and features are strictly separated into modules with explicit boundaries.

**The server does not serve the client.** The PWA lives on separate static hosting, so the message server owner cannot swap the client code and steal keys (plan, sections 2 and 5.7). The server exposes only a WebSocket endpoint on a secret path, an ordinary static page for every other request, and, on a separate port, the admin REST API. The root shows the owner's static page if one is configured, otherwise an empty page; it is not the client. The server ships no page of its own, since a page shared by every copy would mark every Freesia server, and its responses carry no traces of Go. The server is silent: it says nothing about itself until a client on the secret path sends a request with a valid token or invite code (plan, section 3.6). WebSocket connections therefore come from pages on other domains, and anyone may self-host the client. `gateway` accepts connections from any `Origin` and does not check it, by design (cyber-libertarianism: no gatekeeping of clients). This is safe because the protocol has no ambient authority such as cookies: every request carries its own token, so a foreign page gains nothing from opening a connection.

## 2. Module rules

1. **One module — one feature or component.** A module owns its logic, data and tests.
2. **The public API is only the module's root package** (`internal/<module>`): interfaces, types, constructor. The implementation lives in `internal/<module>/internal/...`, and the Go compiler prevents other modules from importing it.
3. **Modules talk only through another module's public API** or through events. Importing another module's internal packages is forbidden.
4. **Data belongs to a module.** Each module works only with its own tables and keeps its own migrations. Reading or writing another module's tables directly is forbidden, including SQL joins across tables of different modules. Exceptions are listed in 2.1.
5. **No dependency cycles.** The module dependency graph is acyclic; if two modules need each other's data, the link is inverted through an interface or an event.
6. **Wiring in one place.** Modules are created and wired together only in `cmd/`.
7. **Shared code** lives in `internal/platform` (configuration, logging, database, common primitives). It contains no business logic.

### 2.1. Exceptions to the rules

| Exception | Breaks | Why |
|---|---|---|
| `box` reads and updates the `invites` table directly inside the `put` and `del` transactions. In `put` it checks that the code is active, checks the quota and the server-wide storage limit, and increments the `boxes` and `bytes` counters. In `del` it decrements these counters, freeing quota | rule 4 | Per the plan, `put` is a single PostgreSQL transaction: token and `expect`, code and quota, record insert, update of `head`, `bytes` and the code counters. Deleting a box or records frees quota in the same transaction as the deletion itself, otherwise the counters drift from the data. Atomicity outweighs boundary purity. The `invites` schema and migrations are still owned by `invite`, and only `invite` creates, modifies and deletes codes |

## 3. Directory layout

The server lives in the monorepo's `server/` folder (see [repo_organisation.md](repo_organisation.md)); the paths below are relative to it.

```
cmd/freesia/            entry point: configuration, module wiring, startup; admin commands (freesia invite …, freesia stats) that call the admin API
Dockerfile              server image
compose.yaml            default deployment: the server and PostgreSQL in one stack
compose.proxy.yaml      override for a server behind a reverse proxy (TLS off, port on 127.0.0.1 only)
.env.example            configuration template with placeholders; the real .env is never committed
internal/
  platform/             shared infrastructure without business logic
  <module>/             module public API
    internal/           implementation, not accessible to other modules
```

## 4. Modules

The list is derived from the plan ([freesia-plan.md](../freesia-plan.md), sections 3, 4, 6, 9) and is refined during implementation. The modules describe the server only; the clients (folder `clients/`, starting with the PWA in `clients/freesia-pwa/`) are separate, self-contained components outside this monolith. The console client is also written in Go but does not import server code.

| Module | Responsibility | Data | Plan stage |
|---|---|---|---|
| `box` | Boxes and records: commands `put`, `get`, `del`; box creation on the first `put`, constant-time token check, `expect` and `conflict`, owner token (`owner`) for groups, 1 MiB record limit; the records of a box become readable in `seq` order, since `put` locks the box row; after a backup is restored, the admin command `freesia restored N` (N counts the restores, this one included) raises every head by N × 2^32 so that no sequence number is given out twice. Records of every size are stored in the database | tables `boxes`, `records` | 1 |
| `invite` | Invite codes and quotas: code generation (Crockford base32, 100 bits), only BLAKE2b-256 of the code is stored, code check on box creation, box and byte accounting per code, code disabling, server-wide storage limit | table `invites` | 2 |
| `gateway` | WebSocket transport on the secret path (`coder/websocket`) and subscriptions. Transport: any `Origin` is accepted; every other request gets an ordinary HTTP response (the owner's page or an empty page at the root, 404 elsewhere, no traces of Go); silence after the upgrade until a first request with a valid token or invite code (checked through `box`), then the `hi` greeting with the server's protocol version; the client's version comes in the first request (field `v`), and the connection keeps the lower of the two (plan, 3.11); a first request that is not accepted, or none within a timeout, closes the connection the same way whatever was wrong; JSON text frames and binary record frames, request matching by `n`, a WebSocket Ping every 30 s and closing connections that do not answer it within 60 s, error codes, with a `retry` delay on errors caused by rate limits; per-IP rate limits (connections, `put`, failed token and code checks). Subscriptions: in-memory map "box → connections", fan-out of new records to subscribers, per-connection send queue with a byte limit (the connection is closed with status 1013 on overflow), per-connection subscription limit, a `gone` frame to the subscribers of a deleted box before its subscriptions are closed. Online devices: in-memory map "connection → push endpoint" filled by the `here` command; when a connection that sent `here` is closed for a missing Pong, `gateway` asks `push` to notify that endpoint if records reached its boxes after the last Pong. Parses commands and calls `box` and `push` | memory only | 1 |
| `push` | Web Push: the `push` command (subscribing a device to a box, or unsubscribing it with `"off": true`), deleting a subscription when the push service answers `404`, `410` or `403`, waiting out `Retry-After` after `429`, a limit on endpoints per box, a limit on new endpoints per box from one network address, endpoints only on the push services the owner allows (those of common browsers by default), a check before every request that the endpoint's host resolves to a public address, the same `Topic` header on every push, VAPID keys, an empty push to every subscription of the box on a new record, except the endpoints `gateway` reports as online (devices with an open connection, see the `here` command). Can be turned off in the configuration: then the module never contacts push services, `hi` goes out without `vapid`, and `gateway` rejects `push` and `here` with `bad` | table `push` | 9 |
| `admin` | REST API `/admin/v1/*` on a separate port (default `127.0.0.1:8081`): constant-time Bearer token check, limit on failed attempts, invite code CRUD, `stats` summary, including the database size. The admin commands of the server binary (plan, 6.5) are clients of this API, not a second path to the data. Does not start without `admin_token`. Never exposes boxes, tokens or records | none | 2 |

`platform` (not a module, shared infrastructure): configuration, logging without box identifiers, tokens, IP addresses or the secret path, PostgreSQL connection pool (`pgx/v5`, `pgxpool`), the migration runner (each module embeds its own SQL files; one service table `schema_migrations` records the applied pairs "module, number"; modules are migrated in dependency order), TLS in three modes (`autocert` with Let's Encrypt by default, its certificates cached in the service table `tls_cache`; certificate files reread on change; or plain HTTP that accepts connections only from a trusted reverse proxy and takes the client address from its `X-Forwarded-For`), rate-limiting primitives, event bus.

### 4.1. Dependencies

```
cmd/freesia ──► all modules (wiring)

gateway ──► box, push
admin   ──► invite, box (summary), gateway (connection count)
box     ──► invite (code and quota check; inside the put and del transactions — directly on the invites table, see 2.1)
```

`push` depends on nothing: `gateway` passes it the list of online endpoints when calling it.

Reverse links go only through events (4.2), so the graph stays acyclic.

### 4.2. Events

| Event | Published by | Consumed by | Purpose |
|---|---|---|---|
| `RecordAppended` | `box` | `gateway` | Fan out the record to subscribers, then call `push` with the box and the online endpoints so it skips them |
| `BoxesDeleted` | `box` | `gateway`, `push` | Send `gone` to the subscribers of deleted boxes and close those subscriptions; delete their push subscriptions |
| `InviteDeleted` | `invite` | `box` | Delete all boxes and records of the code (irreversible) |
