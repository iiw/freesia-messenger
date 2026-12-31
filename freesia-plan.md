# Freesia: implementation plan (protocol + server + client + admin API)

**Freesia** is the name of the project and the protocol. Protocol version: 2.

## 1. Decisions

| Topic | Decision |
|---|---|
| Choice of cryptography | Ideological purity: only algorithms with a public design rationale from independent authors. Algorithms designed by the NSA or other intelligence agencies (the SHA-2 family and the like) are not used in the protocol's own cryptography. The principle covers what the project itself chooses; TLS is configured separately |
| Encryption | Symmetric only: XChaCha20-Poly1305, 256-bit key, random 192-bit nonce |
| No public-key cryptography | On principle, the protocol's own cryptography has no public and private key pairs at all, not even hash-based signatures. Every key is a secret known only to those who use it; chat keys pass from person to person, as a QR code in person or as text through a channel both sides trust. Reasons: the absence of a backdoor in public-key cryptography cannot be proven, and its history gives cause for doubt (Dual_EC_DRBG, an elliptic-curve random number generator standardized by NIST, withdrawn in 2014 and widely held to carry an NSA backdoor; the NIST curves P-256 and P-384, generated from seeds the NSA never explained; no comparable case is known for symmetric ciphers by independent authors); a server cannot substitute a key it never carried; symmetric schemes rest on fewer mathematical assumptions; a quantum computer does not break 256-bit symmetric keys. Public-key cryptography remains only in the infrastructure around the protocol: TLS certificates and VAPID signatures for push (section 2) |
| Key derivation | Keyed BLAKE2b (libsodium `crypto_generichash`) |
| Account | Master secret: 64 random bytes. The user keeps it as text in a password manager, as a file or as a QR code. No registration and no usernames on the server |
| Server access | By invite code: a box cannot be created without one. Default code quota: 50 GB and 1000 boxes |
| Files | Any files, photos and videos are sent as originals: the client does not change a single byte |
| Groups | A regular chat with a shared secret. Invitation by a message in a direct chat or by QR code. Only the creator can delete a group. Authorship is confirmed between members who are each other's contacts, with tags derived from their direct chats (3.9) |
| Contact | 32 random bytes — the permanent chat key. Shown as a QR code when meeting in person, or passed as text through a channel both sides trust (for example, a one-time link from a password manager). The key is a secret: whoever sees it can read the chat |
| Rotation, forward secrecy | None, by design. Forward secrecy is incompatible with a history that a new device downloads and reads with one long-lived secret, and Freesia chooses the history. Keys are changed manually, with a new QR code or key text |
| Server | Open: a Go server and PostgreSQL, deployed with Docker Compose straight from the repository. Stores only ciphertext, indefinitely. Silent: the WebSocket endpoint sits on a secret path, every other request gets an ordinary web response, and the server says nothing about itself until a client sends a request with a valid token or invite code (3.6) |
| Federation | None, by design. A chat or group lives on its creator's server and cannot be moved to another server. A deleted files box is recreated by a participant whose account is on the chat's server; in a group, only by its owner. The network has no center; each chat has one: the owner of its server |
| Data exit | Chats never move between servers. A user who leaves a server starts new chats elsewhere and keeps the old history: on the devices, and in a file the client exports. An imported file opens as an archive: a read-only chat on that device, without the other participants and written to no server, so one participant's import never changes another's history. A chat deleted on the server stays on each participant's devices as such an archive until the user deletes it, and an archive can be shown above a new chat as its beginning. Export and import are client functions outside the protocol, manual only by design: the client never copies history anywhere on its own. A user is never held hostage by a server owner or a chat creator |
| Durability | The one-failure rule: history survives one failure, not two. If a server dies, the devices keep their full local copies (5.3); if a device dies, a new one restores everything from the server. If both are lost at once, only exported files remain. A new device after a server's death starts without that server's chats, by design. Files that were never downloaded exist only on the server |
| Sync | Encrypted account blob on the server; a new device gets everything from the master secret |
| Transport | WebSocket over TLS 1.3, port 443, on a secret path |
| Specification | An IETF Internet-Draft, `draft-buzanov-freesia` (section 3): the only normative description of the protocol, with test vectors. Written in Markdown for kramdown-rfc and rendered with xml2rfc. It is the first commit of the repository, before any code, so anyone can build a compatible server or client from the documents alone |
| Compatibility | The protocol only grows: a new feature may add commands, fields and values, never change or remove existing ones. The client states its protocol version in the first request, the server in `hi`, and a connection uses the lower of the two. Data in boxes is read forward-compatibly: an older client skips what it does not know and never destroys it (3.11) |
| Client | PWA, installed to the home screen on iOS and Android. Lives on its own origin, separate from the landing page and from the message server. No app store versions, by design: no store can remove the client or ship its update |
| Interface languages | Translations live in JSON files, one per language, keyed by the English string. 19 languages out of the box, the most spoken ones, Arabic and Urdu written right to left (5.10) |
| Console client | Go. A full client next to the PWA: account, chats, groups, files, export and import (stage 12). Self-contained in `clients/freesia-cli/`: shares no code with the server or the PWA. Every client is self-contained, and compatibility comes from the protocol and the test vectors |
| Self-hosting | Cyber-libertarian by design: anyone can deploy the PWA from the sources in the public repository and use it with any server. Servers accept WebSocket connections from any `Origin` |
| Server role | Minimal by design: the server stores, numbers and deletes records, and nothing more. It does not guarantee delivery and does not coordinate a user's devices; no coordinator is added. Consistency between devices, detection of lost records and recovery from failures are the clients' job. The price is the client-side state rules of the draft (blob updates, master-secret change, authorship bindings), accepted as part of the protocol's philosophy |
| Trust in code | A founding principle: no one has to trust our code. A user can open a hosted client, host it from source after an audit, or write their own client from the draft alone. This is why the specification is the first commit, before any code, and why servers accept every client |
| Admin API | REST API and commands in the server binary (`freesia invite …`), no web UI: invite codes and quotas |
| License | MIT for the whole repository: server, client, landing page. Development happens in a public GitHub repository |

## 2. Threat model and limitations

Freesia is a tool for independence, not anonymity: it does not hide users from the server, and it does not connect strangers. It protects ties between people who already trust each other.

**What it protects against:**

- The server, and anyone who obtains its database, cannot read or forge messages.
- A record cannot be moved from one chat to another or modified: decryption fails.
- Brute-forcing keys is infeasible, including on a quantum computer.
- The server cannot be flooded with data: a box cannot be created without an invite code, and the volume per code is limited by its quota.
- A probe from outside cannot tell the server from an ordinary website without a valid token or invite code (3.6). The domain and the shape of the traffic stay visible (4.6).

**What it does not protect against (by design):**

- **A leaked chat key** exposes the entire history of that chat, past and future.
- **A leaked master secret** exposes all chats of the account.
- **Metadata:** the server sees IP addresses, timing, record sizes, which boxes one connection reads, which boxes were created with the same invite code, and, through push endpoints, which boxes belong to one device. This is an accepted trade-off, by design.
- **The server owner** can disable an invite code or delete it together with all its data.
- **Metadata inside files.** Originals are sent as is: photos and videos keep location, time and device model, and the recipient will see them.
- **The server can silently** delay, withhold or drop a message, reorder records in a box, delete data, and serve a device an old version of the account blob. Message order is set by the server (`seq`), and the client does not verify it. The server cannot read, forge or modify the contents of a record. This limitation is accepted deliberately, to keep the protocol simple.
- **Access tokens travel inside TLS.** Whoever breaks TLS can delete a box or write garbage into it, but cannot read messages.
- **In a group** authorship is confirmed only between members who are each other's contacts (3.9). A member who is not my contact can pick any name: the client marks their messages "author not confirmed". A tag proves authorship to its recipient only, not to a third party.
- **A member cannot be removed from a group.** A former member knows the key and keeps reading until the group is recreated with a new key.
- **Hidden member.** Anyone given the group secret can read the group without announcing themselves.
- **The PWA code comes from a web server.** Whoever controls the client hosting can swap the code and steal keys. A hosted client cannot be verified, by design; the remedy is freedom of choice: anyone can deploy the client from the public sources themselves and use their own copy.
- **Access to the device.** The master secret is stored in browser storage without extra encryption. Protection relies on the OS only (device lock, disk encryption); app-level passwords are out of scope by design.
- **Quota abuse by members.** Every write to a chat or group counts against the creator's invite code, and the server cannot tell writers apart. A malicious member can exhaust the creator's quota; the only remedy is deleting the chat. Accepted by design.
- **A leaked invite code.** Whoever learns a code can create boxes on its quota and keep writing to them: writing needs only a box's token. The remedy is deleting the code. Every box created with it disappears, the thief's and the user's own, and the user starts again with a new code: the client re-creates the account from its local copy, the user's own chats and groups are created anew with new keys, and their history stays on the devices as archives that can be shown above the new chats (3.8). Chats created by others are not affected. Accepted by design (section 9).
- **Web push** goes through Apple and Google: they see the fact and time of a notification, but not its contents. A server owner can turn push off in the configuration (4.5), and a user can simply not grant the permission.
- **A stolen copy of the server's data is dangerous forever.** Records are kept indefinitely, and so is every copy and backup: a chat key that leaks years later opens that chat's whole history in the copy. Deleting a chat on the server does not touch copies made before.
- **Seeing a chat key is enough.** Whoever sees the QR code or the key text can read the chat unnoticed for as long as it lives. The client shows the key only on request and warns about this (5.4).
- **HTTPS certificates** for the client and the server are the one outside authority Freesia cannot remove. Certificates are short-lived: a refused renewal, or a domain revoked by its registrar, cuts the channel. Whoever obtains a certificate for the client's domain can serve swapped code, the same risk as the PWA code item above. A forged certificate for the server's domain, like broken TLS, reveals only ciphertext and access tokens. Certificate authorities and domain registrars are many and interchangeable.
- **Losing a server and every device at once** loses the history kept there, except what was exported (the one-failure rule, section 1).

Public-key cryptography is excluded from the protocol on principle (section 1). It remains only in the infrastructure around it: in TLS certificates and in signing requests to push services (VAPID). Neither encrypts messages, and push can be turned off.

## 3. Protocol

The protocol is specified in the Internet-Draft [spec/draft-buzanov-freesia.md](spec/draft-buzanov-freesia.md), "the draft" below, rendered as [text](spec/draft-buzanov-freesia.txt) and [HTML](spec/draft-buzanov-freesia.html). The machine-readable test vectors are in [spec/test-vectors.json](spec/test-vectors.json). The draft is the only normative description of the protocol: the server and every client are built from it, and where this plan and the draft differ, the draft wins. This section is a short overview for the rest of the plan to refer to.

### 3.1. Box

The only protocol entity is the **box**: an append-only log of encrypted records on the server, fully defined by one secret. Whoever knows the secret can read, write and delete. There are three kinds of boxes, identical to the server: the **account box** (master secret, 64 bytes; its last record is the blob with the list of chats), the **chat messages box** (chat secret, 32 bytes) and the **chat files box** (secret `derive(chat secret, "files")`). Each chat takes two boxes: with a quota of 1000 boxes that is one account and up to 499 chats. Draft: sections 3 and 6.

### 3.2. Key derivation

`derive(secret, purpose)` is keyed BLAKE2b with a 32-byte output over `"freesia/v1/" + purpose`. Every box secret gives `box_id`, `token` and `key`; the server stores only the unkeyed BLAKE2b-256 of the token. Keyed BLAKE2b is a pseudorandom function and every secret is random, so neither HMAC nor an HKDF extract step is needed. libsodium's `crypto_kdf_derive_from_key` does not fit: it accepts only a 32-byte key, while the master secret is 64 bytes. Draft: section 3.

### 3.3. Record format

`0x01 || nonce || XChaCha20-Poly1305 ciphertext and tag`, with a random 24-byte nonce and `0x01 || box_id` as associated data, so a record cannot be moved to another box. Texts are padded to a multiple of 256 bytes (ISO/IEC 7816-4, `sodium_pad`). `0x01` is a format marker and never changes (3.11). Maximum record size: 1 MiB. Draft: sections 2 and 4.

### 3.4. Record contents

Messages are JSON with `id`, `ts`, `from` and `type`: `hello`, `text`, `file`, and for groups `invite`, `meta` and `leave`. Version 2 of the protocol adds `reply`, `quote` and `reaction`: each carries `original`, a copy of what is visible of the earlier message (its sender, time and text, or a file's name and size), and no message `id`. A `file` message points to the file's parts in the files box; a part is `file_id || part number || up to 1 000 000 bytes`, without any processing of the file. The account blob lists the chats with their secrets, servers and the user's own identifiers. All binary values are base64url without padding. Draft: sections 5, 11, 13 and 14.

### 3.5. Key formats

The same JSON in a file, in a QR code and as text: `{"freesia": 1, "kind": "account" | "chat" | "group", "server": …, "secret": …}`, plus `title` for a group. A secret never goes into the address bar, logs or analytics. Draft: section 12.

### 3.6. Transport

WebSocket over TLS 1.3 on a **secret path**, for example `wss://example.org/<secret path>`. Commands and responses are JSON text frames; records travel in binary frames, not base64. The server is **silent**: every other request gets an ordinary web response (the owner's page at the root, or an empty page; `404` elsewhere, with no traces of Go), and after the upgrade the server says nothing until the first request proves the client belongs here with a valid token or invite code. That request carries the client's protocol version `v`; the server answers with `hi`, which carries its own. Anything else ends in the same silent close. Draft: sections 7 and 8.

### 3.7. Commands

`put` (write a record; `expect` for optimistic concurrency, `invite` to create a box, `owner` for groups), `get` (read after a cursor, `live` to subscribe), `del` (delete records up to a number, or the whole box), `push` (subscribe a push endpoint to a box, or remove it with `"off": true`) and `here` (silence pushes to this device while it is connected). Errors: `bad`, `denied`, `notfound`, `conflict`, `toolarge`, `limit`, `invite`. Draft: sections 9 and 10.

### 3.8. Scenarios

Creating an account, signing in on a new device, adding a contact, updating the blob, sending and receiving, files, changing keys after a leak and deleting data are specified in the draft, sections 11, 13 and 14.

**Exporting and importing history**

A client feature outside the protocol: the right of exit without federation. The decrypted history already lives in the local database (5.3), so export and import work on the client only. The draft requires only that imported history is never written to a box, and recommends keeping the history of deleted chats (section 17).

Both operations are **manual only, by design**: each is started by the user for one chat at a time. The client never exports, imports, syncs or copies history on its own.

1. **Export.** The client writes the history of a chat (messages and, optionally, files already downloaded) to a local file. The file holds plaintext, so the client warns that whoever gets the file can read it.
2. **Import.** The client opens such a file as an archive: a read-only chat on this device, without the other participants. Nothing is written to any server, so one participant's import never changes what the others see, and nobody can write into an archive. An archive is not listed in the blob, so the user's other devices do not see it.
3. **Deleted chats.** When a chat is deleted on the server, each device keeps the history it already has as an archive, read only, until the user deletes it; the chat's messages on that device go with it. Deletion erases a chat on the server, not on its participants' devices (draft, sections 13.6 and 17).
4. **An archive as the beginning of a chat.** The user can attach an archive to a chat, for example the old chat with the same person after moving to another server. The client then shows the archive above the chat's first message, marked as an archive. The attachment exists only on that device and is never written to a server. When the user accepts the replacement of a direct chat (draft, section 13.3), the client offers to attach the old chat's history to the new one.
5. **Leaving a server.** Chats never move. A user who leaves a server starts new chats on another one; the old history stays on the devices, and an exported file can be imported as an archive on any device and attached to the new chat.
6. The file format is our clients' own, not part of the protocol. It is fixed in stage 10, so that the PWA and the console client read each other's files.

### 3.9. Groups

A group is a regular chat with a shared secret: the same two boxes, the same cipher, the same commands. The creator also holds an owner secret, whose token the server requires for deleting the group. Members are invited by a message in a direct chat or by the group QR code. Authorship is confirmed between members who are each other's contacts, with tags derived from their direct chats, plus a self tag, keyed by a random secret kept in the blob, that lets the author's other devices recognise forgeries in the author's name. A member cannot be removed: the group is recreated without them. The target is groups of up to a few hundred people; the limit will be refined by load testing. Draft: section 15.

### 3.10. Test vectors

Appendix A of the draft and [spec/test-vectors.json](spec/test-vectors.json): derived values, padding, complete records for a direct chat message, a reaction, a file part, the files box placeholder, the account blob and a group message with authorship tags, a binary frame, invite codes, and invalid padding and base64url values that every reader must reject. Every value matches in four independent implementations: Python (`hashlib`, an HChaCha20 written from the XChaCha draft and the ChaCha20-Poly1305 of the `cryptography` package), native libsodium 1.0.22, libsodium-wrappers 0.8.4 (the library the PWA uses) and Go's `golang.org/x/crypto` 0.61.0. A fifth implementation, written by a separate AI agent that saw only the draft's text, reproduced every value as well, and another did so again for version 2. The generator and the three checkers live in `tools/vectors/`, added in the commit after the tag `draft-buzanov-freesia-00`; its `check.sh` reruns them all.

### 3.11. Compatibility

The protocol develops forward-compatibly and changes only when a new feature needs it. The protocol version is a whole number, separate from the version of any application. A new version only adds commands, fields, values of `type` and `kind`, and error codes; it never changes or removes anything and never touches the cryptography. Format markers (`0x01` in records, `"freesia": 1` in keys, `"v": 1` in the blob, the `freesia/v1/` prefix) never change. A connection uses the lower of the client's and the server's versions. Data in boxes is read by fixed rules: unknown fields are ignored, an unknown `type` is shown as a placeholder or, with `"quiet": true`, skipped, and a rewritten blob keeps everything the writer does not know. Draft: section 16; the list of versions is its appendix C.

## 4. Server

### 4.1. Stack

The protocol is language-agnostic. The Freesia server is written in Go and keeps its data in PostgreSQL 19, the latest stable major version (released November 2026). The default deployment is Docker Compose straight from the repository: the server and PostgreSQL in one stack, so anyone can host their own server (4.5). Libraries:

- **PostgreSQL driver:** `github.com/jackc/pgx/v5`, used directly through its pool `pgxpool`. It transfers `BYTEA` in binary form, which matters because every record lives in the database; `lib/pq` is in maintenance mode and sends `BYTEA` as hex text.
- **WebSocket:** `github.com/coder/websocket`: maintained, no dependencies of its own, full `context` support. The first-request timeout of the silent mode (3.6) is a timer, not a read deadline: a context deadline on a read drops the connection without the close frame the silent mode sends.
- **Web Push:** our own code on the standard library, no third-party library. Pushes are empty: an HTTP `POST` to the endpoint with no body and no `Content-Encoding`, only the `TTL` and `Topic` headers and the VAPID `Authorization` header (RFC 8030, RFC 8292). A subscription is deleted when the push service answers `404`, `410` or `403` (a subscription made for an earlier VAPID key). Endpoints are accepted only on push services the owner allows, by default those of common browsers, and one network address can subscribe at most 10 new endpoints to a box per hour, so clients cannot turn the server into a request cannon or crowd a group's endpoint slots. The VAPID JWT is signed with ES256 through `crypto/ecdsa`. An empty push needs no payload encryption (RFC 8291). Chrome and Firefox accept it and deliver `event.data` as `null`; Apple's documentation allows an empty payload and says `Content-Encoding` may then be omitted. Safari has no invisible pushes, which the service worker already respects: it shows "New message" for every push (5.6).
- **Migrations:** our own runner, about 50 lines. Each module embeds its SQL files (`internal/<module>/migrations/001_….sql`) with `embed`; one service table `schema_migrations` records the pairs "module, number" already applied. On startup modules are migrated in dependency order (`invite` before `box`), each file in its own transaction.
- **TLS:** `golang.org/x/crypto/acme/autocert` for built-in Let's Encrypt certificates (the default), with its certificate cache kept in PostgreSQL through the `autocert.Cache` interface. The other two TLS modes, certificate files and plain HTTP behind a reverse proxy, need only the standard library (4.5).
- **Rate limits:** `golang.org/x/time/rate`.
- **Everything else from the standard library:** `net/http` for HTTP (static page, `404`, WebSocket upgrade, admin REST API), `log/slog` for logs, configuration from environment variables.

### 4.2. Database

```sql
CREATE TABLE invites (
  id        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code_hash BYTEA NOT NULL UNIQUE,      -- BLAKE2b-256(code)
  note      TEXT NOT NULL DEFAULT '',
  max_boxes BIGINT NOT NULL,            -- quota: number of boxes
  max_bytes BIGINT NOT NULL,            -- quota: total record volume
  boxes     BIGINT NOT NULL DEFAULT 0,
  bytes     BIGINT NOT NULL DEFAULT 0,
  enabled   BOOLEAN NOT NULL DEFAULT TRUE,
  created   BIGINT NOT NULL             -- ms
);

CREATE TABLE boxes (
  id         BYTEA PRIMARY KEY,         -- 32 bytes
  gen        BIGINT NOT NULL,           -- random generation, 1 to 2^53-1, new at every creation
  token_hash BYTEA NOT NULL,            -- BLAKE2b-256(token)
  owner_hash BYTEA,                     -- BLAKE2b-256(owner token) or NULL
  invite     BIGINT NOT NULL REFERENCES invites(id),
  head       BIGINT NOT NULL DEFAULT 0,
  bytes      BIGINT NOT NULL DEFAULT 0,
  created    BIGINT NOT NULL            -- ms
);
CREATE INDEX boxes_invite ON boxes(invite);

CREATE TABLE records (
  box  BYTEA NOT NULL,
  seq  BIGINT NOT NULL,
  ts   BIGINT NOT NULL,                 -- ms
  size INTEGER NOT NULL,
  data BYTEA NOT NULL,                  -- the record itself, up to 1 MiB
  PRIMARY KEY (box, seq)
);

CREATE TABLE push (
  box      BYTEA NOT NULL,
  endpoint TEXT NOT NULL,
  PRIMARY KEY (box, endpoint)
);
```

`put` is a single PostgreSQL transaction: lock the box row and the invite code row (`SELECT … FOR UPDATE`), check the token, that the invite code is active, `expect`, and the quota (in the draft's order), insert the record with `seq = head + 1`, update `head`, `bytes` and the code counters. The box row lock also makes the records of one box commit in `seq` order, so a record never becomes readable before an earlier one: the draft requires this, since a client takes a missing record for a deleted one (draft, section 6).

**All data lives in one PostgreSQL database.** Records of every size, up to 1 MiB, are stored in `records.data`; PostgreSQL moves large values out of the table rows itself (TOAST); `records.data` uses `STORAGE EXTERNAL`, so the encrypted records, which do not compress, are not tried. There is no data directory and no files on disk: every write and every deletion is one transaction, so the data and the counters never drift apart. Space freed by deleted records is reused by new ones. The same database keeps the server's own service data: the applied migrations (`schema_migrations`) and the certificates of the `autocert` mode (`tls_cache`, 4.5), both owned by `platform`.

### 4.3. Connection handling

- An in-memory map "box → subscribed connections" is kept.
- After a successful `put` the record is fanned out to subscribers.
- Each connection has its own send queue with a byte limit. If it overflows, the connection is closed with status 1013: the client reconnects and catches up with `get`. A `get` waits while much is queued: its answers never overflow the queue.
- The token is compared in constant time.
- **Database outage** (author's decision, 2026-12-12): the server does not treat an unreachable PostgreSQL as an error. Requests, the first one included, wait without any answer, error or close until the database is back, then get their answers in order. This applies only to failures to reach the database. A `put` or `del` whose commit outcome is unknown (the database connection broke during the commit) drops the WebSocket without a close frame, as a network failure would; the client resends after reconnecting and recognises a record that was stored after all by its bytes. Once the database answers again the server checks whether such a write landed and, if it did, delivers its record or `gone` to the subscribers and sends its pushes; the same holds for the boxes of a deleted invite code. The draft is not changed for this: a client that takes a long silence or a broken connection before `hi` as a refusal lets the user try again by hand (the PWA's "Try again", the console client's `sync --retry`), which also takes back an account stopped by that refusal.

### 4.4. Limits and abuse protection

- **Invite codes.** A box is created only with an active code. A code has two quotas: number of boxes and total record volume. Defaults: 1000 boxes and 50 GB (53 687 091 200 bytes).
- **Server-wide limit.** A quota is a ceiling, not a reservation: 20 codes of 50 GB each can take up to 1 TB. The configuration sets a server-wide storage limit; once it is reached, new records are rejected with `limit`. It is checked inside each `put` without a server-wide lock, so parallel writes under different codes can pass it by about one record each.
- **Accounting.** A write to an existing box counts against the code the box was created with. Deleting a box or records frees quota.
- **Disabled code.** Boxes cannot be created and its boxes cannot be written to; reading and deleting are allowed.
- **Sizes.** A record is up to 1 MiB. File size is limited only by the code quota.
- **Per-IP rate limits:** new connections, `put`, failed token and invite code checks. The defaults are built in (60 connections a minute with a burst of 30, 10 failed checks a minute with a burst of 20, 100 `put`s a second with a burst of 500); optional `FREESIA_LIMIT_*` settings change them for a server whose users share few addresses, for example behind a carrier NAT.
- **Subscription limit** per connection.

### 4.5. Operations

- **TLS** has three modes, chosen by `FREESIA_TLS`:
  - `autocert` (the default): the server obtains and renews a Let's Encrypt certificate for `FREESIA_DOMAIN` by itself. It listens on ports 443 and 80; port 80 answers the Let's Encrypt domain check and redirects everything else to HTTPS. Certificates are kept in the database (table `tls_cache`), so restarts and redeploys do not run into Let's Encrypt's issuance limits. The TLS private key therefore ends up in database backups. Whoever steals a backup and can also intercept traffic can pose as the server until the certificate expires: they see tokens and the secret path, but still cannot read messages, and the client is not served from this server (5.7). Backups are already kept as secrets (section 2).
  - `files`: the owner manages the certificate, for example with certbot, and gives its paths in `FREESIA_TLS_CERT` and `FREESIA_TLS_KEY`. The server rereads the files when they change, without a restart. It listens on port 443 only.
  - `off`: plain HTTP behind a reverse proxy that handles HTTPS (Caddy, nginx). The server accepts connections only from the addresses in `FREESIA_TRUSTED_PROXY` (by default only `127.0.0.1` and `::1`) and drops all others, so a wrongly published port cannot expose an unencrypted server, with tokens and the secret path in plain text, to the internet.
- **Behind a reverse proxy** (`off` mode):
  - **Client IP.** All connections come from the proxy, so the server takes the client's address from `X-Forwarded-For`: the rightmost address, the one the trusted proxy added. Per-IP rate limits then apply to real clients. In the other two modes the header is ignored, otherwise anyone could forge it and bypass the limits.
  - **Paths.** The proxy either passes every path to the server unchanged, so the root page, `404` and the secret path behave exactly as without a proxy (3.6), or, next to a real website, passes only the secret path to the server and serves everything else from that site.
  - **Camouflage.** A server behind nginx or Caddy next to a real website hides best: the TLS handshake and the headers are the proxy's, and the root shows a living site. Without a proxy a careful probe can recognise Go's TLS stack. The owner documentation says this plainly.
  - **WebSocket.** The proxy must pass the WebSocket upgrade and keep long idle connections open. Caddy does this by default; nginx needs a few lines. The owner documentation gives ready configurations for both, with the access log turned off.
- **Startup:** the server does not exit when the database cannot be reached: it logs this once, keeps trying, and migrates and starts listening once the database answers. A server started together with its database by Docker Compose or after a reboot therefore needs no ordering. While running, a request that needs the database gets no answer until the database answers again or the connection ends; the server keeps the connection, and a `put` or `del` whose commit outcome is unknown drops it so the client asks again.
- **Logs:** without box identifiers, tokens, IP addresses or the secret path. A reverse proxy in front of the server keeps no access log: it would record IP addresses and the secret path.
- **Backups:** the PostgreSQL database alone: `pg_dump` for a small server, a physical backup (`pg_basebackup` or WAL archiving) for a large one. Backup retention is short: deleted data keeps living in the copies, and a stolen copy stays dangerous forever (section 2). **Restoring:** after loading a backup and before clients connect, with the server stopped, the owner runs `freesia restored N` (it works on the database directly, 6.5), where N counts the restores of this server, this one included, and is kept apart from the backups: it raises the head of every box by N × 2^32, so that sequence numbers given out after the backup are never given out again and clients take the lost records for deleted ones (draft, section 6). Boxes deleted after the backup come back with it, and a device that missed the deletion uses such a box again, for example an account box closed after a master secret change; the server keeps no list of deleted boxes, so the more recent the backup, the smaller this risk.
- **Configuration** comes from environment variables (in Docker Compose, from the local `.env`): address, secret path, optional static page for the root, PostgreSQL connection, limits, server-wide storage limit, default quotas for new codes, admin port and token, push on/off, allowed push services, VAPID keys, TLS mode and its settings (domain, certificate files, trusted proxy addresses).
- **Push can be turned off.** With push off, the server sends `hi` without the `vapid` field, rejects `push` and `here` with `bad`, and never contacts push services. A client that gets `hi` without `vapid` does not offer notifications.
- **Delivery:** Docker Compose from the repository is the default deployment: the server and PostgreSQL (image `postgres:19`) in one stack, with the database in a volume. PostgreSQL is reachable only inside the stack, and the admin port is published only on `127.0.0.1`. Secrets (the database password, `admin_token`) come from a local `.env` file that is never committed; the repository holds `.env.example` with placeholders. For a server behind a reverse proxy, the override file `compose.proxy.yaml` switches TLS to `off`, publishes the server only on `127.0.0.1:8080` for the proxy, and sets `FREESIA_TRUSTED_PROXY` to the stack's own network, whose subnet the file fixes: `docker compose -f compose.yaml -f compose.proxy.yaml up -d`. The server image and binary can also run against an existing PostgreSQL.

### 4.6. A server inside a country with internet censorship

The server needs no center, no other servers and no route abroad: one Compose stack in any network its clients can reach is enough. Blocks at the border and throttling of foreign hosting do not touch a server inside the country. What to keep in mind:

- **Hosting.** A hosting provider inside the country is the simplest option: domestic traffic does not pass the border filters. A server abroad should avoid providers whose address ranges are already throttled, otherwise it is unusable without any targeted block.
- **A server at home** needs a public IP address. Many home providers and almost all mobile providers share one address among many subscribers (CGNAT), and incoming connections do not get through.
- **No logs, without exceptions.** The owner of a server inside the country is physically within reach. The server holds no message contents, but logs would tell who connected and when. Logging stays off, including the reverse proxy's access log (4.5), and backups are kept short.
- **The client.** Host a copy of the PWA inside the country as well. An installed PWA keeps working from its cache while its hosting is unreachable (5.5).
- **A network without internet** (an office, a home, a shared Wi-Fi). Browsers run a PWA only over HTTPS with a certificate the phone trusts. Use a domain whose certificate is renewed during occasional internet access, or install a private root certificate on every phone by hand.
- **Whitelists.** Where mobile internet is limited to a whitelist, a private server is not on it and cannot be reached over mobile data. Other networks, such as home Wi-Fi, may still work.
- **What silence does not hide.** The silent mode (3.6) hides what the server is from a probe, but not its domain name, which is visible when a connection is set up, nor the shape of its traffic: long-lived connections and bursts of about 1 MB during file transfers.
- **Push** goes through Apple and Google. If they are unreachable, there are no notifications, but the app works when opened. Push can be turned off altogether (4.5).

Freesia is not a circumvention tool, and a PWA cannot become one: the browser does not let an app disguise its traffic. It does not get in the way of such tools either: it is plain HTTPS and works through any VPN or proxy.

## 5. Client (PWA)

### 5.1. Stack

- Plain JavaScript, HTML and CSS: no TypeScript and no UI frameworks.
- **Encryption:** `libsodium-wrappers` — XChaCha20-Poly1305, BLAKE2b, `randombytes_buf`, `pad`/`unpad`.
- **Key derivation:** keyed BLAKE2b from the same `libsodium-wrappers` (`crypto_generichash`, see 3.2).
- **Files:** chunked reading via `File.slice()`, on-disk storage via OPFS (origin private file system) in a worker.
- **QR codes:** our own code, no library. Generation is our own encoder. Recognition takes camera frames (`getUserMedia`) and uses the built-in `BarcodeDetector` where the browser has it, otherwise our own decoder. The decoder is the largest piece of our own code in the client; pasting the key as text always remains.
- **Interface components: Oat** ([oat.ink](https://oat.ink), github.com/knadh/oat, MIT): semantic HTML styled by CSS, a few components as Web Components with minimal JavaScript, no dependencies. It is vendored: its CSS and JS files are copied into `clients/freesia-pwa/` together with its license and are maintained there as our own code; nothing is pulled in or updated automatically. Before use, its few `left`/`right` rules are changed to logical properties, so the layout mirrors for Arabic and Urdu (5.10).
- **Icons: Phosphor** ([phosphoricons.com](https://phosphoricons.com), MIT), regular weight. Only the icons the client uses are copied, into one SVG sprite in `clients/freesia-pwa/vendor/phosphor/` with its license; they take the text colour, and arrows are mirrored for right-to-left languages. Emoji are not used as interface icons: each platform draws them differently.
- **Colour scheme:** Oat's default theme, as on the oat.ink home page: neutral and almost monochrome, near-black primary buttons on white cards, light grey borders, soft coloured badges for statuses (green, amber, red). Light or dark follows the system setting through CSS `light-dark()`.
- **No other third-party code except `libsodium-wrappers`.** Browsers' WebCrypto has neither XChaCha20-Poly1305 nor BLAKE2b, and our own JavaScript implementation of them would be riskier than one well-studied library. It is kept in the client folder at a pinned version.

### 5.2. Modules

| Module | Task |
|---|---|
| `crypto` | `derive`, `seal`, `open`, padding and authorship tags per the protocol draft (section 3), checked against its test vectors |
| `wire` | WebSocket: numbered requests, reconnection, one connection per server |
| `box` | Box: `put`, `get`, `del`, subscription, cursor |
| `account` | Master secret, invite code, reading, merging and writing the blob |
| `chats` | Messages, duplicate dropping, send queue |
| `files` | Chunked file sending and receiving, on-disk storage, previews |
| `groups` | Group creation, invitations, member list, authorship tags, recreation |
| `db` | IndexedDB |
| `ui` | Screens |
| `i18n` | Interface languages: choosing the language, loading its file, plural forms, text direction (5.10) |
| `sw` | Service worker: cache, updates, push |

### 5.3. Local database (IndexedDB)

| Store | Key | Contents |
|---|---|---|
| `kv` | name | Master secret, server address, settings, the chats whose notifications are off on this device |
| `chats` | chat id (`box_id`) | Secret, server, my id, title, `via`, generation, `left`, `replaces`, cursor |
| `messages` | `[box_id, seq]` | Decrypted messages; index by `id` |
| `outbox` | `id` | Ready encrypted records waiting to be sent |
| `transfers` | `file_id` | File uploads (by file id) and interrupted downloads (by `down/`, the file id and the file's hash): name, size, parts done, `first`, `last`; for a download, the parts written and the files box position reached |
| `archives` | `id` | Chats imported from export files and chats deleted on the server (3.8): title and names, read-only, and the chat the archive is attached to, if any; their files go to OPFS |
| `archiveMsgs` | archive id and position | The messages of each archive |

The files themselves are stored in OPFS, not in IndexedDB.

The local database is a full copy of the history, not a cache: it keeps the history alive when a server dies (the one-failure rule, section 1). If it is cleared, everything is restored from the server using the master secret. Files are part of the copy only once downloaded; the clients other than the console client download them automatically by default (5.8). On startup the client calls `navigator.storage.persist()` so the browser does not evict the data.

### 5.4. Screens

1. **Start:** "Create account" (server address and invite code) or "Sign in with key" (key text, QR code or file).
2. **Save key:** a mandatory step after creation: copy the key into a password manager, or save it as a file or a QR code. The key is shown masked, like a password, with a "Copy" button. Where the user keeps it is the user's choice: the client adds no protection of its own, such as a passphrase over the key, and never sends it anywhere. The same applies to key export in the settings.
3. **Chat list** with search across all chats. Archives, imported or left by deleted chats, are listed apart, read only, and the user can delete them.
4. **Chat:** feed, input field, "File" button, send status, file upload and download progress, search in this chat, a notifications switch for this chat on this device; for a direct chat, hiding it (adding the same key again brings it back under the same identity; the client warns that a hidden chat stops confirming authorship in shared groups, both ways, and that invitations sent through it are not seen) and replacing it with a new key after a leak. An archive attached to the chat is shown above its first message, marked as an archive; the chat's menu attaches or detaches one.
5. **Add contact:** "Show code", "Copy key as text", "Scan code" and "Paste key". The code is shown only on request and briefly, with a warning that whoever sees it can read the chat: no photos, no forwarding, text only through a trusted channel. Pasted key text goes into a masked field. Once the other side's `hello` arrives, the key is never shown or copied again, and the chat shows how it was exchanged: in person or as text. If a third participant writes to a direct chat, the client warns that someone else knows its key. **Contacts**, a screen of its own opened from the chat list, lists every direct chat by name, hidden ones marked, with "Add contact" on top. A contact is renamed from the chat menu; the name is the user's own, kept in the blob, and only the user's devices see it.
6. **Group:** messages from members who are not my contacts are marked "author not confirmed", a forged message is shown with a warning, and the client warns about a message in the user's name that they did not send and about two members with names that look alike; create, invite contacts or show the QR code (with the same warning), joining only after the user accepts an invitation, member list, leave (the group stays in the blob marked as left, so rejoining continues under the same identity), recreate without a selected member (members confirm the move to the new group), delete (creator only).
7. **Settings:** name, server, language, key export, key change, chat history export and import, deleting the downloaded files from this device (only those the server still has; they are downloaded again only on request), automatic downloads of files on this device (on by default, see 5.8), sign out on this device, app update.

**Search** runs on the device only, over the decrypted messages in IndexedDB: message texts and file names, case ignored. The server never takes part. Results come newest first with the number of every match, 200 at a time: the next ones load as the user scrolls to the end. A full scan is fast enough without an index (`knowledge/client-search-speed.md`).

**Sign out on this device** erases the master secret and all local data on this device: the database, the files in OPFS and the push subscription. The server is not touched, and other devices keep working. Before it, the client reminds the user that signing back in needs the saved key and that messages not yet sent will be lost.

The client shows the `invite` and `limit` errors in plain words: "code not accepted" and "the server is out of space". If the server closes the connection right after the first request (3.6), the client says that the server did not accept the address, the code or the key.

### 5.5. Service worker and installation

- Manifest with `display: standalone` and icons.
- The app shell is cached entirely and works offline.
- A new code version is activated only after tapping "Update". The client also suggests checking for an update when it meets a message, record or key from a newer protocol version, or a server with a higher version (3.11).
- On iOS the client shows an "Add to Home Screen" hint: without installation push does not work and data may be wiped after 7 days.
- The master secret is entered in the installed app: on iOS its storage is separate from Safari.

### 5.6. Push

1. After installation and user permission, the client subscribes to Web Push with the server's VAPID key. Every server has its own key, and a service worker registration holds only one push subscription, so the client registers its service worker once per server, each time under its own scope.
2. It sends the server a `push` for each messages box, except chats whose notifications are turned off on this device. Turning them off, leaving a chat or removing it sends `push` with `"off": true`, on every device of the user once it learns about it from the blob. When the browser renews the subscription, the client sends `push` again for every box.
3. On every connection to the server, after `hi`, it sends `here` with its endpoint, but only while the app is on screen. When the app goes to the background, the client closes the connections that sent `here`, so pushes reach the device again.
4. On a new record, the server sends an empty push to every subscription of the box except the endpoints with an open connection. The connected devices get the record over WebSocket.
5. The service worker always shows a "New message" notification: platforms do not allow silent pushes. The message text never goes into the push. Notifications share one `tag`, so a burst of messages leaves one notification, not ten. Every push also carries the same `Topic` header, so the push service keeps only the latest undelivered push for a device that is offline. The value is the same for every chat and device, so it tells Apple and Google nothing.
6. When the push service answers `404`, `410` or `403` (the device unsubscribed, for example after signing out, or the subscription was made for an earlier VAPID key), the server deletes that subscription.

If a connection has just dropped and the server has not noticed yet, the push for that device is held back. When the server closes that connection for a missing Pong, it sends the device one push if records arrived since the last Pong.

If the server has push turned off (4.5), `hi` arrives without `vapid`, and the client skips this whole section.

### 5.7. Security requirements

- Content Security Policy: `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' wss: ws://127.0.0.1:* ws://localhost:*; img-src 'self' blob:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`. The loopback `ws:` sources exist for testing against a local server, which the draft allows without TLS only on a loopback address. The policy is set in a `<meta>` tag of `index.html`, so the client carries it to any static hosting. Browsers ignore `frame-ancestors` in a `<meta>` tag, so the tag leaves it out and the hosting adds `frame-ancestors 'none'` as a header where it can (the client works without it).
- No third-party scripts, fonts or analytics.
- **Decrypted data is shown only as text.** Message text, names, group titles, file names and MIME types go into the page through `textContent`, never as HTML. One injected script would read the master secret from the local database.
- **Received files never run in the app's origin.** Images, videos and audio are shown only through `<img>`, `<video>` and `<audio>` elements with blob URLs, and the app never navigates to a received file: a blob URL shares the app's origin. Any other file, HTML included, can only be saved or passed on through "Share".
- The client is served from static hosting on its own origin, separate from the message server and from the landing page (otherwise landing page scripts would get access to IndexedDB with the master secret).
- There is no build step: the client is the source files themselves, and anyone can deploy them from the repository. The client is self-contained: deploying it is a plain copy of `clients/freesia-pwa/` to static hosting, without changing a single file. There is no mechanism to verify a hosted client, by design (see section 2).

### 5.8. Files, photos and videos

**Rule:** a file reaches the recipient byte for byte. The client does not compress, resize, transcode or strip metadata.

How this is done:

- **Picking:** `<input type="file">` without type restrictions; several files at once are allowed.
- **Sending:** the picked file is first copied into OPFS, then read in parts. Thanks to the copy, sending continues after an app restart.
- **Receiving:** parts are written to disk as they download. The file never sits fully in memory, so large videos do not hit the phone's memory limit.
- **Preview:** if the browser can open the image or a video frame, the client makes a small JPEG for the feed. Otherwise it shows an icon, the name and the size.
- **Viewing and saving:** photos and videos open in the app when the browser supports the format, following the rules in 5.7. An audio file plays in its message, in the browser's own player (`<audio controls>`); a format the browser does not play stays an ordinary file. Any file can be saved or passed on through the system "Share" menu.
- **Automatic downloads:** every client except the console client downloads all files by itself by default, so the local copy holds them too (5.3). In the PWA a setting on this device, "Download files automatically", is on by default and turns this off. While it is on and the app is open, every file of every chat that is not on the device downloads in the background, one at a time, newest first: files of the history (a new device) and new files as they arrive. The user's Download joins a download of the same file instead of starting a second one. Files whose space the user freed, and files found missing on the server or damaged, are not downloaded again automatically; only a tap on Download brings one back, or "Download all files" in the chat's menu, which downloads every file of that chat not on the device. When a file does not fit on the device, there is one warning, and for a day only smaller files are downloaded automatically, together at most half of the space that was free. Turning the setting off starts no new download; one already running finishes. The console client downloads a file only on request.
- **Local copies:** downloaded files stay in OPFS as part of the full local copy (5.3); settings show how much space they take. They can be cleared, after which they exist only on the server and are not downloaded again automatically. A file the server no longer has is kept: this copy may be the only one.

Platform limitations the client cannot work around:

- **iOS transcodes some media itself when picking from Photos.** HEIC may turn into JPEG, and video may be compressed before the file reaches the app. The behavior depends on the iOS version. The original is guaranteed when picking through Files, and in the photo picker with the setting "Options → Format → Current". The client shows this hint on iPhone.
- **Transfers run only while the app is open.** The system suspends a backgrounded PWA; after returning, uploads and downloads resume from the same point: a download that lost its connection keeps the parts it has and asks the server only for the rest. The file shows how much is downloaded ("12 MB of 95.4 MB"), also for an interrupted download, and automatic downloads try a server they could not reach again after a while.
- **Viewing depends on the browser.** For example, HEIC does not open in Chrome on Android. The file is still saved unchanged.
- **File size on the phone** is limited by free space: while sending, a file temporarily takes it twice.

### 5.9. Supported browsers

- Current versions of Chrome, Safari (including iOS) and Firefox. Browsers older than about six years are not supported.
- The client decides by features, not by version numbers. At startup it checks what it needs: ES modules, WebAssembly, WebSocket, IndexedDB, OPFS, Service Worker, `crypto.getRandomValues`, CSS `light-dark()`, and for push the Push API. Without a required feature it shows "this browser is not supported" instead of breaking halfway. A browser without ES modules cannot run that check, so `index.html` also loads a small classic script with `nomodule` that shows the same text.
- In practice the lower bound is set by OPFS, by push on iOS and by CSS `light-dark()` (Safari 17.5, Chrome 123, Firefox 120, all from 2024), which arrived in browsers only in recent years.

### 5.10. Interface languages

- **Files.** Each language is one JSON file in `clients/freesia-pwa/locales/<code>.json`. The key is the English string itself, the value is its translation: `{"Send": "Отправить", "Delete chat?": "Удалить чат?"}`. No build step: the client loads the file of the chosen language at startup.
- **English needs no file** for ordinary strings: the key is already the English text. A string missing from a translation is shown in English, so an incomplete translation never breaks the interface.
- **Placeholders** are written as `{name}`: `"{name} joined the group"`. The finished string goes into the page through `textContent`, like any other text (5.7), so neither a name nor a translation file can inject markup.
- **Plural forms.** For a string with a number the value is an object keyed by the categories of `Intl.PluralRules`: `{"{n} messages": {"one": "{n} сообщение", "few": "{n} сообщения", "many": "{n} сообщений", "other": "{n} сообщения"}}`. English plurals live in `en.json` in the same form.
- **Choosing the language.** By default, the first language from `navigator.languages` that the client has; otherwise English. The user can pick another one in Settings; the choice is kept on the device.
- **Right-to-left languages.** For Arabic and Urdu the page gets `dir="rtl"`; the CSS uses logical properties (`margin-inline-start` and the like), so the layout mirrors by itself. Every message and name gets `dir="auto"`, so text in another script reads correctly in any interface language.
- **Fonts** are the system ones: current systems have fonts for all these scripts, and the client ships no fonts of its own.
- **Languages out of the box (19):** English (`en`), Chinese (`zh`, simplified script), Hindi (`hi`), Spanish (`es`), French (`fr`), Arabic (`ar`), Bengali (`bn`), Russian (`ru`), Portuguese (`pt`), Indonesian (`id`), Urdu (`ur`), German (`de`), Japanese (`ja`), Marathi (`mr`), Telugu (`te`), Turkish (`tr`), Tamil (`ta`), Vietnamese (`vi`), Korean (`ko`).

## 6. Admin API (REST)

The fourth component: managing invite codes and quotas. No web UI: a REST API with JSON and commands in the server binary that call it (6.5).

### 6.1. Placement and access

- The `admin` module is part of the server binary and listens on a separate port, default `127.0.0.1:8081`. There is still one server process and one database.
- The port is not exposed to the internet: access via an SSH tunnel or VPN.
- Every request carries the header `Authorization: Bearer <admin_token>`. The token is set in the configuration, is at least 32 random bytes and is compared in constant time.
- Without `admin_token` in the configuration the admin API does not start.
- The number of attempts with a wrong token is limited.

### 6.2. Invite code

- 20 Crockford base32 characters (100 bits) in the form `XXXXX-XXXXX-XXXXX-XXXXX`; case and dashes do not matter on input.
- The server generates the code and shows it once, in the creation response. The database stores only `BLAKE2b-256` of the code.
- Parameters: `note` (who it was issued to), `max_boxes`, `max_bytes`, `enabled`.
- Default quotas: 1000 boxes and 50 GB. They can be set differently for an individual code.
- One code — one quota. If a user shares their code with others, they all share its quota.

### 6.3. Methods

| Method | Path | Action |
|---|---|---|
| `POST` | `/admin/v1/invites` | Create a code. Body: `note`, `max_boxes`, `max_bytes`; omitted quotas come from the configuration |
| `GET` | `/admin/v1/invites?after=<id>&limit=100` | List codes with quota usage |
| `GET` | `/admin/v1/invites/{id}` | One code with quota usage |
| `PATCH` | `/admin/v1/invites/{id}` | Change `note`, `max_boxes`, `max_bytes`, `enabled` |
| `DELETE` | `/admin/v1/invites/{id}` | Delete the code together with all its boxes and records. Irreversible |
| `GET` | `/admin/v1/stats` | Server totals: number of codes and boxes, used volume, sum of issued quotas, database size, open connections |

Creation response:

```json
{"id": 7, "code": "K7M2Q-9XWTR-4HD8N-PB3VF", "note": "Alice",
 "max_boxes": 1000, "max_bytes": 53687091200, "enabled": true,
 "boxes": 0, "bytes": 0, "created": 1764750000000}
```

Other responses do not include the `code` field. Errors are an HTTP status (400, 401, 404, 405 for a wrong method, 429, 500) and the body `{"error": "…"}`; while the database is down a request waits, and a change whose outcome is unknown gets no answer: the connection is closed.

### 6.4. Boundaries

- The admin API returns only per-code counters. Box identifiers, tokens and records are not accessible through it.
- The administrator cannot read messages: there are no encryption keys on the server.
- To close access temporarily, the code is disabled (`enabled: false`): the data stays and can be read and deleted.
- A leaked code is deleted, not disabled: disabling would keep the thief's boxes on the user's quota and freeze the user's chats with them. The owner then issues the user a new code (section 2, "A leaked invite code").

### 6.5. Commands in the server binary

So that the owner does not have to write `curl` requests, the server binary has admin commands. In Docker Compose they run inside the server container:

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

After restoring a backup, with the server stopped:

```
docker compose run --rm server restored <N>
```

- The `invite` and `stats` commands do not touch the database themselves: they call the admin API on its local port with `admin_token` from the same configuration. All checks and side effects stay in one place, for example deleting a code closes the subscriptions to its boxes, and these commands need the running server. `restored` is the exception: it must run before clients connect, so it works on the database directly, with the server stopped.
- `invite create` prints the code once, like the API.
- `invite delete` is irreversible, so it asks for the code's `id` to be typed again; `--yes` skips the question for scripts.
- Output is a plain table; `--json` gives the API's JSON for scripts.

## 7. Stages

Estimates are approximate, for one developer.

| # | Stage | Result | Estimate |
|---|---|---|---|
| 0 | Specification | The Internet-Draft `spec/draft-buzanov-freesia.md` with its text and HTML renderings, and the test vectors `spec/test-vectors.json` (section 3). Written before any code: it is the first commit of the repository | Done |
| 1 | Server: core | `put`, `get`, `del`, binary frames, subscriptions, secret path and silent mode, PostgreSQL, Docker Compose stack (with `compose.proxy.yaml`), TLS modes, limits, tests | 5–7 days |
| 2 | Admin API | Invite code REST API, admin commands in the server binary (6.5), code and quota checks in `put`, tests | 2–3 days |
| 3 | Console client | First version of the console client (`clients/freesia-cli/`, Go): `crypto`, `wire`, `box` and commands to test the protocol against the server | 3–5 days |
| 4 | PWA: minimum | `crypto`, `wire`, `box` in JavaScript, account with invite code, blob, contact via QR code or key text, text chat, send queue, search in history, interface strings through `i18n` from the start (English, plural forms, right-to-left layout) | 1–2 weeks |
| 5 | Multiple devices | Sign-in with key, history loading, blob merging | 3–4 days |
| 6 | Files, photos, video | Chunked sending and receiving, on-disk storage, previews, viewing and saving, verifying originals on iOS and Android | 1–2 weeks |
| 7 | Groups | Owner token on the server, creation, invitations, members, authorship tags, leaving, recreation | 4–6 days |
| 8 | Installation | Manifest, service worker, controlled updates, testing on iOS and Android | 3–5 days |
| 9 | Push | `push` and `here` commands, unsubscribing with `"off": true`, VAPID, notifications, per-chat notifications switch | 3–5 days |
| 10 | Keys and deletion | Key export, master secret change, replacing chats after a leak, chat history export and import as archives, deleted chats kept as archives, attaching an archive to a chat, starting again with a new invite code after the old one was deleted, deleting downloaded files from the device, sign out on this device | 3–5 days |
| 11 | Launch | Deployment, backups, documentation for server owners, translations into the other 18 languages, external code audit | 1 week |
| 12 | Console client: full | Account, chats, groups, files, export and import, keys, a full local copy (the one-failure rule) | 1–2 weeks |

Stages 0–8 give a working messenger with files and groups in roughly 7–10 weeks.

**After the first version:**

- **Deleting a single file from the server.** The `del` command gets a lower range bound; the client erases a range if it contains parts of that file only.
- **Replies, quotes and reactions.** Specified as version 2 of the protocol (3.4); the server does not change. The console client has them since its version 2 (2026-12-31); the PWA comes next, all three types together. The PWA offers every emoji, counts the reactions under a message and shows on a tap who put them; a reaction, also one taken back, counts as unread like any message, and the chat list shows only the emoji. The PWA finds the original through its present indexes, so its database version does not rise. How it all looks and which gestures open it is still to be designed. What the clients must take care of (found by reviews on 2026-12-30):
  - The PWA marks a message of an unknown type as such when it stores it, so an update alone does not reveal replies received earlier: it reads the stored JSON of those messages once again. Archives of chats deleted meanwhile were made without them: the missing messages are added from the chat's records, the rest stays as it was (making them anew loses warnings and names of their day; the console client does it so).
  - Searching for the fragment of a quote is linear (Knuth, Morris, Pratt): `String.includes` took 12 seconds on a hostile quote of 660,000 characters.
  - A copy and a fragment are cut from the message as it was written, not from the text the PWA shortens to 32,768 characters, and the lookup compares in full.
  - An unread reaction to an old message leads to that message when the chat is opened; one taken back looks different from one put. Search leaves reactions out.
  - A photo's card in a reply shows the preview from the original, if the client holds it.
  - Done: the console client has three commands beside `send`, which stays as it is; MSG is the number shown by `read`: `send-reply CHAT MSG TEXT...`, `send-quote CHAT MSG --fragment FRAGMENT TEXT...` and `send-reaction CHAT MSG EMOJI [--remove]`. `send-quote` refuses to send without `--fragment` and prints what it quoted, since a forgotten quotation mark in the shell can cut the fragment to one word. Decided by the author on 2026-12-30.
- **Read receipts.** A new `type` value (3.11).
- **Text in notifications.** The service worker fetches and decrypts the record itself.
- **The chat's title in the in-app message about a deleted chat.** The message shown inside the open app says only "A chat was deleted on the server"; it will name the chat, with the title from the device's local copy. The server still learns no titles, and push notifications do not change.

**Not planned:** voice messages, editing and deleting messages, calls, comparison codes. Calls would also need relay servers (TURN), and a direct connection shows each side the other's IP address. A comparison code, a short code two people read out to check that they hold the same key, catches only a key swapped in transit by someone who relays messages between two chats, not a key that was copied; keys are exchanged in person or over a channel both trust, and the client shows how each key came. A later version can add one without breaking older clients.

## 8. Testing

- **Groups:** invitation by message and by QR code, a member from another server, member list after `hello` and `leave`, `del` refused without the owner token, recreation with `replaces`, leaving and rejoining under the same `from`, a leave or join interrupted on one device and completed by another, a device with an outdated blob that does not undo a leave, a leave whose `ok` was lost and a later rejoin from another device that stays a rejoin, replacing a direct chat, a hidden direct chat that stops confirming authorship in shared groups on both sides. Authorship: a message in another member's name is shown with a warning, a member who is not a contact is marked "author not confirmed", a tag copied to another group or another text fails, two contacts who join a group find each other, a message with my own `from` that I did not send raises a warning, two members with one name are flagged, fake file parts written during a transfer are skipped or caught by the hash.
- **Cryptography:** vectors from section 3.10; XChaCha20-Poly1305 vectors from the cipher specification; rejection on a modified byte, a foreign box, a wrong version.
- **Server:** wrong token, `expect` conflict, size exceeded, limits, records of one box readable only in `seq` order under parallel `put`s, two `put`s with the same `expect` never both succeed, after `freesia restored`, also a second restore from the same backup, new records get sequence numbers above every earlier one, a box deleted and created again gets a new generation, fan-out to subscribers, deletion, recovery after restart. Silent mode: other paths get the root page or `404`; without a configured page the root is empty; no response carries traces of Go (`Server` header, Go's default texts); nothing is sent before the first request; a wrong token, a wrong code, `here` first and silence all close the connection the same way. TLS: each of the three modes starts and serves; `autocert` certificates survive a restart without a new issuance; in `files` mode renewed files are picked up without a restart; in `off` mode a connection from an untrusted address is dropped, `X-Forwarded-For` is honored only from a trusted proxy, and in the other modes it is ignored.
- **Invite codes and admin API:** box creation without a code and with a disabled code, quota exhaustion, quota release on deletion, requests without the admin token, deleting a code together with its data. Admin commands: each command against a running server, `invite delete` without confirmation does nothing.
- **Files:** the hash of the received file equals the hash of the sent one for photos, videos and arbitrary files; a file over 2 GB; connection drop and restart mid-send; two simultaneous sends into one chat; quota exhaustion mid-file.
- **Originals on phones:** for each picking method on iOS and Android, compare the hash with the original file pulled from the device over a cable.
- **Whole protocol:** two clients in our own automated tests, without a browser automation framework — contact, messaging, connection drop, duplicate record, second device: the PWA's core against its fake server (`clients/freesia-pwa/test/`), the console client against the real server (`clients/freesia-cli/internal/integration`), and the two clients against each other (`tools/interop/`).
- **Compatibility:** a client meets content from a future version (unknown fields, an unknown `type` with and without `quiet`, a chat of an unknown `kind` in the blob, a key of an unknown `kind`, a record with another first byte): nothing breaks, placeholders appear, and after the blob is rewritten the unknown parts are still there. A server ignores unknown fields; a first request without `v` is not accepted; with a server of a lower version the client does not use newer features.
- **Languages:** a missing translation falls back to English; plural forms for Russian and Arabic; the Arabic and Urdu layout mirrors, and a message in Latin script inside it reads correctly.
- **Client security:** HTML and scripts in messages, names, group titles and file names show up as plain text; received HTML and SVG files never open inside the app.
- **One-failure rule:** with the server gone, a device keeps its full history; with local data cleared, everything comes back from the server.
- **Accounts:** a master secret change while another device changes the blob loses no change; a master secret change refused with `limit` in its first `put` leaves every device on the old account; devices that hold different blobs after the server lost records agree again without losing a chat and without a `hello`/`leave` loop; two devices changing the master secret at once end in one account; a `moved` blob stops every device whatever its `rev`; a disabled code moves the account to a new code; changes kept by a device go only to an account that continues the old one, not to another person's account on the same device; a device that finds `moved` asks for the new key and reapplies its pending change; signing in to an account created again from an older copy offers the entries it lacks; entries are never removed from the blob.
- **Archives:** an exported chat opens as a read-only archive on another device and in the other client; a chat deleted on the server stays on every device as an archive until the user deletes it; an archive attached to a chat is shown above it; nothing from an archive ever reaches a server.
- **Push:** `push` with `"off": true` stops pushes for that chat; a subscription the push service answers with `410` is deleted; a burst of messages leaves one notification.
- **QR codes:** our encoder's codes are read by `BarcodeDetector`, by our decoder and by phone cameras; our decoder reads codes from other generators, printed and on screen, in poor light.
- **Search:** finds words in texts and file names in any case, in one chat and across all chats.
- **Manual testing on phones:** installation, camera, push, offline operation, data persistence after 8 or more days without launching.
- **Before launch:** independent review of the `crypto` code and the server.

## 9. Deviations from what was discussed

- **There is no "acknowledge" command.** With indefinite storage the server has nothing to delete after delivery, and each device remembers its own read position. Read positions are not synced between a user's devices: each device shows its own unread messages. An encrypted read position in the blob was considered and declined (2026-12-15): every mark would rewrite the whole blob, and the times of those writes would hint at when the user reads. Three commands remain, plus two commands for push (`push` and `here`).
- **Commands are JSON, records are binary frames.** Initially everything went as JSON with base64; with files this would add a third to the traffic, so records are sent as is.
- **A chat is a shared messages box** for both sides, and the account blob is the same kind of box. This decision was made while drafting the plan: it reduces the server to a single entity.
- **A chat has a second box for files.** Otherwise loading the message history would drag all files along. Consequence: a quota of 1000 boxes means up to 499 chats per code.
- **Owner token for groups.** Without it any member could wipe the group for everyone with one command. This is the only server change made for groups.
- **A single file is not deleted from the server** in the first version, only all files of a chat at once.
- **All data lives in one PostgreSQL database**, records of every size included. Large files make the database bigger and backups heavier, but every write and deletion stays one transaction, and there is only one store to run and back up.
- **A leaked invite code is deleted, not replaced.** Replacing it while keeping the user's boxes would need a new protocol command: a code only lets boxes be created, while writing needs only a box's token, so the boxes the thief already created would keep filling the quota unless the user's client moved its own boxes to the new code one by one. For a rare case the protocol stays smaller, and the user starts again with a new code (section 2). Decided by the author on 2026-12-11.
- **Replies, quotes and reactions carry a copy of the earlier message, not its `id`.** A client shows each of them from its own record alone. Rejected: a link by `id`; an optional member in `text` and `file` instead of new types, since it would make the handling of ordinary messages harder in every client for good; a file's preview in the copy, which would add up to 32 KB to every reaction. The cost: clients of version 1 show a placeholder for a reply until they are updated and get a push for a reaction they do not show, every reaction to a long text stores that text again, and a copy is only its writer's word. Decided by the author on 2026-12-30.
- **The invite code is passed when creating every box**, not only the account. The server does not distinguish an account box from a chat box, so the quota is counted per code. The user enters the code once; after that the client fills it in automatically.
- **The admin API is a module in the server binary** on a separate port, not a separate process. This keeps one server process and one database, and deleting a code immediately closes subscriptions to its boxes.
- **Go and PostgreSQL** are the stack of this server, not a protocol requirement: any server that implements the protocol draft (section 3) and passes the test vectors works with every client. The PWA uses no third-party code except `libsodium-wrappers` and the vendored Oat components and Phosphor icons (5.1).

## 10. Open questions

Questions set aside for later. Each is decided before the stage that needs it.

- **CI and releases.**
  - What GitHub Actions runs: server tests, the PWA's and the console client's tests, the cross-check of test vectors between the Go and JavaScript implementations, the interoperability run of `tools/interop/`.
  - Whether a ready server image is published (for example to GHCR) or owners build it from source.
  - What counts as version 1: the end of stage 11 or earlier.
- **Official instances.** The project's own copy of the PWA gets the address `https://freesia-web.org/`, and the landing's clients page links to it. Still open: whether the project runs its own public server, on which domain, and who gets invite codes. The instructions depend on this.
- **Landing page.** `landing/` holds a static site in the PWA's languages ([its README](landing/README.md)): the main page, a page that lists the clients, and the author's contacts. It is live at `https://freesia-messenger.org` since 2026-12-20, built with `SITE_URL=https://freesia-messenger.org`. Its "Get the server" button leads to the repository's releases, which wait for "CI and releases" above. It has no place in the stages yet.
- **SECURITY.md and outside contributions.** How to report vulnerabilities (for example through GitHub private vulnerability reporting), and whether pull requests from others are accepted.
- **Desktop client stack.** `clients/freesia-desktop/` is planned, its stack is not chosen. The options, with what each would break, are in [docs/research/desktop/](docs/research/desktop/README.md).
- **PostgreSQL schemas per module.** Whether each module keeps its tables in its own schema, so that the module boundaries are visible in the database too.
