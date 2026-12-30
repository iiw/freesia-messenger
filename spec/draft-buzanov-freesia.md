---
title: "The Freesia Protocol, Version 2"
abbrev: "Freesia"
docname: draft-buzanov-freesia-00
category: info
submissiontype: IETF
ipr: trust200902
stand_alone: yes
keyword:
  - end-to-end encryption
  - messaging
  - symmetric cryptography
  - WebSocket
pi:
  toc: yes
  sortrefs: yes
  symrefs: yes
author:
 -
    fullname: Viktor Buzanov
    organization: Independent
    email: viktor.buzanov@mailbox.org

normative:
  RFC3629:
  RFC3986:
  RFC4648:
  RFC5952:
  RFC6455:
  RFC7493:
  RFC7693:
  RFC8030:
  RFC8259:
  RFC8292:
  RFC8439:
  RFC8446:
  RFC9110:
  XCHACHA: I-D.irtf-cfrg-xchacha
  CROCKFORD:
    title: "Base 32"
    author:
      name: Douglas Crockford
      ins: D. Crockford
    target: https://www.crockford.com/base32.html
  QR:
    title: "Information technology - Automatic identification and data capture techniques - QR Code bar code symbology specification"
    author:
      org: ISO/IEC
    date: 2015
    seriesinfo:
      ISO/IEC: 18004:2015

informative:
  RFC8291:
  ISO7816-4:
    title: "Identification cards - Integrated circuit cards - Part 4: Organization, security and commands for interchange"
    author:
      org: ISO/IEC
    date: 2020
    seriesinfo:
      ISO/IEC: 7816-4:2020
  LIBSODIUM:
    title: "libsodium"
    author:
      name: Frank Denis
      ins: F. Denis
    target: https://doc.libsodium.org/
  PUSH-API:
    title: "Push API"
    author:
      org: W3C
    target: https://www.w3.org/TR/push-api/
  UTS39:
    title: "Unicode Security Mechanisms"
    author:
      org: The Unicode Consortium
    seriesinfo:
      "Unicode Technical Standard": "#39"
    target: https://www.unicode.org/reports/tr39/
  UTS51:
    title: "Unicode Emoji"
    author:
      org: The Unicode Consortium
    seriesinfo:
      "Unicode Technical Standard": "#51"
    target: https://www.unicode.org/reports/tr51/

--- abstract

This document specifies version 2 of the Freesia protocol, an
end-to-end encrypted messaging protocol built only on symmetric
cryptography. A Freesia server stores append-only logs of encrypted
records, called boxes, and never holds a decryption key. Each box is
defined by a single secret that the people who use it pass to each
other directly, as a QR code or as text, so no server can substitute a
key it never carried. The document defines key derivation, the record
format, the WebSocket transport and its commands, the contents of the
boxes that carry accounts, direct chats, files and groups, the
authorship tags of group messages and the rules that keep
implementations of different protocol versions compatible. It is
written so that independently built servers and clients interoperate.

--- middle

# Introduction

Freesia is a messenger for people who already trust each other. Its
protocol has one kind of server-side object, the box: an append-only
log of encrypted records addressed by an identifier derived from a
secret. Whoever knows the secret can read, write and delete the box;
the server only checks an access token derived from the same secret
and never sees the encryption key.

Every key in the protocol is a symmetric secret held by the people
who use it. The protocol uses no public-key cryptography at all:
secrets pass from person to person, in a QR code shown in person or as
text sent through a channel both sides already trust. A server cannot
substitute a key it never carried, the security of the protocol rests
on fewer mathematical assumptions, and a quantum computer does not
weaken 256-bit symmetric keys. Public-key cryptography remains only in
the infrastructure around the protocol: TLS certificates and the
VAPID signatures of push requests.

The design makes deliberate trade-offs, described in
{{security-considerations}} and {{privacy-considerations}}. There is no
forward secrecy, because a new device reads the whole history with one
long-lived secret. There is no federation: a chat lives on the server
of the user who created it, and every member connects to that server
directly. The server sees metadata: network addresses, timing, record
sizes and which boxes one connection uses.

## Scope

This document specifies everything two independent implementations
need in order to interoperate:

* the cryptographic building blocks and key derivation
  ({{crypto}}, {{secrets}});
* the record format ({{records}}) and the box model ({{boxes}});
* the transport, connection establishment and commands
  ({{transport}}, {{connection}}, {{commands}});
* push notifications ({{push}});
* the contents of boxes: accounts ({{accounts}}), keys as text and QR
  codes ({{keys}}), chats and messages ({{chats}}), files ({{files}})
  and groups ({{groups}});
* the rules for protocol evolution ({{compatibility}});
* the client behaviour that security depends on
  ({{client-requirements}}).

How a server stores data, how operators issue invite codes, how a
client presents its interface and how it exports and imports history
are outside the scope of this document, except where interoperability
or security depends on them.

## Document Conventions

{::boilerplate bcp14-tagged}

`a || b`
: The concatenation of byte strings `a` and `b`.

`x[i:j]`
: The bytes of `x` from offset `i` (inclusive) to offset `j`
  (exclusive), counting from zero.

`len(x)`
: The length of byte string `x` in bytes.

`UTF-8(s)`
: The UTF-8 encoding {{RFC3629}} of string `s`.

`b64u(x)`
: The base64url encoding of byte string `x` without padding
  ({{Section 5 of RFC4648}}).

`uint16(i)`
: The two-byte big-endian encoding of integer `i`.

`uint32(i)`
: The four-byte big-endian encoding of integer `i`.

`H(data, outlen, key)`
: BLAKE2b ({{blake2b}}).

`random(n)`
: `n` bytes from a cryptographically secure random number generator.

Byte values are written in hexadecimal: `0x01`. JSON texts in figures
are sometimes wrapped for readability; the line breaks, and the
spaces that indent continuation lines, are not part of the text.

## Terminology

Server:
: A program that stores boxes and serves the Freesia transport
  ({{transport}}).

Client:
: A program that a person uses on a device to take part in chats.
  One person may run clients on several devices that share one
  account.

Box:
: An append-only log of records on a server, addressed by a box
  identifier ({{boxes}}).

Record:
: A byte string stored in a box: an encrypted plaintext together with
  its nonce ({{records}}).

Secret:
: A random byte string from which a box identifier, an access token
  and an encryption key are derived ({{secrets}}).

Account:
: The box defined by a user's master secret, holding the blob: the
  encrypted list of the user's chats ({{accounts}}).

Chat:
: A pair of boxes defined by one chat secret: a messages box and a
  files box. A direct chat has two participants; a group has any
  number of members ({{chats}}, {{groups}}).

Contact:
: For a given user, the other participant of one of that user's
  direct chats that is neither hidden nor replaced ({{whom-to-tag}}).

Member:
: A participant of a group.

Owner:
: The creator of a group, who holds its owner secret
  ({{owner-secret}}).

Invite code:
: A code issued by a server operator that allows the creation of
  boxes on that server ({{invite-codes}}).

Key text:
: The JSON text that carries a server address and a secret from one
  person to another or into a password manager ({{keys}}).

# Cryptographic Building Blocks {#crypto}

## BLAKE2b {#blake2b}

`H(data, outlen, key)` is BLAKE2b as specified in {{RFC7693}}, with a
digest length of `outlen` bytes and the key `key`. When `key` is
empty, the hash is unkeyed. `outlen` is a parameter of BLAKE2b, not a
truncation: `H(d, 32, k)` differs from the first 32 bytes of
`H(d, 64, k)`. In libsodium {{LIBSODIUM}} this function is
`crypto_generichash(outlen, data, key)`.

## XChaCha20-Poly1305 {#aead}

The authenticated encryption algorithm is AEAD_XChaCha20_Poly1305 as
specified in {{XCHACHA}}: ChaCha20-Poly1305 {{RFC8439}} with a 32-byte
key, a 24-byte nonce and a 16-byte authentication tag. In libsodium
it is `crypto_aead_xchacha20poly1305_ietf`. It is ChaCha20-Poly1305
with the key `HChaCha20(key, nonce[0:16])` and the 12-byte nonce
`0x00000000 || nonce[16:24]`, HChaCha20 being defined in
{{Section 2.2 of XCHACHA}}.

`Seal(key, nonce, ad, plaintext)` returns the ciphertext followed by
the tag; its length is `len(plaintext) + 16`. `Open(key, nonce, ad,
c)` returns the plaintext or fails.

## Padding {#padding}

`pad(x)` appends the byte `0x80` to `x` and then as many `0x00` bytes
as needed to make the length the smallest multiple of 256 that is
greater than `len(x)`. A text of 255 bytes is padded to 256 bytes; a
text of 256 bytes is padded to 512 bytes. This is the ISO/IEC 7816-4
padding method {{ISO7816-4}} with a block size of 256, as produced by
libsodium's `sodium_pad` with a block size of 256.

`unpad(p)` reverses it. It fails unless `len(p)` is a positive
multiple of 256 and the last byte of `p` that is not `0x00` is a
`0x80` located within the last 256 bytes of `p`. On success it
returns the bytes before that `0x80`. libsodium's `sodium_unpad` does
not check that the length is a multiple of the block size, so an
implementation that uses it checks that separately. Every reader
applies the same checks, so that all participants of a chat accept
and discard the same records.

## Random Values

Every secret, nonce and identifier that this document describes as
random MUST be generated with a cryptographically secure random
number generator. The protocol relies on random 24-byte nonces: with
192 bits, the probability of a repeated nonce under one key is
negligible for any realistic number of records.

# Secrets and Derived Values {#secrets}

## Derivation {#derive}

All values derived from a secret use one function:

~~~
derive(secret, purpose) =
    H(UTF-8("freesia/v1/" || purpose), 32, secret)
~~~
{: title="Key derivation"}

`secret` is the BLAKE2b key: 32 or 64 bytes. `purpose` is an ASCII
string. The prefix `freesia/v1/` marks the format; it does not change
with the protocol version ({{markers}}). Keyed BLAKE2b is a
pseudorandom function and every secret is uniformly random, so no
extraction step is needed.

From every box secret `S` three values are derived:

~~~
box_id = derive(S, "id")      ; address of the box on the server
token  = derive(S, "token")   ; access right, presented to the server
key    = derive(S, "key")     ; encryption key, never sent anywhere
~~~
{: title="Values derived from a box secret"}

A client presents `box_id` and `token` to the server. It MUST NOT send
`key` or the secret to a server.

## Secrets {#secret-kinds}

| Secret | Length | Defines | Created by |
|---|---|---|---|
| Master secret | 64 | The account box ({{accounts}}) | The user's first client |
| Chat secret | 32 | The messages box of a direct chat or group | The creator of the chat |
| Files secret | 32 | The files box of a chat ({{files}}) | `derive(chat secret, "files")` |
| Owner secret | 32 | No box; it yields the owner token of a group | The creator of the group |
{: title="Secrets"}

A chat secret of a group is called a group secret. The files secret
is never transmitted: every holder of the chat secret computes it.

## Owner Token {#owner-secret}

The owner token of a group is `derive(owner secret, "token")`. It is
presented to the server when the group's boxes are created and when
they or their records are deleted ({{cmd-put}}, {{cmd-del}}).

## Token Hashes {#token-hash}

A server stores `H(token, 32, "")` for every box and, for boxes with
an owner, `H(owner token, 32, "")`. A server MUST NOT store tokens or
owner tokens themselves, and MUST compare token hashes in constant
time.

## Purposes {#purposes}

| Purpose | Used in |
|---|---|
| `id` | Box identifier |
| `token` | Access token; owner token |
| `key` | Encryption key |
| `files` | Files secret of a chat |
| `replaces` | Names a replaced direct chat ({{replacing-chats}}) |
| `auth/` followed by `b64u(box_id)` | Authorship key for a group ({{tags}}) |
| `tag/` followed by `b64u(from)` | Identifier of an authorship tag ({{tags}}) |
{: title="Purpose strings"}

# Records {#records}

## Format {#record-format}

~~~
record = 0x01 || nonce || Seal(key, nonce, ad, plaintext)

nonce  = random(24)
ad     = 0x01 || box_id
~~~
{: title="Record"}

`key` and `box_id` are derived from the secret of the box the record
is written to. The associated data binds the record to its box: a
record copied into another box fails to open.

The first byte, `0x01`, marks the record format. It does not change
with the protocol version ({{markers}}).

A record is at least 41 bytes long and at most `max_record`, 1048576
bytes ({{frame-hi}}). The limit is the same in every version of the
protocol, since records are read by clients of every version.

## Opening a Record {#record-open}

To open a record read from a box, a client:

1. checks that the first byte is `0x01`; a record with another first
   byte is discarded ({{reader-rules}});
2. checks that the record is at least 41 bytes long; a shorter record
   is discarded;
3. computes `Open(key, record[1:25], 0x01 || box_id, record[25:])`;
   if it fails, the record is discarded without notice;
4. interprets the plaintext according to the kind of box
   ({{plaintexts}}).

A discarded record does not stop the processing of later records.

## Plaintexts {#plaintexts}

| Box | Plaintext |
|---|---|
| Account box | `pad(UTF-8(blob))`, the blob being a JSON object ({{blob}}) |
| Messages box of a direct chat | `pad(UTF-8(message))`, the message being a JSON object ({{messages}}) |
| Messages box of a group | `pad(UTF-8(group record))`, a JSON object ({{group-record}}) |
| Files box | A file part ({{file-parts}}) or the empty string ({{files-box}}); not padded |
{: title="Record plaintexts"}

Padding hides the exact length of texts. File parts are not padded:
almost all of them have the same length.

A padded plaintext that fails `unpad`, or whose content is not a
valid JSON object as defined in {{json}}, is discarded.

# Data Encoding {#json}

Every JSON text in the protocol, on the wire and inside records, is an
I-JSON message {{RFC7493}}: JSON {{RFC8259}} encoded in UTF-8 without a
byte order mark, with further restrictions. In particular, member
names in one object are unique, and strings contain no unpaired
surrogate code points and no noncharacters, escaped or not; an escaped
surrogate pair stands for the one character it encodes. A JSON text
that breaks I-JSON, or that nests arrays and objects more than 32
levels deep (the outermost one being level 1), is invalid as a whole. Receivers MUST check this themselves, since JSON
parsers differ in what they accept.

* **Binary values** are strings holding `b64u` of the bytes. A
  receiver MUST reject a value that contains characters outside the
  base64url alphabet (padding and white space included) or non-zero
  unused bits in its last character, and MUST reject a value whose
  decoded length differs from the length this document requires.
  Every valid value is thus the only encoding of its bytes, and two
  values can be compared as strings.
* **Integers** are JSON numbers written with digits only, without a
  sign, fraction or exponent, from 0 to 2^53-1. Times are milliseconds since 1970-01-01T00:00:00Z,
  ignoring leap seconds.
* **Strings** are not normalised: two strings are equal only if their
  UTF-8 encodings are equal.
* **Unknown members** are ignored by every reader ({{reader-rules}}).
* An object that lacks a required member, has a member of the wrong
  type, or has a value outside the range or length this document sets
  for it (a `thumb` of more than 32768 bytes, for example) is invalid.
  What a receiver does with an invalid object is stated where the
  object is defined.

Writers SHOULD serialise JSON without white space between tokens,
with members in the order of this document's tables, and with only
the escapes that JSON requires: the quotation mark, the reverse
solidus and the characters U+0000 to U+001F, the last written as
`\b`, `\t`, `\n`, `\f` or `\r` where JSON has such a form and
otherwise as `\u` and four lower-case hexadecimal digits. The test
vectors use this form ({{test-vectors}}). Readers MUST NOT depend on it: they parse the JSON
text, and authorship tags cover the exact text that was written
({{tags}}).

Identifiers called random in this document (message `id`, member
`from`, file `file`) are 16 random bytes.

# Boxes {#boxes}

This section describes the state a server keeps. It defines the
behaviour that clients observe, not a storage layout.

A box has:

* a box identifier: 32 bytes;
* a generation: an integer from 1 to 2^53-1 chosen at random when the
  box is created;
* a token hash ({{token-hash}});
* optionally, an owner token hash;
* the invite code it was created with ({{invite-codes}});
* a head: the sequence number of the last record ever stored in the
  box, 0 for a new box;
* a list of records, each with a sequence number (seq), the time the
  server stored it (ts) and its bytes.

A box comes into existence when a client stores the first record in
it with a valid invite code ({{cmd-put}}). Storing a record assigns it
`seq = head + 1` and sets the head to that value. Sequence numbers are
never reused while the box exists, also not after the server
restarts: a server answers a `put` only after the record and the new
head are stored durably. The records of a box become readable in the
order of their sequence numbers: once a server sends a frame that
names a sequence number n, as the `seq` of a `rec` or an `ok` or as a
`head`, every record of the box with a sequence number up to n is
readable already or never will be, since a client takes a record it
did not get for a deleted one ({{receiving}}). The server stores the
record bytes exactly as received and never interprets them.

Records are deleted only as a prefix: all records with `seq` up to a
given number. Deleting records does not change the head. A box can
also be deleted as a whole, together with its records, its push
subscriptions ({{push}}) and its token hashes. A later write with a
valid invite code creates the box again with the same identifier, a
new generation and a head of 0, so sequence numbers start again at 1.
The generation lets clients notice that the box they knew is gone
({{receiving}}).

A server that restores its data from a backup, or for any other
reason may have lost records it acknowledged, raises the head of
every box, before it accepts requests, by 2^32 times the number of
such restores it has made, this one included, so that no sequence
number it gave out before is given out again; the operator keeps
that number apart from the backups. Clients take the lost records for
deleted ones and keep the copies they have. A client that receives a
`seq` or a `head` more than 2^31 above its cursor for a box knows
that the server lost records: changes stored in them are lost
({{blob}} says how the blob recovers).
Boxes deleted
after the backup was made come back with it, and a device that
missed the deletion uses such a box again ({{not-protected}}): a
server that can tell which boxes it deleted since the backup deletes
them again before it accepts requests.

The order of records in a box is the order the server assigned. A
server can withhold, delay or reorder records; clients cannot detect
this ({{security-considerations}}).

## Invite Codes and Quotas {#invite-codes}

A box can only be created with an invite code issued by the operator
of the server. Every box belongs to the code it was created with, and
every record stored in it counts against that code, whoever writes
it. A server enforces per-code quotas, at least on the number of boxes
and on the total size of records, and MAY enforce a limit on the total
size of all records it stores. Deleting records or boxes frees quota.

A code can be disabled. Boxes of a disabled code can be read and
deleted, but no box can be created with it and no record can be
written to its boxes. A code can also be deleted: every box created
with it is deleted together with its records, account boxes included.
Disabling and deleting codes are decisions of the operator, outside
this protocol.

An invite code consists of 20 characters of the Crockford base32
alphabet {{CROCKFORD}} (`0123456789ABCDEFGHJKMNPQRSTVWXYZ`), 100 bits
in total, generated at random by the server. It is displayed and sent
in groups of five characters separated by hyphens, for example
`K7M2Q-9XWTR-4HD8N-PB3VF`.

A server MUST compare codes after normalisation: remove every hyphen
(0x2D), space (0x20), tab (0x09), carriage return (0x0D) and line
feed (0x0A); convert the ASCII letters `a` to `z` to upper case; and
replace `O` with `0`, and `I` and `L` with `1`. A value that does not
normalise to exactly 20 characters of the alphabet matches no code.
A server SHOULD store only `H(normalised code, 32, "")`, with the
normalised code taken as 20 ASCII bytes, and SHOULD NOT be able to
show a code after issuing it. A client SHOULD send and store codes in
the displayed form: the normalised code in groups of five characters
separated by hyphens.

## Owner {#owner}

A box created with an owner token ({{cmd-put}}) has an owner token
hash. Deleting records from such a box, or the box itself, requires
the owner token ({{cmd-del}}). Writing and reading do not. Groups use
this so that only their creator can delete them ({{groups}}).

# Transport {#transport}

## Server Address {#address}

A server address is a URI {{RFC3986}} with the scheme `wss`, a host,
an optional port and a path:

~~~
wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR
~~~
{: title="A server address"}

The path is the secret path of the server: `/` followed by a random
string chosen by the operator, made of the characters `A` to `Z`, `a`
to `z`, `0` to `9`, `-`, `.`, `_` and `~`. It SHOULD carry at least
128 bits of entropy; 22 random base64url characters do. The scheme
is in lower case. The host is a DNS name in lower case, with
internationalised names in their A-label form, or an IP address
literal: IPv4 in dotted decimal, or IPv6 in brackets in the text form
of {{RFC5952}}. A port, if present, is a decimal number without
leading zeros. An address has no user information, query or
fragment, and nothing after the secret path. A server address
travels inside keys ({{keys}}) and the account blob ({{blob}}); it is
never published.

A client refuses a key whose server address breaks these rules. Two
addresses denote the same server when they are equal as strings after
a port of 443 is removed.

A client MUST use `wss`. An implementation MAY accept `ws` for
testing against a server on a loopback address.

## WebSocket {#websocket}

The transport is the WebSocket protocol {{RFC6455}} over TLS 1.3
{{RFC8446}} or a later version. The client opens a WebSocket
connection to the server address. No subprotocol is used. A server
SHOULD NOT accept WebSocket extensions such as permessage-deflate:
records are encrypted and do not compress. A server MUST accept
connections whatever their `Origin` header, since anyone may host a
client. The protocol uses no cookies and no HTTP
authentication: every request carries its own credentials.

The client speaks first; the server sends nothing until it accepts
the first request ({{connection}}).

## Frames {#frames}

In this document, a frame is a complete WebSocket message, which the
WebSocket layer may split into several WebSocket frames.

A text frame carries exactly one JSON object ({{json}}). Its payload
MUST NOT exceed 65535 bytes; a server closes the connection with
status code 1009 when a client sends a longer one, or as described in
{{silent}} before it accepts the first request.

A binary frame carries a JSON header and a record:

~~~
binary frame = uint16(L) || header || record

uint16(L)  two bytes, big-endian: L = len(header), 1 to 65535
header     L bytes: UTF-8 of a JSON object
record     the remaining bytes
~~~
{: title="Binary frame"}

A binary frame is malformed when it is shorter than 3 bytes, when L
is 0 or larger than the number of bytes after the first two, or when
its header is not a JSON object. The length of the record is checked
by the command: a `put` with an empty record is answered with `bad`,
and one with a record longer than `max_record` with `toolarge`
({{cmd-put}}).

Binary frames carry `put` requests from client to server and `rec`
frames from server to client. All other messages are text frames. A
`put` sent as a text frame, and any other request sent as a binary
frame, is answered with `bad`.

A server MUST accept binary frames of up to `2 + 65535 + max_record`
bytes. It MAY close the connection, with status code 1009, when a
client sends a larger frame, or as described in {{silent}} before it
accepts the first request.

## Requests and Responses {#requests}

Every client request has a member `t`, the name of the command, and
a member `n`, an integer from 1 to 2^53-1 chosen by the client. A
client MUST NOT reuse an `n` while a request with that `n` is
outstanding on the connection; counting up from 1 is RECOMMENDED. The
response to a request carries the same `n`.

The server processes the requests of one connection in the order they
arrive and sends the response to a request before it starts the
response to the next one. A response ends with an `ok`, `end` or
`err` frame ({{server-frames}}). Records delivered through a
subscription ({{subscriptions}}) carry no `n` and can arrive between
any two frames. A client MAY send further requests before earlier
responses arrive.

For each box, a server SHOULD send a connection the frames that carry
a sequence number of that box, `rec` frames and the `ok` answers to
`put`, in increasing order of `seq`. A client does not rely on this
and keeps the records of a box in order itself ({{receiving}}).

## Keepalive and Reconnection {#keepalive}

After sending `hi` ({{frame-hi}}), the server sends a WebSocket Ping
frame every 30 seconds. While it is sending other frames, it MAY
leave out Pings, as long as no more than 60 seconds pass without any
frame; a client that takes none of these frames for 60 seconds then
counts as one that has not answered a Ping. A client answers with a
Pong frame, as WebSocket implementations do on their own. A server
SHOULD close a connection that has not answered a Ping for 60
seconds: until it does, it withholds push notifications from the device behind that
connection ({{cmd-here}}). A client that can observe Ping frames
SHOULD treat a connection over which nothing has arrived for 75
seconds as lost. Browsers do not show Ping frames to applications. A
client that cannot observe them sends, when nothing has arrived for
30 seconds, a `get` with `limit` 1 for a box it follows over that
connection, with `after` set to its cursor, and treats the connection
as lost if no frame arrives within the next 45 seconds.

A client reconnects after a lost connection with increasing delays.
Starting at 1 second, doubling up to 60 seconds, with random jitter,
is RECOMMENDED. After reconnecting, the client renews its
subscriptions with `get` from its cursors ({{receiving}}) and, once
their answers have arrived, resends records that were not
acknowledged. A record that arrives with the same bytes as one the
client sent and has no `ok` for was stored: the client takes it as
acknowledged, with that `seq`, and does not send it again.

The first request after reconnecting names the box most likely to
exist: the account box on the account's server, otherwise the
messages box of the chat used most recently, never a box the client
knows no longer exists. If a server that accepted the client before
closes the connection before sending `hi` ({{silent}}), the box it
named may have been deleted.
The client then tries each of its other boxes on that server once,
with the reconnection delay between attempts. If none is accepted, it
tells the user that the server no longer accepts it and stops
connecting to that server until the user asks; it cannot tell whether
its boxes were deleted or the server refuses it. If the account box
is among them, the client also acts as after a `notfound` for the
account box ({{change-master}}). A connection that
closes after `hi` has arrived is lost, not refused, whatever its
status code, and the client reconnects as above.

A client SHOULD keep one connection per server and use it for all
boxes on that server, unless the server's limit on subscriptions
requires another ({{errors}}).

# Connection Establishment {#connection}

## Silent Server {#silent}

A server does not reveal what it is to someone who does not know its
address. Someone who knows the address but holds no valid secret or
invite code learns only that a WebSocket endpoint is there:

1. Every HTTP request other than a WebSocket upgrade on the secret
   path gets an ordinary web server response: the operator's page at
   `/`, or an empty page if the operator configured none, and status
   404 elsewhere. A WebSocket upgrade request on another path is
   treated as an ordinary request. Responses SHOULD NOT name the
   server software.
2. After the WebSocket upgrade on the secret path, the server sends
   no frame until it accepts the first request.

The first request is accepted only if all of the following hold:

* it is a `get`, `put`, `del` or `push` request that the command
  would not answer with `bad` or `toolarge` ({{commands}});
* it carries the member `v`, an integer of at least 1: the highest
  protocol version the client implements;
* either the box exists and the token matches its token hash, or the
  command is `put`, the box does not exist and the request carries an
  invite code that matches an enabled code.

If the first request is not accepted, or does not arrive within a
timeout (10 seconds is RECOMMENDED), the server closes the WebSocket
connection with status code 1008 and an empty reason, sends nothing
else, and counts the attempt as a failed check for its rate limits.
The closure MUST look the same whatever the reason was. A `here`
request, an unknown command, a missing `v`, an unknown box, a wrong
token and an invalid or disabled invite code all lead to the same
closure, and so does a frame that is too large or malformed. Only
closures that the WebSocket implementation makes on its own before
the server sees the frame, such as status 1007 for a text frame that
is not valid UTF-8, may differ: they do not depend on boxes or codes.

A server that refuses a new connection because of a rate limit
({{limits}}) answers the WebSocket upgrade request with HTTP status
429 instead, and does not count it as a failed check. A client
retries such a connection with the reconnection delay
({{keepalive}}).

If the first request is accepted, the server sends `hi`
({{frame-hi}}) and then processes the request like any other. Its
response follows `hi` and can be an error, for example `conflict` or
`limit`.

A client whose connection closes before `hi` arrives SHOULD tell the
user that the server did not accept the address, the invite code or
the key, unless the server accepted the client before
({{keepalive}}).

## Version Negotiation {#negotiation}

The client states the highest protocol version it implements in `v`
of the first request; the server states its own in `hi`. Later
requests do not carry `v`, and a server ignores it there.

The first request uses only commands and members of protocol version
1, since the client does not yet know the server's version
({{compatibility}}). After `hi`, both sides use the lower of the two
versions: the client uses only commands and members defined in that
version, and the server sends the client nothing that the version
does not define.

## Protocol Errors {#protocol-errors}

After `hi`, a server answers a request that it cannot process with an
`err` frame ({{errors}}); a request with an unknown `t` is answered
with `bad`. If a text frame is not a JSON object, a binary frame is
malformed, or a request lacks a valid `n`, the server cannot answer
it and closes the connection with status code 1008.

A client MUST ignore server frames whose `t` it does not know, and
frames whose `n` matches no request it has outstanding. A client that
receives a frame it cannot parse, a `hi` without integer `v` and
`max_record`, or an `ok`, `end` or `err` frame without a valid `n`
closes the connection and reconnects with the reconnection delay
({{keepalive}}).

# Commands {#commands}

## put: Store a Record {#cmd-put}

`put` is sent as a binary frame ({{frames}}) whose header has these
members:

| Member | Type | Required | Meaning |
|---|---|---|---|
| `t` | string | yes | `"put"` |
| `v` | integer | first request | Protocol version of the client ({{negotiation}}) |
| `n` | integer | yes | Request number |
| `box` | binary, 32 bytes | yes | Box identifier |
| `token` | binary, 32 bytes | yes | Access token of the box |
| `expect` | integer | no | The head the client expects the box to have |
| `invite` | string | no | Invite code, needed to create the box |
| `owner` | binary, 32 bytes | no | Owner token, recorded when the box is created |
{: title="put header"}

The server stores the record durably and then answers with `ok`
carrying the record's `seq`. It applies these checks in order and answers with the
first error that applies:

1. The header is invalid, or the record is empty: `bad`.
2. The record is longer than `max_record`: `toolarge`.
3. If the box exists:
   1. the token does not match: `denied`;
   2. the box's invite code is disabled: `invite`;
   3. `expect` is present and differs from the head: `conflict`;
   4. a quota or a server limit would be exceeded: `limit`.
4. If the box does not exist:
   1. `invite` is absent: `notfound`;
   2. `invite` does not match an enabled code: `invite`;
   3. `expect` is present and not 0: `conflict`;
   4. a quota or a server limit would be exceeded: `limit`;
   5. otherwise the server creates the box with the token hash and,
      if `owner` is present, the owner token hash.

`invite` and `owner` are ignored when the box exists. The checks, the
assignment of `seq` and the storing of the record are one step for
each box: of several `put`s with the same `expect`, at most one
succeeds. A rate limit
({{limits}}) can produce `limit` at any step.

A client sends `invite` only in the steps of this document that create
a box ({{create-account}}, {{change-master}}, {{create-chat}},
{{files-box}}, {{create-group}}). After a `notfound` for a box it did
not mean to create, it does not try again with `invite`: the box was
deleted.

## get: Read Records {#cmd-get}

| Member | Type | Required | Meaning |
|---|---|---|---|
| `t` | string | yes | `"get"` |
| `v` | integer | first request | Protocol version of the client ({{negotiation}}) |
| `n` | integer | yes | Request number |
| `box` | binary, 32 bytes | yes | Box identifier |
| `token` | binary, 32 bytes | yes | Access token of the box |
| `after` | integer | no | Return records with `seq` greater than this; default 0 |
| `limit` | integer | no | At most this many records, at least 1; default 100 |
| `live` | boolean | no | Subscribe to new records; default false |
{: title="get request"}

Errors: `bad` for an invalid request, `notfound` if the box does not
exist, `denied` if the token does not match, `limit` if a subscription
is requested beyond the server's limit on subscriptions per
connection. Reading is allowed when the box's invite code is disabled.

The server sends the records with `seq` greater than `after` in
increasing order of `seq`, each in a `rec` frame with the request's
`n` ({{frame-rec}}), and then an `end` frame. A server MAY send fewer
records than `limit`, but at least one when `end.more` is true;
`end.more` tells the client whether records
beyond the last one sent existed when the response was produced. To
read further, the client sends another `get` with `after` set to the
last `seq` it received.

### Subscriptions {#subscriptions}

With `live: true` the connection is subscribed to the box. After the
`end` frame of that request, the server sends every record stored in
the box later, with `seq` greater than `end.head`, in a `rec` frame
without `n`, in increasing order of `seq`. A record stored through
this same connection is not sent back to it: the `ok` of its `put`
already carries its `seq`.

A second `get` with `live: true` for a box the connection is already
subscribed to does not create a second subscription. A subscription
lasts until the connection closes or the box is deleted; no request
ends it. A client that no longer wants a box's records ignores them,
and reconnects if it needs the subscription for another box. When the
box is deleted, the server sends every connection subscribed to it a
`gone` frame ({{frame-gone}}).

A server MUST allow at least 1000 subscriptions per connection: an
account with many chats subscribes to its account box and to the
messages box of every chat.

## del: Delete Records or a Box {#cmd-del}

| Member | Type | Required | Meaning |
|---|---|---|---|
| `t` | string | yes | `"del"` |
| `v` | integer | first request | Protocol version of the client ({{negotiation}}) |
| `n` | integer | yes | Request number |
| `box` | binary, 32 bytes | yes | Box identifier |
| `token` | binary, 32 bytes | yes | Access token of the box |
| `upto` | integer | no | Delete the records with `seq` up to and including this; at least 1 |
| `owner` | binary, 32 bytes | no | Owner token; required if the box has an owner |
{: title="del request"}

Without `upto`, the server deletes the box as a whole ({{boxes}}).
With `upto`, it deletes the records with `seq` from 1 to `upto`; the
box and its head remain. The server answers with `ok`.

Checks, in order: `bad` for an invalid request; `notfound` if the box
does not exist; `denied` if the token does not match, or if the box
has an owner and `owner` is absent or does not match; `bad` if `upto`
is greater than the head. Deletion is allowed when the box's invite
code is disabled. A client treats `notfound` as success: the box is
already gone.

## push: Subscribe a Device to Push Notifications {#cmd-push}

| Member | Type | Required | Meaning |
|---|---|---|---|
| `t` | string | yes | `"push"` |
| `v` | integer | first request | Protocol version of the client ({{negotiation}}) |
| `n` | integer | yes | Request number |
| `box` | binary, 32 bytes | yes | Box identifier |
| `token` | binary, 32 bytes | yes | Access token of the box |
| `endpoint` | string | yes | Push subscription endpoint, an `https` URI of at most 2048 bytes |
| `off` | boolean | no | `true` removes the subscription; default false |
{: title="push request"}

`push` adds the pair of box and endpoint to the server's push
subscriptions, or removes it when `off` is `true`. Adding an existing
pair and removing an absent one both succeed. The server answers with
`ok`.

Errors: `bad` for an invalid request, an unacceptable endpoint
({{push-server}}), or when push is turned off on the server;
`notfound`; `denied`.

## here: Mark a Device as Online {#cmd-here}

| Member | Type | Required | Meaning |
|---|---|---|---|
| `t` | string | yes | `"here"` |
| `n` | integer | yes | Request number |
| `endpoint` | string | yes | Push subscription endpoint of this device |
{: title="here request"}

`here` tells the server that the device behind `endpoint` is
connected through this connection. While the connection is open, the
server sends no push notification to that endpoint; when the
connection closes, notifications resume. The command needs no token:
endpoints are unguessable URLs, so a stranger cannot silence another
device.

A connection sends `here` at most once, and never as its first
request. A client that has no push subscription does not send it.
Errors: `bad` for an invalid request, a second `here` on the same
connection, or when push is turned off on the server. Otherwise the
server answers with `ok`.

## Server Frames {#server-frames}

### hi {#frame-hi}

~~~
{"t":"hi","v":1,"max_record":1048576,
 "vapid":"BLtnkBaE4K6SELIRTF2EbkeSyjSCJzH8Kv3CqWjT9auG5lh8XfvzBQg0194
fpDDjhrk-Z45oyRhM08SfVPiPVyY"}
~~~
{: title="hi"}

| Member | Type | Meaning |
|---|---|---|
| `v` | integer | The highest protocol version the server implements |
| `max_record` | integer | The largest record the server accepts: 1048576 |
| `vapid` | binary, 65 bytes | The server's VAPID public key, an uncompressed P-256 point ({{RFC8292}}); absent when push is turned off |
{: title="hi members"}

### ok

~~~ json
{"t":"ok","n":1,"seq":6,"gen":2849461975335147}
~~~
{: title="ok"}

`seq`, the record's sequence number, and `gen`, the generation of the
box ({{boxes}}), are present in answers to `put` only.

### rec {#frame-rec}

A binary frame whose header is:

~~~ json
{"t":"rec","n":2,"box":"h4uLUWDBdNK_dPHF6GoPb7v_g1EZBSf6CKF71X4VFMo",
 "seq":1,"ts":1764750000000}
~~~
{: title="rec header"}

`box` is the box identifier, `seq` the record's sequence number and
`ts` the time the server stored it. `n` is absent when the record is
delivered through a subscription.

### end

~~~ json
{"t":"end","n":2,"head":6,"more":false,"gen":2849461975335147}
~~~
{: title="end"}

`head` is the head of the box when the response was produced. `more`
is `true` if records with `seq` greater than the last one sent
existed at that time. `gen` is the generation of the box
({{boxes}}).

### err {#errors}

~~~ json
{"t":"err","n":3,"code":"conflict"}
~~~
{: title="err"}

| Code | Meaning |
|---|---|
| `bad` | The request is invalid, not allowed in this state, or uses a feature that is turned off |
| `denied` | The token or the owner token does not match |
| `notfound` | The box does not exist |
| `conflict` | `expect` does not match the head |
| `toolarge` | The record is longer than `max_record` |
| `limit` | A quota, a server limit or a rate limit is exceeded |
| `invite` | The invite code does not match an enabled code, or the box's code is disabled |
{: title="Error codes"}

A client MUST treat an error code it does not know like `bad`.

An `err` with the code `limit` that a rate limit caused carries the
member `retry`: the number of milliseconds after which the client may
send the request again. Without `retry`, `limit` means that a quota or
a server limit is reached, which waiting alone does not solve: for
`put`, the quota of the box's invite code is used up ({{sending}});
for `get` with `live`, the connection has as many subscriptions as the
server allows, and the client follows the remaining boxes over another
connection; for `push`, the box has as many push endpoints as the
server allows.

### gone {#frame-gone}

~~~ json
{"t":"gone","box":"h4uLUWDBdNK_dPHF6GoPb7v_g1EZBSf6CKF71X4VFMo"}
~~~
{: title="gone"}

The box was deleted, with `del` or because the operator deleted its
invite code, and the subscription to it has ended. `gone` carries no
`n`.

## Limits {#limits}

A server applies rate limits per network address at least to new
connections, to `put` and to failed token and invite code checks,
and limits the memory each connection may hold for outgoing frames.
A server that closes a connection because its outgoing queue is full
uses status code 1013 and loses nothing: the client reconnects and continues with `get` from
its cursors. Recommended values are listed in {{recommended-values}}.

# Push Notifications {#push}

Push notifications wake a client whose application is not running.
They use Web Push {{RFC8030}} with VAPID {{RFC8292}} and carry no
data: the notification itself is the whole message. Push is optional
for servers and clients.

## Client {#push-client}

A client that wants notifications from a server creates a Web Push
subscription with the server's `vapid` key ({{frame-hi}}) as the
application server key, for example through the Push API
{{PUSH-API}}. Because the key differs from server to server, a client
that uses several servers needs one subscription per server. In a
browser, a service worker registration holds only one push
subscription, so a browser-based client registers its service worker
once per server, each time under a different scope.

The client then:

* sends `push` with the subscription's endpoint for the messages box
  of every chat for which the user wants notifications on this
  device, and `push` with `off: true` when the user turns them off,
  and when it learns that the chat was marked `left`, also
  on another device of the user;
* sends `here` with the endpoint after a connection is accepted while
  the user can see new messages arrive.

If `hi.vapid` differs from the key of the client's subscription for
that server, the server's key has changed: the client replaces the
subscription and sends `push` for every box again. It also sends
`push` for every box again when the platform gives the subscription a
new endpoint. A `push` answered with `limit` and `retry` is sent again
after that time; without `retry`, the box has as many endpoints as the
server allows, and the client tells the user that this chat cannot
notify the device. A `push` answered with `bad` is not repeated with
the same endpoint.

`here` silences notifications for as long as the connection stays
open, so a client SHOULD keep a connection that sent `here` open only
while the user can see new messages arrive. When the application goes
to the background, the client closes such connections; it can
reconnect without `here` if it keeps working in the background.

When a notification arrives, the client shows a generic notification,
such as "New message", and nothing from the push itself. It SHOULD
replace an earlier Freesia notification rather than add another one.

## Server {#push-server}

When a record is stored in a box, the server sends an empty push
message to every endpoint subscribed to the box, except endpoints
named in `here` by a connection that is still open:

* an HTTP POST to the endpoint with no body and no `Content-Encoding`
  header, since there is no payload to encrypt ({{RFC8291}} is not
  used);
* a `TTL` header ({{Section 5.2 of RFC8030}}); 86400 is RECOMMENDED;
* a `Topic` header ({{Section 5.4 of RFC8030}}) with one fixed value
  for all messages, so that the push service keeps only the latest
  undelivered message for a device; `new` is RECOMMENDED;
* an `Urgency` header ({{Section 5.3 of RFC8030}}); `high` is
  RECOMMENDED, since every push message leads to a notification the
  user sees, and a push service may hold back messages of lower
  urgency while the device saves power;
* VAPID authentication ({{RFC8292}}) with the server's P-256 key
  pair: a JWT signed with ES256 whose `aud` is the origin of the
  endpoint, whose `exp` is at most 24 hours ahead and whose `sub` is
  a contact URI configured by the operator.

If the push service answers with status 404 or 410 ({{RFC9110}}), the
subscription has expired: the server deletes that endpoint for all
boxes. Status 403 means that the subscription was made for another
key of the server, for example before the key was changed; the
server deletes the endpoint in the same way. If it answers with
status 429, the server sends nothing more to that push service until
the time given in its `Retry-After` header has passed.

A server that closes a connection which sent `here`, because it did
not answer a Ping, then sends one push message to that endpoint if
records were stored, in boxes the endpoint is subscribed to, after
the last Pong arrived: the device may not have received them.

A push message carries no data, so one can stand for several
records. A server MAY send one push message for several records
stored in a box while a push message for that box waits to be sent,
and MAY wait until 2 seconds have passed since its last push message
to an endpoint before sending the next one, which then covers every
record stored meanwhile in the boxes the endpoint is subscribed to. A
server MAY drop push messages when too many are waiting to be sent: a
client that misses one learns of the new records when it next
connects ({{receiving}}).

The endpoint is a URL supplied by a client, so a server makes
requests on a client's behalf. A server MUST accept only `https`
endpoints and MUST NOT follow redirects from push services. It SHOULD
refuse to contact an endpoint whose host resolves to a loopback,
private, link-local or otherwise non-public address, and checks this
before every request, not only when the endpoint is registered. A
server SHOULD accept only the endpoints of push services its operator
allows, by default those of common browsers, so that clients cannot
make it send requests to hosts of their choice. It limits the number
of endpoints subscribed to one box and the number of new endpoints
that one network address subscribes to a box in a period of time
({{recommended-values}}). It answers `push` beyond the first limit
with `limit`, and beyond the second with `limit` and `retry`
({{errors}}).

A server MAY turn push off. It then sends `hi` without `vapid`,
answers `push` and `here` with `bad`, and never contacts push
services.

# Accounts {#accounts}

The account box is defined by the master secret. Its records are
versions of the blob: the encrypted list of the user's chats. Every
device of the user knows the master secret, reads the blob and keeps
it current.

## Blob {#blob}

~~~ json
{"v":1,"rev":1,"name":"Alice","invite":"K7M2Q-9XWTR-4HD8N-PB3VF",
 "chats":[
  {"secret":"QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8",
   "server":"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR",
   "me":"ICEiIyQlJicoKSorLC0uLw","title":"Bob",
   "kind":"direct","via":"scan","created":1764750000000,
   "gen":2849461975335147},
  {"secret":"oKGio6SlpqeoqaqrrK2ur7CxsrO0tba3uLm6u7y9vr8",
   "server":"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR",
   "me":"8PHy8_T19vf4-fr7_P3-_w","title":"Carol",
   "kind":"direct","via":"text","created":1764750000000,
   "gen":6620190587113390},
  {"secret":"YGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6e3x9fn8",
   "server":"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR",
   "me":"4OHi4-Tl5ufo6err7O3u7w","title":"Family",
   "kind":"group","created":1764750000000,
   "gen":1348573926104471,
   "owner":"gIGCg4SFhoeIiYqLjI2Oj5CRkpOUlZaXmJmam5ydnp8",
   "self":"__79_Pv6-fj39vX08_Lx8O_u7ezr6uno5-bl5OPi4eA"}]}
~~~
{: title="Blob"}

| Member | Type | Required | Meaning |
|---|---|---|---|
| `v` | integer | yes | Format marker, 1 ({{markers}}) |
| `rev` | integer | yes | Revision: 1 in the first blob, one more than the current blob's in each later one |
| `name` | string | yes | The user's display name, used in new chats |
| `invite` | string | yes | The invite code for the account's server; written in the displayed form ({{invite-codes}}); any string is valid here |
| `chats` | array | yes | Chat entries |
| `moved` | boolean | no | `true` in the last blob of an account box whose master secret was changed ({{change-master}}) |
{: title="Blob members"}

| Member | Type | Required | Meaning |
|---|---|---|---|
| `secret` | binary, 32 bytes | yes | The chat secret |
| `server` | string | yes | The server address of the chat |
| `me` | binary, 16 bytes | yes | The user's `from` in this chat ({{messages}}) |
| `title` | string | yes | The name of the contact or the group; for a group, the name from its key or invitation, shown until a `meta` names the group ({{members}}) and not rewritten for it |
| `kind` | string | yes | `direct` or `group` |
| `via` | string | direct chats | How the key was exchanged: `scan` (a QR code in person) or `text` |
| `created` | integer | yes | When the user joined or created the chat |
| `gen` | integer | yes | The generation of the chat's messages box ({{boxes}}) |
| `owner` | binary, 32 bytes | creator of a group | The owner secret ({{owner-secret}}) |
| `self` | binary, 32 bytes | groups | The secret of the user's self tags in this group ({{tags}}), `random(32)` |
| `left` | boolean | no | `true` once the user has left the group or hidden the direct chat ({{deleting-chats}}) |
| `replaces` | binary, 32 bytes | no | In a direct chat: `derive(S, "replaces")` for the secret `S` of the direct chat it replaces ({{replacing-chats}}) |
{: title="Chat entry members"}

In a direct chat, `via` is set by each side according to how the key
reached or left it; a creator sets it, when adding the entry, to how
it means to give the key, and changes it to `text` once it has given
the key as text. A reader treats a value of `via` it does not know as `text`
and keeps it unchanged when it rewrites the entry. A client SHOULD
show the user how the key of each direct chat was exchanged, since
key text is only as safe as the channel that carried it.

A client sets `gen` when it adds the entry, to the generation in the
`ok` or `end` it received for the chat's messages box. Every device
of the user compares the generation it receives for that box with
`gen` ({{receiving}}), so that a box created again by someone else is
seen as deleted also by a device that never saw the original.

The server of the account is the server in the account key
({{keys}}); the blob does not repeat it. `invite` is the code the
client uses to create boxes on that server. Chats on other servers
were created by other users and need no code.

Of the records in the account box that open and hold a valid blob
with `v` equal to 1, the current blob is the one with the highest
`rev`, and of several with that `rev`, the one with the highest
`seq`. A client remembers, for each account box, the highest `rev` it
has seen and ignores a blob with a lower one: it can only be an old
version stored again. After the server lost records ({{boxes}}), the
client instead forgets that `rev`, reads the box again from `after` 0
and takes its current blob. Either way a client never loses a chat:
when the current blob it takes lacks a secret that its previous blob
of the same account box listed, it
adds that entry back, unchanged, as a change ({{update-blob}}). No client writes a blob with `rev` 2^53-1, which
could never be followed by another; a client that finds one tells the
user that the master secret has leaked.

The blob holds at most one entry per chat secret, and a change to a
chat is applied to the entry with that secret. Adding a chat whose
secret is already listed creates no new entry: the client uses the
existing one, with its `me` and `self`, and removes `left` from it. A
key of kind `chat` matches an entry of kind `direct`, and a key of
kind `group` or an invitation matches an entry of kind `group`; a key
or an invitation whose secret is listed with a kind it does not
match, or with another `server`, is refused. If a blob holds several
entries with one secret, the first counts and the others are
ignored.

A client that rewrites the blob MUST carry over unchanged every member
of the blob and of every chat entry that it does not know, every chat
entry whose `kind` it does not know, and every chat entry it cannot
use because it is invalid ({{reader-rules}}).

## Creating an Account {#create-account}

1. The user enters a server address and an invite code received from
   the server's operator.
2. The client generates the master secret, `random(64)`.
3. It writes the first blob, `{"v":1,"rev":1,"name":...,"invite":...,
   "chats":[]}`, to the account box with `put`, `invite` set and
   `expect` 0.
4. It makes the user save the account key ({{keys}}) somewhere off
   the device: in a password manager, as a file or as a printed QR
   code. Without the key the account cannot be recovered.

If the `put` in step 3 is answered with `conflict`, an earlier attempt
stored the blob and its `ok` was lost, since nobody else knows the new
master secret: the client reads the account box and continues.

## Signing In {#sign-in}

1. The user enters the account key.
2. The client sends `get` for the account box with `after` 0 and
   `live` true, and reads until `end.more` is false.
3. It takes the current blob ({{blob}}), reads every chat it lists
   that is not marked `left`, and loads their history ({{receiving}}).

A chat whose server no longer answers stays in the blob; the device
starts without its history.

## Updating the Blob {#update-blob}

Several devices can change the blob at the same time. To change it, a
client:

1. applies its change (adding or changing one chat entry, or
   changing `name` or `invite`) to the current blob it knows, and sets `rev` to
   one more than that blob's;
2. writes the result with `put` and `expect` set to the head of the
   account box it last saw;
3. on `ok`, SHOULD delete the older versions with `del` and `upto`
   set to the new record's `seq` minus 1, since they count against
   the quota;
4. on `conflict`, reads the newer records; if its own record is among
   them ({{keepalive}}), the change is done. Otherwise it takes the new current blob, applies the same
   change to it again, and returns to step 2; a change that adds a chat
   is done when the new current blob lists its secret already without
   `left`, since
   another device may have deleted the record that stored it. If the
   box holds a blob with `moved`, it stops ({{change-master}}).

A change that would make the record longer than `max_record` cannot
be stored, and the client tells the user. Entries are never removed
({{deleting-chats}}); at a few hundred bytes each, a blob holds
thousands of them.

Changes are reapplied, not merged as whole lists, so that a chat
marked `left` on one device does not come back from another.

Other devices learn of the change through their subscription to the
account box.

## Changing the Master Secret {#change-master}

Deleting the account box with `del` erases the blob; the chats it
listed are not affected.

After a leak of the master secret, the client:

1. creates a new master secret, `random(64)`, and keeps it, and every
   record it writes in these steps, until the change is finished;
2. writes the current blob, without `moved` and with `rev` 1, to the
   new account box with
   `put`, an invite code and `expect` 0; a `conflict` means that an
   earlier attempt stored it ({{create-account}}). The old code leaked
   with the master secret, so the client uses a new code from the
   operator if the user has one, both here and for the replacement
   chats, and the blob holds the code it used as `invite`;
3. makes the user save the new account key ({{create-account}});
4. closes the old account box: writes the current blob with `rev` one
   more and `moved` set to `true`, with `expect` set to the head;
5. deletes the old account box.

If the `put` in step 4 is answered with `conflict`, the client reads
the newer records. If they hold a blob with `moved` that it wrote
itself (the same bytes), it goes on with step 5. If they hold one it
did not write, another device closed the box first: the client deletes
its new box, forgets the new secret and stops as described below.
Otherwise another device changed the blob: the client applies what
changed since the blob it last carried over (added or changed
entries, `name`, `invite`) to the new box as changes
({{update-blob}}), and tries step 4 again. If step 4 keeps failing,
for example because whoever holds the old secret keeps writing, or is
refused with `invite` because the old code was disabled, the client
goes on to step 5: devices that find the box deleted stop using it as
well. A `notfound` in step 5 means that the old box is gone already.
A `notfound` in step 4 can also mean that another device finished a
change of its own: the client asks the user whether another device
has made a new key, and if so deletes its new box and stops. Until step 4 succeeds, the user's other devices keep using
the old box, so a `put` refused with `limit` or `invite` in step 2
changes nothing, and the client tells the user. A blob with `moved` is the last one in its box: no client
writes after it, so every change stored before it has reached the new
box. A client that is interrupted finishes these steps later and
keeps the old master secret until the old box is deleted; if that
device is lost, the user changes the master secret again on another
device. The invite code in
the blob leaks with the master secret: whoever holds it can create
boxes that count against its quota ({{not-protected}}). The secrets
of every chat in the blob leak too, and the holder of the old master
secret may have changed the blob itself ({{not-protected}}), so the
user replaces every direct chat in the blob ({{replacing-chats}}), or
hides one the user does not want to replace, deleted chats included,
so that its secret no longer confirms the contact to the user
({{whom-to-tag}}), and
recreates every group ({{recreation}}). The new chats start empty;
the old ones stay readable until they are deleted, and their history
then stays on the devices ({{client-requirements}}). Deletion does
not revoke what an attacker has already read.

A `put` to the account box refused with `invite` means that the
code of the account box is disabled ({{invite-codes}}): the client
asks the user whether another device has made a new key already, and
otherwise asks for a new code and moves the account to a new account
box with it, in the same steps.

A device other than the one changing the master secret that gets
`notfound` or `gone` for the account box, finds a blob with `moved`
in it, or sees the box's generation change
({{receiving}}), stops using the account: the box was closed or
deleted, for example after the master secret was changed on another
device. It tells the user and asks for the current account
key. A device keeps each
change it made to the blob until the record holding it is stored
({{update-blob}}), and applies the changes it still keeps to the blob
of the account the user signs in to next. It also offers to add to
that blob, unchanged, every entry of its own last blob whose secret
the new blob does not list: a blob created again from an older copy
can lack them. Both apply only to an account that continues the old
one, whose blob holds an entry with the `secret` and `me` of an entry
in the device's last blob; another account, such as another person's
on a shared device, gets nothing from the old one. Since members of a
group know its secret and the user's `me` in it, the device shows the
user what it would add and adds it only if the user agrees.

If the user has no newer key, for example because someone else
deleted the box or the operator deleted the invite code, the client
offers to create a new account box from its own copy of the blob, as
in steps 1 to 3, with an invite code that still works, which it also
writes into the blob as `invite`. It first asks whether another
device of the user has made a new key already, so that the user's
devices do not end up in two new accounts. Only a holder of the
master secret can delete the account box or create it again: if
neither the user nor the operator deleted it, the master secret has
leaked, and the user also replaces the chats as after a leak.

# Keys {#keys}

A key carries a server address and a secret from one place to
another: from a device into a password manager, or from one person to
another. The same JSON object is used as text, in a QR code and in a
file:

~~~
{"freesia":1,"kind":"account",
 "server":"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR",
 "secret":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJyg
pKissLS4vMDEyMzQ1Njc4OTo7PD0-Pw"}

{"freesia":1,"kind":"chat",
 "server":"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR",
 "secret":"QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8"}

{"freesia":1,"kind":"group",
 "server":"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR",
 "secret":"YGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6e3x9fn8",
 "title":"Family"}
~~~
{: title="Keys"}

| Member | Type | Required | Meaning |
|---|---|---|---|
| `freesia` | integer | yes | Format marker, 1 ({{markers}}) |
| `kind` | string | yes | `account`, `chat` or `group` |
| `server` | string | yes | Server address ({{address}}) |
| `secret` | binary | yes | 64 bytes for `account`, 32 bytes otherwise |
| `title` | string | `group` only | The group's name |
| `replaces` | binary, 32 bytes | no | `chat` only: `derive(S, "replaces")` for the secret `S` of the direct chat this one replaces ({{replacing-chats}}) |
{: title="Key members"}

* **Key text** is the UTF-8 JSON text of the key.
* **QR code**: the key text in byte mode of a QR code {{QR}}. Error
  correction level M is RECOMMENDED. A reader decodes the data as
  UTF-8, whatever character set the code announces.
* **Key file**: the key text as the whole content of a file.

A client MUST refuse a key with an unknown `kind` and SHOULD tell the
user that a newer version of the software is needed.

Whoever sees a key can read everything it opens, unnoticed. A client
MUST NOT put a secret into a URL, a log or analytics data, SHOULD
accept key text only in a masked input field, and SHOULD show a key
only when the user asks for it, warning that it must not be
photographed or sent through an untrusted channel. Once the other
side of a direct chat has written its `hello`, the client SHOULD NOT
offer to show or copy that chat's key again.

# Chats and Messages {#chats}

A chat consists of two boxes on one server: the messages box, defined
by the chat secret, and the files box, defined by the files secret
`derive(chat secret, "files")`. Messages go to the messages box; the
contents of files go to the files box, so that reading the history
does not download every file.

## Messages {#messages}

A message is a JSON object with these common members:

| Member | Type | Required | Meaning |
|---|---|---|---|
| `id` | binary, 16 bytes | yes | Random message identifier |
| `ts` | integer | yes | The sender's clock when the message was written |
| `from` | binary, 16 bytes | yes | The sender's identifier in this chat |
| `type` | string | yes | The message type |
| `quiet` | boolean | no | Only meaningful for unknown types ({{reader-rules}}) |
{: title="Common message members"}

`from` is chosen at random by each participant when it joins the
chat and kept in the `me` member of its chat entry ({{blob}}), so all
devices of one user write with the same `from`.

| Type | Members | Allowed in | Meaning |
|---|---|---|---|
| `hello` | `name` (string) | direct chats, groups | The sender joins the chat, or changes its name |
| `text` | `text` (string) | direct chats, groups | A text message |
| `file` | see {{file-message}} | direct chats, groups | A file |
| `reply` | `text` (string), `original` ({{replies}}) | direct chats, groups | An answer to an earlier message |
| `quote` | `text` (string), `original`, `fragment` (string) ({{replies}}) | direct chats, groups | An answer to a part of an earlier message |
| `reaction` | `text` (string), `on` (boolean), `original` ({{replies}}) | direct chats, groups | An emoji put on an earlier message, or taken back |
| `invite` | `secret`, `server`, `title`, `replaces`, `exclude` ({{invitations}}) | direct chats | An invitation to a group |
| `meta` | `title` (string) | groups | The group's name |
| `leave` | none | groups | The sender leaves the group |
{: title="Message types"}

~~~ json
{"id":"EBESExQVFhcYGRobHB0eHw","ts":1764750000000,
 "from":"ICEiIyQlJicoKSorLC0uLw","type":"text","text":"Hello"}
~~~
{: title="A text message"}

A message whose common members are present and valid counts as a
message of its chat, whatever its type: it takes part in finding
duplicates, it can be the first message of its sender, and in a group
its tags are checked ({{checking-tags}}). Such a message of an unknown
type is handled as described in {{reader-rules}}. Such a message of a
known type that is otherwise invalid ({{json}}), or of a type not
allowed in that kind of chat, is not shown and changes no name,
member list, title or reaction. A record whose plaintext is not a
message with valid common members is discarded.

Messages are ordered by the `seq` of their records. `ts` is shown to
the user but does not order messages. A message whose `id` equals
that of an earlier message in the same messages box is a duplicate
and is discarded; duplicates appear when a client resends a record
whose acknowledgement it did not receive.

In a direct chat, the latest `hello` of the other participant, by
`seq`, gives its current name; groups have their own rules
({{members}}). A direct chat has two participants. A client that sees
messages from more than one `from` other than the user's own `me` in
a direct chat MUST warn the user that someone else knows the chat's
secret.

## Replies, Quotes and Reactions {#replies}

A `reply`, a `quote` and a `reaction` refer to an earlier message of
the same chat, the original, by carrying a copy of what a reader sees
of it. They name no message `id`, so each of them can be shown without
the original. The copy is the member `original`, an object:

| Member | Type | Required | Meaning |
|---|---|---|---|
| `from` | binary, 16 bytes | yes | The original's `from` |
| `ts` | integer | yes | The original's `ts` |
| `text` | string | see below | The original's `text`, whole |
| `name` | string | see below | The original's `name`, if it is a `file` |
| `size` | integer | see below | The original's `size`, if it is a `file` |
{: title="Members of original"}

The original is a `text`, `file`, `reply` or `quote`, never a message
of another type. For a `file`, `original` holds `name` and `size` and
no `text`; for the other types, `text` and neither `name` nor `size`.
Any other `original` is invalid, and so is the message that carries
it. A copy is never shortened: a message too long to be copied into a
record cannot be answered or reacted to.

A reader names the author of the original with its own title or name
for the sender with that `from`. The name says only whom the writer
means: the copy has no authorship tags of its own, so it is marked
neither as confirmed nor as not confirmed.

~~~ json
{"id":"kJGSk5SVlpeYmZqbnJ2enw","ts":1764750060000,
 "from":"0NHS09TV1tfY2drb3N3e3w","type":"reply",
 "text":"Hi! Dinner at 7. Shall I buy bread?",
 "original":{"from":"ICEiIyQlJicoKSorLC0uLw",
             "ts":1764750000000,"text":"Hello"}}
~~~
{: title="A reply"}

A `quote` answers a part of the original's text. Its `original` holds
the whole `text`, as in a `reply`, and `fragment` the chosen part. A
`quote` is invalid unless `fragment` is not empty and occurs in the
`text` of `original`. If it occurs more than once, the first
occurrence is meant.

~~~ json
{"id":"oKGio6SlpqeoqaqrrK2urw","ts":1764750120000,
 "from":"ICEiIyQlJicoKSorLC0uLw","type":"quote",
 "text":"Yes, please",
 "original":{"from":"0NHS09TV1tfY2drb3N3e3w",
             "ts":1764750060000,
             "text":"Hi! Dinner at 7. Shall I buy bread?"},
 "fragment":"Shall I buy bread?"}
~~~
{: title="A quote"}

A `reaction` puts the emoji in `text` on the original if `on` is
`true`, and takes it back if `on` is `false`. `text` is 1 to 64 bytes
long in UTF-8. A writer puts exactly one emoji in it, in the
fully-qualified form defined in Unicode Technical Standard #51
{{UTS51}}. A reader accepts any `text` of a valid length, since it
may not know the newest emoji. A writer sets `quiet` to `true` in
every `reaction`, so that clients of version 1 do not show it. Their
users can still get a push notification for it, since a server cannot
tell a reaction from any other record.

~~~ json
{"id":"sLGys7S1tre4ubq7vL2-vw","ts":1764750180000,
 "from":"0NHS09TV1tfY2drb3N3e3w","type":"reaction","quiet":true,
 "text":"👍","on":true,
 "original":{"from":"ICEiIyQlJicoKSorLC0uLw",
             "ts":1764750120000,"text":"Yes, please"}}
~~~
{: title="A reaction"}

Reactions with the same `from`, the same `text` and the same
`original` replace each other: the latest by `seq` tells whether that
sender's emoji is on the original. Two `original` objects are the same
if all the members defined here are equal. One sender can have several
different emoji on one message.

In a group, the first exception of {{members}} holds for reactions
too, and an emoji put by a reaction whose author is not confirmed is
marked like any other such message.

A message of these three types that refers to a message still in the
client's send queue ({{sending}}), and a reaction that replaces one
still in the queue, is sent only after that one has been stored.

To find the original itself, for example to count the reactions on it
or to lead the user to it, a client looks for the message of the chat
with a lower `seq` whose copy would be the same as `original`. If
there are several, it takes the one with the lowest `seq`, since
someone else can only write the same message later. There may be none,
since old records can be deleted and a copy can be untrue
({{not-protected}}); the message is valid all the same, and a reaction
is then shown by itself, with its copy.

## Creating a Direct Chat {#create-chat}

The user who creates the chat, A:

1. generates the chat secret, `random(32)`, and `me`, `random(16)`;
2. writes a `hello` with its `name` to the messages box, with `put`
   and `invite` set to the code from its blob;
3. writes a placeholder record ({{files-box}}) to the files box, with
   `put` and the same `invite`;
4. adds a chat entry with `kind` `direct` to its blob;
5. gives the key ({{keys}}) with `kind` `chat` to the other person,
   B: as a QR code in person, or as key text through a channel both
   trust.

Both boxes are created on A's account server and count against A's
invite code. A gives out the key only once both boxes exist. If a
`put` in step 2 or 3 is refused with `limit` or `invite`, the client
tells the user and tries again later, as for a queued message
({{sending}}), unless the user cancels; it then deletes the boxes it
created.

B, on receiving the key:

1. reads the messages box and learns A's name from A's `hello`;
2. generates its own `me` and adds a chat entry with `kind` `direct`
   to its blob ({{update-blob}}), with `via` set to how it received
   the key; if the blob already lists the chat, B uses that entry and
   its `me`;
3. writes its own `hello`; it needs no invite code, since the boxes
   exist.

If no other participant writes a `hello`, A MAY delete both boxes
after telling the user.

A client that is interrupted during these steps finishes them later.
It keeps what it generated until the chat entry is in its blob, and
a client that finds no `hello` with its own `me` in a direct chat its
blob lists and does not mark `left` writes one.

## Replacing a Direct Chat {#replacing-chats}

A direct chat whose secret may have leaked is replaced by a new one.
Either participant:

1. creates a new direct chat ({{create-chat}}), with `replaces` set to
   `derive(S, "replaces")` for the old chat's secret `S`, in its chat
   entry and in the key it gives to the other participant;
2. SHOULD delete the old chat ({{deleting-chats}}) once the other
   participant has written a `hello` in the new one.

A client given a key whose `replaces` names a direct chat in its blob
shows the user which chat the new one replaces and, if the user
accepts, joins the new chat with `replaces` set in its own entry. Only
someone who knows the old secret can compute this value; the server,
which sees box identifiers, cannot. After a leak the attacker can
compute it too, so the client takes nothing from the old chat, such
as its title, without the user, and treats the key like any new key, which
is only as safe as the channel that carried it. A `replaces` that names
no direct chat in the blob is ignored.

A direct chat whose secret gives the `replaces` value of another
entry in the same blob is replaced. It stays
readable until it is deleted, but it is no longer a contact
({{whom-to-tag}}): tags made with a secret that may have leaked
prove nothing. Until the other participant accepts the new chat, its
client still counts the old one as a contact: in shared groups it
shows the messages of the participant who replaced the chat as not
confirmed and takes no `hello` or `leave` of theirs into account
({{members}}).

## Sending {#sending}

1. The client builds the message, seals it into a record for the
   messages box and keeps the record in a local send queue.
2. It sends the record with `put`. When the `ok` arrives, the message
   has the `seq` from `ok` and leaves the queue.
3. If the connection is lost before the `ok`, the client sends the
   same record again after reconnecting. Receivers discard the
   duplicate by `id`.

When `put` fails, the client acts on the error code ({{errors}}):

* `limit` with `retry`: it sends the record again after that time;
* `limit` without `retry`, or `invite`: the quota of the chat's
  creator is used up or its invite code is disabled; the client keeps
  the record queued, tells the user, and tries again later, after
  reconnecting and otherwise once an hour;
* `notfound` for the messages box: the chat was deleted
  ({{deleting-chats}}); the record is dropped. For the files box, see
  {{files-box}};
* `bad`, `denied` or `toolarge`: the record can never be stored; the
  client drops it and reports an error to the user.

## Receiving {#receiving}

For every box it follows, a client keeps a cursor, a sequence number
up to which it has received every record of the box that still
exists, and the box's generation ({{boxes}}): for a messages box the
`gen` of its chat entry ({{blob}}), for the account box the
generation in the first `end` or `ok` the client receives for it.
Participants create a deleted files box again ({{files-box}}), so the
generation of a files box is compared only within one upload
({{sending-files}}). On connecting, it sends `get`
with `after` set to the cursor and `live` true for the account box
and the messages box of every chat its blob does not mark `left`, and
reads until `end.more` is false.

The client processes the records of a box in increasing order of
`seq`: removing duplicates, finding the latest `hello` and checking
authorship in groups ({{checking-tags}}) depend on that order. The
cursor never decreases. A client processes the records of a `get`
response only once the response's `end` has arrived and carries the
generation the client keeps, or, for a box whose generation it does
not know yet, takes the generation from that `end`.

* A record from a `get` response whose `seq` is greater than the
  cursor is processed, and its `seq` becomes the cursor.
* A record delivered through a subscription, or the client's own
  record when the `ok` to its `put` arrives, is processed in the same
  way if its `seq` is the cursor plus 1.
* If its `seq` is greater than the cursor plus 1, there is a gap: the
  client keeps the record aside, reads the missing records with `get`
  and `after` set to the cursor, continuing until it reaches the
  record kept aside or `end.more` is false, and processes them first.
  Records below the kept one that none of these answers held were
  deleted.
* A record whose `seq` is not greater than the cursor was already
  received and is ignored.
* An `end` with `more` false raises the cursor to its `head` if that
  is higher: every record up to the head was in the response or no
  longer exists.
* An `end` or `ok` with a generation other than the one the client
  keeps means that the box was deleted and created again by someone.
  Clients never create an account box or a messages box again
  ({{cmd-put}}), so the client treats the box as deleted and
  processes nothing from it.
* A `notfound` answer or a `gone` frame ({{frame-gone}}) means that
  the box no longer exists. For a messages box, the chat was deleted
  ({{deleting-chats}}).

A client stops following a box that no longer exists or was created
again: it does not subscribe to it again and never names it in the
first request after reconnecting ({{keepalive}}).

## Deleting a Chat {#deleting-chats}

Deleting the files box and then the messages box with `del` erases
the chat on the server for every participant; any participant of a
direct chat can do it, and only the owner of a group ({{groups}}). If
someone else created the files box again and holds its owner token
({{files-box}}), its deletion is answered with `denied`; the client
then deletes the messages box all the same and tells the user that
the files remain on the server.
The history that clients have already received stays on the devices
({{client-requirements}}). A client SHOULD warn the user before
deleting a chat. A client that learns that the
messages box of a direct chat no longer exists deletes its files box,
in case a deletion was interrupted; the owner's client does the same
for a group. A client that is interrupted while deleting a chat
finishes the deletion later.

To remove a direct chat from the user's devices without deleting it,
a client sets `left` in its entry: the chat is no longer shown or
followed and is no longer a contact ({{whom-to-tag}}), but the entry
keeps its `me`, so that a chat added again later continues under the
same `from` instead of showing a third participant. Hiding a chat
withdraws the contact from both sides: the other participant's client
then shows the user's messages in shared groups as not confirmed, and
invitations sent through the hidden chat are not seen. A client
SHOULD tell the user this before hiding a chat. A group is left in
the same way ({{members}}). A client never removes an entry from the
blob, also not of a deleted chat. Its secrets keep the user's own
earlier messages in groups recognisable as the user's, keep tagging
the user's `hello` and `leave` for contacts who still count on those
tags ({{whom-to-tag}}), keep the owner secret that alone deletes a
group, and, for a deleted direct chat that is neither marked `left`
nor replaced, keep confirming the contact's messages in groups
({{checking-tags}}).

# Files {#files}

A file is sent as it is: its bytes are not compressed, converted or
otherwise changed.

## File Parts {#file-parts}

A file of `size` bytes is cut into `ceil(size / 1000000)` consecutive
parts. Every part has 1000000 bytes of data except the last, which
has the rest (1 to 1000000 bytes). The plaintext of a record in the
files box is:

~~~
file part = file_id || uint32(number) || data

file_id   16 bytes, the random identifier of the file
number    the part's number, starting at 0
data      the part's bytes
~~~
{: title="File part"}

The part number is written as four bytes, most significant first:
part 258 is `00 00 01 02`. A record holding a full part is 1000061
bytes long and fits within `max_record`. A file of 0 bytes has no
parts.

## Files Box {#files-box}

When a chat is created, its files box is created with a placeholder
record: a record whose plaintext is empty (41 bytes in total). The
placeholder makes the box exist, so that participants without an
invite code for the server can store files in it. Readers ignore
records in a files box whose plaintext is shorter than 21 bytes, the
placeholder among them, and parts with more than 1000000 bytes of
data.

To free the space of all files of the chat, a client deletes the
records of the files box with `del` and `upto` set to its head; the
file messages remain, but the files can no longer be downloaded. The
box itself stays, so that everyone can still send files, and is
deleted only together with the chat ({{deleting-chats}}). When a
`put` to the files box answers `notfound` while the messages box
still exists, the files box is created again, with a placeholder
record and the invite code from the blob, by a participant whose
account server ({{blob}}) is the chat's server. In a group only the
owner does so, with `owner` set to the owner token, so that the box
keeps its protection against deletion. Other participants keep their
files queued and try again after reconnecting and otherwise once an
hour. A member who has an invite code for the server can create a
deleted files box first and hold its owner token, one more reason to
free space with `upto`.

## Sending a File {#sending-files}

1. The client generates `file_id`, `random(16)`, and reads the file
   part by part, computing `hash = H(file, 32, "")` over its bytes.
2. It writes every part to the files box with `put` and remembers the
   `seq` of every part the server acknowledged. A part whose `put` was
   not acknowledged is sent again. A part refused with `limit` or
   `invite` stays queued, as a message would ({{sending}}).
3. When every part has been acknowledged, it writes a `file` message
   to the messages box ({{file-message}}).

Other participants may write to the files box at the same time, so
the parts of one file need not have consecutive numbers. If the
generation in the `ok` answers changes during the upload, the files
box was created again; if their `seq` jumps by more than 2^31, the
server lost records ({{boxes}}). In both cases the client sends the
file again from the start.

## File Message {#file-message}

| Member | Type | Required | Meaning |
|---|---|---|---|
| `file` | binary, 16 bytes | yes | `file_id` |
| `name` | string | yes | The file's name |
| `mime` | string | yes | The media type as reported by the sender's system, or empty |
| `size` | integer | yes | The file's length in bytes |
| `first` | integer | yes | The lowest acknowledged `seq` of the file's parts; 0 for an empty file |
| `last` | integer | yes | The highest acknowledged `seq` of the file's parts; 0 for an empty file |
| `skip` | array of integers | yes | Every `seq` from `first` to `last` that was not acknowledged to the sender |
| `hash` | binary, 32 bytes | yes | `H(file, 32, "")` |
| `thumb` | binary | no | A JPEG preview of at most 32768 bytes |
{: title="File message members"}

`skip` lists the records in the range that are not the sender's
acknowledged parts: parts of other files and copies of the sender's
own parts whose acknowledgement was lost. It is usually empty.

A file message is invalid unless `first` is not greater than `last`,
the values in `skip` are strictly increasing and each lies strictly
between `first` and `last`, and `size`, `first` and `last` are either
all 0 or all greater than 0. `thumb` is the
sender's claim: once the file is downloaded, a client shows a preview
made from the file itself.

## Receiving a File {#receiving-files}

1. The client reads the files box with `get` from `after` equal to
   `first - 1` up to `last`, in small batches, without `live`.
2. It ignores records whose `seq` is in `skip` or greater than
   `last`, records that do not open, parts whose `file_id` differs
   from `file`, and parts numbered `ceil(size / 1000000)` or higher.
   Of several parts with one number, it keeps the first.
3. It writes the data of the parts in the order of their numbers.
4. The file is complete when parts 0 to `ceil(size / 1000000) - 1`
   are present, every part but the last holds exactly 1000000 bytes,
   the total length equals `size` and `H(file, 32, "")` equals
   `hash`. Only a complete file can be opened or saved. If parts are
   missing, the file is no longer available, for example because the
   files box was deleted; if another check fails, the client reports
   the file as damaged.

The hash protects a file against parts written by another
participant; in a group, the authorship tags of the file message
({{tags}}) protect the hash itself.

# Groups {#groups}

A group is a chat with any number of members. It uses the same boxes,
records and messages as a direct chat. Its secret is shared with every
member, and its creator, the owner, holds an owner secret that alone
allows deleting the group's boxes. The server keeps no list of
members.

## Creating a Group {#create-group}

The owner:

1. generates the group secret, `random(32)`, the owner secret,
   `random(32)`, `me`, `random(16)`, and `self`, `random(32)`
   ({{tags}});
2. writes a `hello` to the messages box with `put`, `invite` set to
   the code from its blob and `owner` set to the owner token;
3. writes a placeholder record to the files box with `put`, the same
   `invite` and the same `owner`;
4. writes a `meta` message with the group's name;
5. adds a chat entry with `kind` `group`, the name as `title`, the
   owner secret as `owner`, `me` and `self` to its blob.

The group lives on the owner's account server and counts against the
owner's invite code, whoever writes to it. The owner gives out the
group key or invitations only once both boxes exist, and handles
refusals and interruptions as for a direct chat ({{create-chat}}).

## Group Records {#group-record}

The plaintext of a record in the messages box of a group is
`pad(UTF-8(group record))`, where the group record is:

~~~
{"msg":"{\"id\":\"YGFiY2RlZmdoaWprbG1ubw\",\"ts\":1764750000000,
\"from\":\"4OHi4-Tl5ufo6err7O3u7w\",\"type\":\"text\",\"text\":\"Hel
lo, group\"}",
 "auth":{"M9q7k9a23qg":"3-JOesBpWHmd_W5yvRk4HQ",
         "bG6MOsrMNtc":"_XHfKtIEKn1LjQybFyPcMw",
         "9yRCmHH8sYw":"8Wpx6_3-beCSM_yLaFlRBA"}}
~~~
{: title="Group record"}

| Member | Type | Required | Meaning |
|---|---|---|---|
| `msg` | string | yes | The message as JSON text |
| `auth` | object | yes | Authorship tags: member names are `b64u(tag_id)`, values are `b64u(tag)` |
{: title="Group record members"}

The message is carried as a string so that its exact bytes,
`M = UTF-8(msg)`, are available to compute and check tags. The
receiver parses `M` as a message ({{messages}}). Every message in a
group carries tags, whatever its type. The members of `auth` can come
in any order. A group record whose `msg` is not a string holding a
message with valid common members ({{messages}}), or whose `auth` is
not an object, is invalid and is discarded.

A receiver looks up in `auth` only the members named `b64u(tag_id)`
for the tag identifiers it computed itself ({{checking-tags}}),
comparing names as strings. A member it looks up whose value is not a
valid 16-byte binary value counts as an invalid tag. Members it does
not look up are not examined, so they never make a record invalid.

## Authorship Tags {#tags}

All members know the group secret, so the record format alone cannot
show who wrote a message: a member can write a message with another
member's `from`. Authorship tags let a member confirm the author of a
message when the author is one of its contacts, using the secrets of
their direct chat. No new keys are exchanged, and the server is not
involved.

For a group whose messages box has identifier `G`, a message `M`
with sender identifier `F`, and a secret `S`:

~~~
auth_key = derive(S, "auth/" || b64u(G))
tag_id   = derive(auth_key, "tag/" || b64u(F))[0:8]
tag      = H(M, 16, auth_key)
~~~
{: title="Authorship tag"}

The author computes a tag with the chat secret `S` of each direct chat
whose other side should be able to confirm the message, and a self
tag with the `self` secret of its chat entry for the group ({{blob}}),
which lets the author's other devices recognise the message. It puts
each `tag` into `auth` under its `tag_id`.

Since `tag_id` depends on `F`, the tags that two contacts write for
each other have different identifiers, and other members cannot
match them to tell that the two are contacts, although the moment a
new tag appears can show it ({{privacy-considerations}}). `self` is random and kept in the
blob, not derived from the master secret, so that it survives a
change of the master secret ({{change-master}}).

### Whom to Tag {#whom-to-tag}

A message carries:

* the self tag;
* a tag for every contact confirmed as a member of this group (see
  below);
* in every `hello` and `leave` of the sender, and in the first message
  the sender writes to the group after a direct chat becomes one of
  its contacts, a tag for every contact, so that members who are
  contacts find each other; `hello` and `leave` also carry a tag for
  every direct chat marked `left` that is not replaced, so that the
  other side, which may still count the sender as a contact, sees the
  change.

A contact of a user is the other side of a direct chat in the user's
blob that is neither marked `left` nor replaced ({{replacing-chats}}),
also when the chat is deleted ({{deleting-chats}}); when and how a
contact is confirmed as a member is defined in {{checking-tags}}. If a message with all these tags would be longer
than `max_record`, the client leaves out the tags of contacts that are
not confirmed members. The number of tags in a message tells other
members roughly how many contacts of its author are in the group or,
for a `hello`, how many contacts the author has.

### Checking Tags {#checking-tags}

A receiving client keeps, for each group, the contacts bound to each
`from` value; at first no value is bound. A binding made by the first
message with sender `F`, when that message is a valid `hello` and the
client has received a record for every sequence number before it,
is firm: only the member who generated `F` can write it, since `F` is
unknown until then. After the owner has deleted earlier records, or a
server has lost some ({{boxes}}), the first message a client sees may
not be the first one written. A binding made by a later message is provisional.

The bindings, and so the results below, are defined over every record
of the group the client has received, checked in order of `seq` with
the user's current contacts. Each rule here and in {{members}} uses
the state produced by the records before the message being checked.
When the user's contacts change, the client checks the history of
every group again.

For a message with sender identifier `F`, the client computes for `F`
the `tag_id` of each of its contacts and of its self secret, looks
them up in `auth` and checks the tags it finds. Let T be the set of
contacts whose tag is valid. A valid tag shows that the contact wrote
the message: only the contact and the user know its key, and the
user's own devices write with the user's own `me`.

1. If `F` is the user's own `me` in this group, the message comes
   from one of the user's devices if its self tag is valid.
   Otherwise it is a forgery, and the client MUST warn the user that
   someone wrote in their name.
2. Otherwise, if T is empty, the author is not confirmed.
3. Otherwise, if no contact is bound to `F` or T contains a contact
   bound to `F`, and no contact in T is bound to another `from` value
   whose sender is still a member ({{members}}), the client binds `F`
   to every contact in T, and the message comes from them.
4. Otherwise the message comes from the contacts in T, but it
   conflicts with the bindings:
   * if a contact in T is bound to another `from` value whose sender
     is still a member, or `F` is firmly bound to other contacts, the
     contacts in T write in the name of another member. This is a
     forgery, and the client MUST show the message with a warning
     that names the contacts in T as its writers;
   * otherwise `F` is provisionally bound to other contacts and
     becomes contested: they and the contacts in T have all written
     as the same member, and the client cannot tell which of them
     generated `F`. The client MUST warn the user, naming them all,
     and from then on shows every message with sender `F` with that
     warning.

If a message with a warning by rule 1 or 4 is a `reaction`, or one the
client does not show ({{messages}}), the client shows the warning
without it.

T normally holds one contact; it holds more only when one person has
several direct chats with the user. A contact is confirmed as a
member of the group once the client has received a message in the
group with a valid tag of that contact.

A message that comes from contacts is shown under the title the user
gave them in the blob. A message whose author is not confirmed is
shown under the member's name ({{members}}) and marked as not
confirmed, also when its sender is bound to a contact: anyone who
knows the group secret can write under a member's `from`. A client
SHOULD warn the user when two members of a group, or a member and a
contact confirmed as a member, have names or titles that look alike,
for example names with equal skeletons as
defined in Unicode Technical Standard #39 {{UTS39}}, compared after
removing default-ignorable and bidirectional formatting characters.

A tag binds a message to its group and its exact contents: it fails
for another group or another text. A message stored again in the same
group is discarded by `id`. A tag proves authorship only to its
recipient: the recipient could have computed it, so it proves nothing
to anyone else.

Each tag adds 39 bytes to the group record; a message tagged for 300
contacts grows by about 12 kilobytes.

## Invitations {#invitations}

A member invites a contact by writing an `invite` message to their
direct chat, or by showing the group key ({{keys}}) as a QR code in
person:

| Member | Type | Required | Meaning |
|---|---|---|---|
| `secret` | binary, 32 bytes | yes | The group secret |
| `server` | string | yes | The group's server address |
| `title` | string | yes | The group's name |
| `replaces` | binary, 32 bytes | no | The messages box identifier of a group this one replaces ({{recreation}}) |
| `exclude` | array of binary values, 16 bytes each | no | With `replaces`: the `from` values of members of the old group who are not invited |
{: title="invite members"}

Any member can invite. A client never joins a group on its own: it
shows the invitation, with the contact who sent it and the group's
title, and joins only if the user accepts. To join, it reads the
group's messages box, generates its own `me` and `self`, adds a chat
entry with `kind` `group` to its blob ({{update-blob}}), and then
writes a `hello` to the group, tagged for all its contacts. If the
blob already lists the group, also as left, the client uses that
entry with its `me` and `self` and removes `left`, so that the user's
earlier messages stay the user's own. A member on another server
needs no invite code. A new member can read the whole history of the
group.

A device writes nothing else to a group before a `hello` with the
user's `me` is stored there. A client that is interrupted while
joining finishes later, and the user's other devices complete the
join as well ({{members}}).

## Members, Name and Leaving {#members}

A client builds the member list itself, from `hello` and `leave`
messages: a member is a sender whose latest `hello` or `leave` is a
`hello`, and its name is the `name` of that `hello`. A sender that has
written no `hello` is shown as an unknown member. A `meta` written by
a member renames the group: the latest such `meta` by `seq` gives the
group's name. Messages change the member list, the names and the
group's name with two exceptions:

* a forgery, and any message whose sender is contested or becomes so
  with it (rules 1 and 4 of {{checking-tags}}), changes nothing;
* a `hello` or `leave` whose sender is bound to contacts changes
  nothing unless it carries a valid tag of one of them, since such
  messages are always tagged for every contact ({{whom-to-tag}}).

A member leaves by setting `left` in the group's entry
({{deleting-chats}}), then writing `leave` and sending `push` with
`off: true`. The entry keeps `me` and `self`, so that the user's
earlier messages stay the user's own if the user joins again. The
user's other devices stop following the group and send `push` with
`off: true` for their own endpoints. An owner that leaves keeps the
owner secret and can still delete the group, which keeps using the
owner's quota; the owner's client SHOULD offer to delete the group
instead.

A client changes the blob before it writes the `hello` or `leave`
that follows from the change, and it can be interrupted in between.
So any device of the user that finds the user not a member of a group
whose entry is not marked `left`, or still a member of a group whose
entry is marked `left`, reads the account box again; if the entry
still says the same, the device writes the missing `hello` or
`leave`. Since the blob changes first, that second read reflects the
change behind every `hello` and `leave` the device has seen, so a
device with an outdated blob does not undo another device's change.
A device that sees a group's entry become marked `left` reads the
group up to its head before it stops following it, so that this
check is made.

The owner SHOULD NOT delete records from the group's messages box
with `upto`: devices that join or sign in later would build the
member list and the bindings without them ({{checking-tags}}), and
would take old messages stored again for new ones ({{not-protected}}).

## Recreating a Group {#recreation}

A member cannot be removed: they know the secret. To exclude a member,
or after the group secret has leaked, a member creates a new group on
its own server ({{create-group}}) and sends an `invite` with
`replaces` set to the identifier of the old group's messages box, and
`exclude` listing the `from` values of the excluded members, to every
remaining member who is its contact. The new secret MUST NOT be
written to the old group.

A client that receives such an invitation for a group it belongs to
shows the user who sent it, both groups, and the excluded members
under the names the user knows them by. Only if the user accepts does
it join the new group and show the old one as closed, with a link to
its continuation. If several continuations of one group arrive, the
client shows all of them and lets the user choose.

After joining, the client SHOULD offer to forward the invitation,
unchanged, to the user's contacts who are confirmed members of the
old group, except contacts whose valid tags have appeared on messages
with a sender listed in `exclude`, whatever the rule that judged
those messages, and contacts who have already joined the new group. Members who are not
contacts of the new group's creator receive it this way. The old
group stays readable until its owner deletes it.

## Deleting a Group

Only the owner can delete the group's boxes or records: `del`
requires the owner token. If the owner's invite code is deleted, the
group is deleted with it; it cannot be transferred. Members recreate
it as above.

# Compatibility {#compatibility}

The protocol is designed so that implementations of different
versions keep working together for years.

## Versions

The protocol version is a whole number. This document defines version
2. A later version is defined only to add a feature, and only adds:
new commands, new members, new values of `type` and `kind`, new error
codes. It never

* changes the meaning or format of an existing member;
* gives an existing name a new meaning;
* stops writing a member that earlier readers rely on;
* changes the cryptography: derivation, the record format or padding;
* changes the largest record size, `max_record`.

A server of any version therefore serves clients of every earlier
version completely, and no client is cut off for being old.
{{version-history}} lists what each version added. Version 2 adds only
message types, which servers do not see: its commands are those of
version 1, and a server that implements them can keep stating 1.

## Format Markers {#markers}

The first byte `0x01` of a record ({{record-format}}), the member
`freesia` of keys ({{keys}}), the member `v` of the blob ({{blob}})
and the prefix `freesia/v1/` of derivation ({{derive}}) mark formats,
not protocol versions. They keep their values in every version of
this protocol. A change to any of them would define an incompatible
protocol.

## Connections

Version negotiation ({{negotiation}}) protects commands. A server
ignores members it does not know, so a newer client that sent an
older server a new member could see the command do something else:
if, for example, `del` later gained a lower bound, an older server
would ignore it and delete every record up to `upto`. A client
therefore uses a new command, or a new member of a command, only if
the version agreed for the connection includes it ({{negotiation}}).
Message types are not negotiated ({{reader-rules}}).

## Reader Rules {#reader-rules}

Records are read for years by clients of different versions, and
their writer cannot know which, so nothing is negotiated for data in
boxes. Every reader follows these rules:

1. Members it does not know, in any JSON object of the protocol, are
   ignored.
2. A message of a type it does not know is shown as a placeholder
   such as "This message is from a newer version of Freesia", unless
   it has `quiet` set to `true`, in which case it is not shown.
   Either way the client keeps the message and shows it properly once
   it knows the type. Authorship tags are checked over the message's
   bytes ({{tags}}) whatever its type.
3. When it rewrites the blob, it keeps every member and chat entry it
   does not know ({{blob}}). A chat entry of an unknown `kind` is
   kept but not shown.
4. A key of an unknown `kind` is reported to the user as needing a
   newer version. A record whose first byte is not `0x01` is
   discarded, since this version cannot check who wrote it. An
   unknown error code is treated as `bad`.
5. When it meets an unknown message type, chat entry kind or key
   kind, or a server announcing a higher version than its own, a
   client SHOULD suggest checking for an update. The suggestion never
   contains a link or text taken from a record or from the server:
   anyone who can write to a box or run a server can cause it.

New message types that older clients are not to show, such as read
receipts, set `quiet` to `true`.

# Client Requirements {#client-requirements}

The following requirements protect users from content written by
other people and from mistakes in handling keys.

* All decrypted data (message texts, names, titles, file names and
  media types) is untrusted. A client MUST display it as plain text
  and MUST NOT interpret it as markup or code. A browser-based client
  inserts it into the page as text, never as HTML.
* A client SHOULD display every name, title and message text, also
  those in a copy, a fragment or a reaction ({{replies}}), in its
  own bidirectional isolate, so that right-to-left characters in one
  of them cannot reorder the text around it.
* A received file MUST NOT be opened inside the client's own context.
  A client MAY display images and videos through decoders that cannot
  run code, and offers every other file only for saving or for
  passing to another application. It decides whether a file is an
  image or a video from the file's content, not from `mime` alone,
  and never displays SVG or HTML itself.
* Before saving a received file, a client MUST reduce its `name` to a
  plain file name that the device's file system accepts and that
  cannot point into another folder or stream: no path separators or
  `:`, not `.` or `..`, no reserved device name such as `CON`, and no
  trailing dot or space. It MUST also remove control characters and
  bidirectional formatting characters, which could hide the real
  extension.
* A client SHOULD keep a full local copy of the history of every chat
  and of every file it has downloaded, so that the history survives
  the loss of the server, and SHOULD restore everything from the
  server onto a new device. History survives one failure, not two.
* When a chat is deleted ({{deleting-chats}}), a client SHOULD keep
  the history it holds, read only, until the user removes it, and
  show the user that the chat was deleted.
* A client SHOULD offer to export the history of a chat to a file,
  and MUST do so only at the user's request; the file holds
  plaintext. Export files and importing them are local to a client
  and outside this protocol. A client shows an imported history only
  for reading and MUST NOT write it to any box, so that importing
  never changes the history other participants see.
* Keys are handled as described in {{keys}}.

# Security Considerations {#security-considerations}

## What the Protocol Protects

* A server, and anyone who obtains its data, cannot read records or
  forge them: it never holds a key.
* A record cannot be modified or moved to another box without
  failing to open.
* Secrets are 256 or 512 bits and the encryption key 256 bits;
  brute force is infeasible, also for a quantum computer.
* A box cannot be created without an invite code, and the space each
  code can use is limited.
* Without a valid token or invite code, a probe cannot tell the
  server from an ordinary web server ({{silent}}).
* In a group, no one but a contact of the reader can write a message
  that the reader's client confirms as that contact's, and a forgery
  under the reader's own name is detected as long as the reader's
  master secret has not leaked ({{tags}}).

## What It Does Not Protect {#not-protected}

* **No forward secrecy.** Chat secrets are long-lived so that a new
  device can read the whole history with the master secret alone. A
  leaked chat secret exposes the chat's whole history, past and
  future; a leaked master secret exposes every chat of the account and
  lets its holder write in the user's name in the user's groups, with
  valid self tags, until those groups are replaced. It also lets the
  holder change the blob, which the user's devices take as their own:
  rename chats, add chats whose secrets the holder knows, or mark
  chats replaced or left. A change of the master secret carries the
  blob over, so the user then replaces or hides every chat
  ({{change-master}}).
  Keys are changed by hand.
* **Seeing a key is enough.** Whoever sees a QR code or a key text can
  read the chat without being noticed, and can write in it under
  either participant's `from`: the warning about a third participant
  ({{messages}}) catches only an intruder who writes under a new one.
  Key text is only as safe as the channel that carried it.
* **The server controls availability and order.** It can withhold,
  delay, drop or reorder records and delete data. Clients cannot
  detect this. A device notices an old blob stored again ({{blob}}),
  but a server can hide the latest versions of the blob from a device
  that has not seen them yet.
* **Tokens travel inside TLS.** Whoever breaks TLS, or obtains a
  certificate for the server's domain, can delete boxes or write
  garbage into them, but cannot read or forge messages.
* **Group membership.** A member cannot be removed, since they know
  the secret; removal means recreating the group. Anyone given the
  secret can read without announcing themselves. The more members, the
  more likely a leak.
* **Group authorship** is confirmed only between contacts. A member
  who is not the reader's contact can choose any name; their messages
  are marked as not confirmed. So are a contact's messages written
  before the contact learned that the reader is a member, since they
  carry no tag for the reader. A contact of the reader who is a
  member can also write under the `from` of a member who is not yet
  the reader's contact; the reader is warned once that member's own
  tags appear ({{checking-tags}}). After a direct chat is replaced, the
  contact's earlier messages that carry only tags of the old chat are
  no longer confirmed. A member can also store an old message of the
  group again: readers who already hold it discard the repeat
  ({{checking-tags}}), but a reader who never received it, because the
  owner deleted it or a server lost it, takes the repeat, with its
  valid tags, for a new message.
* **Copies of earlier messages.** The `original` of a reply, a quote
  or a reaction ({{replies}}) is its writer's word: it can hold
  something that was never written, or the text of a forgery without
  the warning shown on the forgery itself. In a group, authorship tags
  confirm who wrote the reply, not what it says about the original. A
  copy of a file message names a file but does not identify its
  content. Copies stay when the records of the originals are deleted.
* **Reactions in a group.** Any member can write a reaction under
  another member's `from`. An emoji put this way is marked as not
  confirmed, but one taken back leaves no mark, and only the client of
  the member named is sure to warn its user ({{checking-tags}}).
* **Direct chats.** The other participant of a direct chat knows its
  secret and can write a message under the user's own `from`. The
  user's client shows it as the user's own message, or as a reaction
  the user put or took back.
* **The server operator** can disable an invite code, or delete it
  together with every box created with it.
* **Certificates.** Clients reach servers, and browsers load web
  clients, through TLS certificates issued by outside authorities. A
  refused renewal or a revoked domain cuts the channel.
* **Quota.** Every write to a chat counts against its creator's
  invite code, and the server cannot tell writers apart, so a
  participant can exhaust the creator's quota. The remedy is deleting
  the chat.
* **A leaked invite code.** Whoever learns an invite code can create
  boxes that count against it and keep writing to them, since writing
  needs only a box's token, until the operator deletes the code.
  Deleting a code deletes every box created with it ({{invite-codes}}),
  so its user starts again with a new code: the client creates a new
  account box from its own copy of the blob ({{change-master}}), the
  chats and groups the user created are created anew with new keys,
  and their history stays on the devices ({{client-requirements}}).
  Chats created by others are not affected.
* **The client's code.** A web client is only as trustworthy as the
  host that serves it: whoever controls that host can serve code that
  steals keys. Anyone can host a client from public sources, and a
  server accepts every client.
* **The device.** Secrets are kept in the client's storage. Their
  protection relies on the device: its lock and disk encryption.
* **Copies of server data.** Records are kept until deleted, and so
  are backups: a key that leaks years later opens the history in a
  copy made long before. Deleting a box affects neither these copies
  nor the history already on participants' devices. A server restored
  from a backup brings back the boxes deleted since, unless it deletes
  them again ({{boxes}}): a device that missed a deletion, such as one
  offline while the master secret was changed, then uses such a box
  again. Changes stored in records that a server lost are lost, also
  changes to the blob.
* **File metadata.** Files are sent unchanged, so photos and videos
  keep the location, time and device data they contain.

## Implementation Notes

* Tokens, owner tokens and tags MUST be compared in constant time.
* A client MUST check tags before trusting a group message's author
  and MUST verify a file's hash before opening it.
* Searching for a `fragment` ({{replies}}) in a long `text` can take
  many seconds with the search functions of some languages, if a
  hostile writer chose both. A client uses a search whose time grows
  linearly with their lengths.
* Rate limits on failed token and invite code checks
  ({{limits}}) prevent online guessing, although 256-bit tokens and
  100-bit codes are not guessable in practice.

# Privacy Considerations {#privacy-considerations}

Freesia gives its users independence, not anonymity. A server sees:

* the network address and connection times of every client;
* which boxes a connection reads and writes, and the times and sizes
  of records, rounded up to 256 bytes for texts;
* which boxes were created with the same invite code;
* through push endpoints and `here`, which boxes belong to the same
  device.

It does not see names, message contents, file contents, contact
lists or which boxes belong to the same chat, except through the
patterns above.

A reply, a quote or a reaction ({{replies}}) is at least about as long
as the text it copies. After an unusually long message, the server can
therefore guess which records answer it.

Members of a group see the number of tags on each message, which
tells them roughly how many of the author's contacts are members, and
a `hello` tells them how many contacts its author has. Tag
identifiers do not show by themselves which members are each other's
contacts ({{tags}}), but the moment a new one appears can: a member
whose messages carry one more tag right after another member's
`hello` is probably that member's contact.

Push notifications pass through the push service of the device's
platform, which learns when a device receives a notification but
nothing about its content. Servers can turn push off, and users can
decline it.

A server operator SHOULD NOT log network addresses, box identifiers,
tokens or the secret path, and SHOULD keep backups for a short time.
A reverse proxy in front of the server SHOULD keep no access log, as
it would record the same data.

# IANA Considerations

This document has no IANA actions.

--- back

# Test Vectors {#test-vectors}

<!-- BEGIN GENERATED VECTORS -->
All byte strings are in hexadecimal. A run of consecutive byte values
is written with two dots: 40..5f is the 32 bytes 0x40, 0x41, ..., 0x5f,
and ff..e0 the 32 bytes 0xff, 0xfe, ..., 0xe0. A JSON text is shown
wrapped at 66 characters and indented; the vector is the same text
without the line breaks and the indentation, encoded in UTF-8. Inputs
that the prose of a section does not name are those shown in its JSON
texts. The machine-readable
copy of these vectors, with every intermediate value, is the file
test-vectors.json published with this document.

The JSON texts are serialised as {{json}} recommends: no white space
between tokens, members in the order of this document's tables, and
only the escapes that JSON requires.

The vectors use fixed values where the protocol requires random ones,
including the nonce. An implementation MUST use fresh random values.

## Derived Values {#vec-derive}

Master secret:

~~~
secret:
  000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f
  202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f
box_id:
  67ac31032e2f8d4dbde9e4300347ab92a3f0f177a947f3d8f2fb960e43fdb72f
token:
  0699d143dc380e36342ed559ff76cf1834310a4f9d3187936e074dc9da5046ac
key:
  fd9c08a26dce4198c16200b0cc22e48a0e212170032fe46606fb28e417f8506e
token hash:
  0dbbc42120cc573c0eb48e97002358d49d743915238a35fbcc2d00eaaa5adab5
~~~

Direct chat secret:

~~~
secret:
  404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f
box_id:
  878b8b5160c174d2bf74f1c5e86a0f6fbbff8351190527fa08a17bd57e1514ca
token:
  768caee1ec2500312d7444f78eb39d1638fc9aba8df5216b6f7c97a246362ee5
key:
  65059dd61012403d4a6919c502e6f277ba69c8ebc75e5568becf6c241d4f3e2a
token hash:
  df810fe8d380334ddc1fdabd863af5c70b21f8be556d23c4f662c97d27c664a8
derive(secret, "files"):
  acbbb5644979e76f2edfe0d1811ce0a5d3c6697a77f6a3d3083bd558866c73ec
derive(secret, "replaces"):
  cea5b70157c2614ceb542f1fadb3417b7415f3298aa2ee8005331e6ff34291be
~~~

Direct chat files box:

~~~
secret:
  acbbb5644979e76f2edfe0d1811ce0a5d3c6697a77f6a3d3083bd558866c73ec
box_id:
  6a5e061650e27b7bd7a36f7dc6ea4284e7dd5d0bb8b704ad98015902d89730f6
token:
  d3b740ba052fc3d5801b059e9ca82b967eed3defa45dc264db1861aa1f6b5996
key:
  cb91e6f1982e1a9adc128dab7ef1781e7d7fa8593c59829df879eb774a94aeaf
token hash:
  2f1cd42b7571f6892211a9d85e96bd44d79cd29b222a633d31e3deffefaa4e83
~~~

Group secret:

~~~
secret:
  606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f
box_id:
  12ca39f10a459c033d01e7d3cf682b52927cc814427c8bb98700ae29753115cd
token:
  7df8a4b4c74fae0f824b6508e088a9291bbd855f1431a4c1a60ff4b64ccccefb
key:
  a901f9174339dbe456ccb045134b073523e53d34e78ae095eb8d5d4107d33efd
token hash:
  d155b29d5ea9d3484706bb45ea43b9dfbe805de694fd11264c5263f82623a394
derive(secret, "files"):
  8c18a7cca1d19994953b53cb712491a12c76f791f7a12d9bfca0d94330672079
~~~

Owner secret:

~~~
owner secret:
  808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f
owner token:
  3b57633815e50100808f8fb24702dc89ef508faed0af6c733381788e067d1b0f
owner token hash:
  344e6efb4f391edcfd37a0922392853015b55b704fafe0690721b87bbd96218e
~~~

## Padding {#vec-pad}

Input of 0 bytes 0x61: the padded text is 256 bytes, the input followed by 0x80 and 255 zero bytes.

Input of 5 bytes 0x61: the padded text is 256 bytes, the input followed by 0x80 and 250 zero bytes.

Input of 255 bytes 0x61: the padded text is 256 bytes, the input followed by 0x80 and 0 zero bytes.

Input of 256 bytes 0x61: the padded text is 512 bytes, the input followed by 0x80 and 255 zero bytes.

## Direct Chat Message {#vec-text}

Direct chat secret 40..5f, nonce c0..d7.

~~~
message JSON:
  {"id":"EBESExQVFhcYGRobHB0eHw","ts":1764750000000,"from":"ICEiIyQl
  JicoKSorLC0uLw","type":"text","text":"Hello"}
record (297 bytes):
  01c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d70fce936af4e6fb
  cb29e3a48981a9f71448f903a7dce6f6d378bee0966925735cf11a34d0ff1cbf
  4933cccb2eac21110a1a8772eb785653e21ebcca4a04d5be69e6aa59944dff1b
  39715e59e03dab0bd991379e4b4f24ad1d476c748fc9ab415e53dea7dcce17c3
  5a13006ffc9e0472bf01f8837e86b63c8d923b9a0b1978f6aefbfc9d8868ced8
  8746a2dcd3e190bef3c5b61902b96c22c9c0f52b749bcb5a2c4baf9b20a3e004
  27c22d222296f5204f842de2705c9b2280b712358cc25d868d54378977a2d2a9
  2ff82f29bedb87dc7ba50b753a3b7ee5fc390a56ce5e4024ac1753e8b81bffa8
  467f21c6a9b27afc10891317b33cef938225338dc9b22234c075725fa37b81c2
  acb9f8d543173324fa
~~~

## Reply, Quote and Reaction {#vec-replies}

Bob, whose `me` in the direct chat above is d0..df, replies to Alice's
message, Alice quotes a part of his reply, and Bob puts U+1F44D on her
quote.

~~~
reply JSON:
  {"id":"kJGSk5SVlpeYmZqbnJ2enw","ts":1764750060000,"from":"0NHS09TV
  1tfY2drb3N3e3w","type":"reply","text":"Hi! Dinner at 7. Shall I bu
  y bread?","original":{"from":"ICEiIyQlJicoKSorLC0uLw","ts":1764750
  000000,"text":"Hello"}}
quote JSON:
  {"id":"oKGio6SlpqeoqaqrrK2urw","ts":1764750120000,"from":"ICEiIyQl
  JicoKSorLC0uLw","type":"quote","text":"Yes, please","original":{"f
  rom":"0NHS09TV1tfY2drb3N3e3w","ts":1764750060000,"text":"Hi! Dinne
  r at 7. Shall I buy bread?"},"fragment":"Shall I buy bread?"}
reaction JSON:
  {"id":"sLGys7S1tre4ubq7vL2-vw","ts":1764750180000,"from":"0NHS09TV
  1tfY2drb3N3e3w","type":"reaction","quiet":true,"text":"👍","on":tru
  e,"original":{"from":"ICEiIyQlJicoKSorLC0uLw","ts":1764750120000,"
  text":"Yes, please"}}
reaction record, nonce c0..d7 (297 bytes):
  01c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d70fce936af4e6fb
  fd27e18ebfceab902652ff6e95ecf8a3ed76bca8a86925735cf11a34d0ff1cbf
  4933cccb2fa421110a1a8772eb785653e21ebcb34709efc729e390228948c962
  0e6c4e26ed3ebb74d991379e4b4f24ad1d476c728fd0bc171b1ec4e08898448c
  113e1121aa85547a5a2ddaf71bfec21eb7b0cb059a945ada8c9492bfb21cbcad
  e26a80b3a188f7d79da4da3b38c24e44bbaf98094eb982196922e6e271cfaa6d
  44ad66714de4b9637ff161955270b956f3952804bbf469b1b86406bb4792e299
  03da5b4cc6afa5e659fc6e06161b0e8999587933ec233da4ac1753e8b81bffa8
  467f21c6a9b27afc10891317b33cef938225338dc9b22234c0f1ac6c1bf481db
  67d15cf53885d6c6d3
~~~

The member `replies` of test-vectors.json also lists, under `valid` and
`invalid`, messages of these types that a reader accepts or treats as
invalid, each with the reason. Its `history` holds the messages of a
direct chat in order of `seq`, from 1, and `standing` the reactions
that stand after them, each with the `seq` of its original, or null if
the original is not there.

## File Part and Placeholder {#vec-file}

The files box of the direct chat above, nonce c0..d7. The file is the 17
bytes of the text "Freesia test file" followed by a line feed, 18 bytes
in total.

~~~
file_id:
  303132333435363738393a3b3c3d3e3f
data:
  4672656573696120746573742066696c650a
file hash:
  de370d92ff4a7d463ba75ca37199d3176531814ef0f086fa4e05fd38634953f1
part 0 record (79 bytes):
  01c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7863d86725c0b73
  8630e23bd0cc72ae26995f8435605b1859173148ce1831065dc98cd231300a80
  9e8aea711be3a657b190c84cd21f31
placeholder record (41 bytes):
  01c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7512cf5e86c1800
  3aa79783a9de1ba34c
~~~

A file message for this file, written to the messages box after the
part was stored with seq 2:

~~~
message JSON:
  {"id":"UFFSU1RVVldYWVpbXF1eXw","ts":1764750000000,"from":"ICEiIyQl
  JicoKSorLC0uLw","type":"file","file":"MDEyMzQ1Njc4OTo7PD0-Pw","nam
  e":"test.txt","mime":"text/plain","size":18,"first":2,"last":2,"sk
  ip":[],"hash":"3jcNkv9KfUY7p1yjcZnTF2UxgU7w8Ib6TgX9OGNJU_E"}
~~~

## Account Blob {#vec-blob}

Master secret 00..3f, nonce c0..d7. Alice's first blob (`rev` 1) lists
her direct chats with Bob (secret 40..5f, her `me` 20..2f) and Carol
(secret a0..bf, her `me` f0..ff), and the group Family (secret 60..7f,
her `me` e0..ef, her `self` ff..e0, the 32 bytes from ff down to e0),
which she created with the owner secret 80..9f.

~~~
blob JSON:
  {"v":1,"rev":1,"name":"Alice","invite":"K7M2Q-9XWTR-4HD8N-PB3VF","
  chats":[{"secret":"QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8","s
  erver":"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR","me":"ICEiIy
  QlJicoKSorLC0uLw","title":"Bob","kind":"direct","via":"scan","crea
  ted":1764750000000,"gen":2849461975335147},{"secret":"oKGio6Slpqeo
  qaqrrK2ur7CxsrO0tba3uLm6u7y9vr8","server":"wss://example.org/cNzjt
  F0QzwQ3n6k7Yb2xVq8WdR","me":"8PHy8_T19vf4-fr7_P3-_w","title":"Caro
  l","kind":"direct","via":"text","created":1764750000000,"gen":6620
  190587113390},{"secret":"YGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6e3x9f
  n8","server":"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR","me":"
  4OHi4-Tl5ufo6err7O3u7w","title":"Family","kind":"group","created":
  1764750000000,"gen":1348573926104471,"owner":"gIGCg4SFhoeIiYqLjI2O
  j5CRkpOUlZaXmJmam5ydnp8","self":"__79_Pv6-fj39vX08_Lx8O_u7ezr6uno5
  -bl5OPi4eA"}]}
record (1065 bytes):
  01c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7c77f30093a97ce
  350d5e482ecb45f08c6b6c77f46a80962542ada4a3b5d2ccf1ef6e35adab6b9c
  f2eb19ad79455e94bbd851933e8b7c7495710ecb53966e670bbcf94a4c40cad2
  e98ba86572525c2573ed95856d5d31b995c13d328c3dcf0041ec09610d9ac5f0
  dba30cb0a2158650a8645728c4d62b2703a9a93e98715d1b2fdb86c1733ab50f
  7f6287ee448a021b6268a999f26984312592d698f8c2bda50bc8aeb0c9552980
  b2017ef48f79f6c29d5e90b3fbd77d7c8ab3bf3a9abf928a7740bfd83d084f96
  49e9b381328145ddbe84adf7886b3a3f71bba0b111699e93db8811c01237927a
  c49804e80157831a21e09a697811357b8518d944560fed2bf1e8ff23d738b344
  f22f2ae80b109c6bd732d0bc4af1f53e9014ea44dceb2ee88af676f8d1712768
  bcd8baf6b13eea49496a76ac16907c731fafe66de61c6e1d1c817df1dd57f2eb
  4ba927a6ecaead03de255a284e2bf41898c2458e9bf17e38c8a025804a10771c
  980fb87e369dde10ba65d6261a4b808eac5be03086572e705a8d8247af649909
  2d35f4c6db82de0645d5c93176e158713c29fcdc741a00f83a37d2b0d10be63f
  fa0344c6b18404d561f9331b9ea55080a602dadca12e1df89994ab3bf91995a5
  b038748cfa5602f9f1a4b5629afd8719aed3899ece946d529de8bfc130421ad9
  e54418b7f6399ee7f98b4eed8befa7c947dd3b0b9824be42efb75fe7fdba549c
  e0554e578bfb8a11d52a584612e04c7f0b4b7c4d6b03049846613aca7aaee122
  1d237384ff0bd0deaa8f05f91da74a8fb2c2b10f8d43e5cf030ecf4946c66252
  58fd1eb68c364284058845f4ebea1b4c247cee3ec3cca19c91946b31105ebd71
  f7215623da8d1fe8210f278dda5e3c6661e47e69faabb584c9e5238d61874b26
  93073b4f1492e2d4c6eeac8f18f8d5f75aa2528c26e4782b9984af7042bfc5ba
  006deb8162fc3d319804215d8de2ec373fd8ee5ab0fa56b97bff06470a2291c6
  f08835846a3b0edbb94d25bbbbf1ed2ad1ddd0d5a6586aa5f405d0029c3a4d47
  f1a542d3df0cddfb9e4704b85cb7eba372c3c40b963a86be40a54a75e590c9fd
  b5ae368cb3c45dedf6edbb403ea981341e8d5d0266c2d6f2ff753babc17188c7
  3fce0a0967e9e49cb86ed1ee34280fc51f2e41a58c807d5ff3c1402a781c6376
  5c8270ea24abd33ea57c0b176c4ee6c9f95870983ffcf2cc36f9d620da633fe3
  fa4e95894f6cac420205e1d46426b506e17b5f9cb6dcf023561bbe3cff26d9cd
  b81e48b14923d5b3047d4eb16069dc3fbfb52e0584b6fdcf2707d1f03dcaaae5
  2dcb1064092f902a47e5120136d0260df0613640fd039437d3e273f39f899d0f
  56c471cb230e7507115f10de64509fb41cb471316a743906be63d6d7056e80f4
  12e5911ae66b40e6dabce958694af3cf3eabebdefc2b05de733434b599ce61b6
  04082cee7996791226
~~~

## Group Message and Authorship Tags {#vec-auth}

Alice writes to the group Family (group secret 60..7f) with her `me`
e0..ef. Her contacts are Bob (direct chat secret 40..5f) and Carol
(a0..bf); her `self` for the group is ff..e0. The tags appear in
`auth` in the order shown.

~~~
group messages box_id:
  12ca39f10a459c033d01e7d3cf682b52927cc814427c8bb98700ae29753115cd
auth_key purpose:
  auth/Eso58QpFnAM9AefTz2grUpJ8yBRCfIu5hwCuKXUxFc0
tag_id purpose:
  tag/4OHi4-Tl5ufo6err7O3u7w
message JSON (msg):
  {"id":"YGFiY2RlZmdoaWprbG1ubw","ts":1764750000000,"from":"4OHi4-Tl
  5ufo6err7O3u7w","type":"text","text":"Hello, group"}

Bob (direct chat secret 40..5f):
auth_key:
  ad750d7d26f7a42df79755efcabb309aad730fc8d4cd142d82abec180a8c4ddd
tag_id:
  33dabb93d6b6dea8
tag:
  dfe24e7ac06958799dfd6e72bd19381d

Carol (direct chat secret a0..bf):
auth_key:
  b4c79a850a5b667f4096cf45f2c898c6174e7c59002952e5abe1b9b21c2e087a
tag_id:
  6c6e8c3acacc36d7
tag:
  fd71df2ad2042a7d4b8d0c9b1723dc33

self (self secret ff..e0):
auth_key:
  ba473e8fc074815dd43e98a8631a277c66fbbe470a7a381a532af149ee062432
tag_id:
  f724429871fcb18c
tag:
  f16a71ebfdfe6de09233fc8b68595104
~~~

The record, nonce c0..d7:

~~~
record plaintext JSON:
  {"msg":"{\"id\":\"YGFiY2RlZmdoaWprbG1ubw\",\"ts\":1764750000000,\"
  from\":\"4OHi4-Tl5ufo6err7O3u7w\",\"type\":\"text\",\"text\":\"Hel
  lo, group\"}","auth":{"M9q7k9a23qg":"3-JOesBpWHmd_W5yvRk4HQ","bG6M
  OsrMNtc":"_XHfKtIEKn1LjQybFyPcMw","9yRCmHH8sYw":"8Wpx6_3-beCSM_yLa
  FlRBA"}}
record (553 bytes):
  01c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d78846700827041e
  ed303c6162360e091ebf2e42c34c140b67f3c8be9568e98a41ed3e1ae6b8c516
  caf39da1e5967c9ffa06093b3107e8e73853cf214ac5bacf80713ac9d5cd1d07
  93ec4bc4b925840c5480c3b29d829925286073217d4eb630a8e00c2be9c5c0ca
  3cd5a22a413bb1dc7bcc31664ec3554722cad679c0f212706803f2002f1f45d0
  a39067e13e4d7c6540e0aac788fc7e6f60590458694082165aa0223094ed068f
  50a58f71b0595ca35b33fb7734045e0e7aa303c723563295953dd9c117124470
  89c3a6229feb6f89236d030b574b3689337e3dfbeb2b5b7ab6934823977d77a7
  633fc1a1479f9d86cac9d6c05cc90cbdc5ea17e1d96fdb16f69cd1f1bc18ca2f
  cfe5604a499c3e9f3a0cc48e4c921daa49c441d7f36e7e1bf016f1e2eec62832
  4f03ba53b6f4b692d09e130e6d8dc0c84f34f565285f380e8d892f58309bd1af
  159918ccc3c43d5be9850f7efbcea6a1ae9916f59d147fba5a9ac539566480b2
  f67259a756199996d526dd9fdfbaac410568495e61b97372a3471d2de6a9a535
  7e960480a5317edebc08531444716b0474f14fbbd0984a063dadb317b9fba1d2
  8632f12d11b861c08811640eaaef9dc16c148d6c852f3d3643a6829873cb5a2a
  ac6a4be9fdf6e4d182528d3968320937884aa27181595bf818fa3a9da8a76169
  721df6b7fdd7b5bcdd1e21c0d5c64dee89f870fde0d0c15ae8a33d864d445733
  4fe90d9e0456f67174
~~~

## Binary Frame {#vec-frame}

The first request of a connection, from a client that implements
version 1: a put of the direct chat message
record from {{vec-text}} to a messages box that exists.

~~~
header JSON:
  {"t":"put","v":1,"n":1,"box":"h4uLUWDBdNK_dPHF6GoPb7v_g1EZBSf6CKF7
  1X4VFMo","token":"doyu4ewlADEtdET3jrOdFjj8mrqN9SFrb3yXokY2LuU"}
header length: 129
frame:
  00817b2274223a22707574222c2276223a312c226e223a312c22626f78223a22
  6834754c55574442644e4b5f6450484636476f506237765f6731455a42536636
  434b463731583456464d6f222c22746f6b656e223a22646f79753465776c4144
  4574644554336a724f64466a6a386d72714e39534672623379586f6b59324c75
  55227d01c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d70fce936a
  f4e6fbcb29e3a48981a9f71448f903a7dce6f6d378bee0966925735cf11a34d0
  ff1cbf4933cccb2eac21110a1a8772eb785653e21ebcca4a04d5be69e6aa5994
  4dff1b39715e59e03dab0bd991379e4b4f24ad1d476c748fc9ab415e53dea7dc
  ce17c35a13006ffc9e0472bf01f8837e86b63c8d923b9a0b1978f6aefbfc9d88
  68ced88746a2dcd3e190bef3c5b61902b96c22c9c0f52b749bcb5a2c4baf9b20
  a3e00427c22d222296f5204f842de2705c9b2280b712358cc25d868d54378977
  a2d2a92ff82f29bedb87dc7ba50b753a3b7ee5fc390a56ce5e4024ac1753e8b8
  1bffa8467f21c6a9b27afc10891317b33cef938225338dc9b22234c075725fa3
  7b81c2acb9f8d543173324fa
~~~

## Invite Code {#vec-invite}

~~~
entered:    "k7m2q 9xwtr-4hd8n-pb3vf"
normalized: "K7M2Q9XWTR4HD8NPB3VF"
code hash:
  05d925df09395a0d4fe7a770496d7181a45d54820c68297ac3e4d7b4dd433d5c
~~~

~~~
entered:    "ko1i0-9xwtl-4hd8n-pb3vf"
normalized: "K01109XWT14HD8NPB3VF"
code hash:
  22d02e79eeac70cf1a6c21ca0878cac69b8f504843051f0a173c829ce15d6876
~~~

## Invalid Inputs {#vec-invalid}

A reader rejects each of these padded texts ({{padding}}):

* Length 257, not a multiple of 256 (sodium_unpad alone accepts it).
* No 0x80 byte.
* The 0x80 byte is not within the last 256 bytes.
* The last non-zero byte is not 0x80.

A reader expecting 16 bytes accepts "ICEiIyQlJicoKSorLC0uLw" and rejects each
of these values ({{json}}):

~~~
"ICEiIyQlJicoKSorLC0uLw=="    padding
"ICEiIyQlJicoKSorLC0uLx"      non-zero unused bits
"ICEiIyQlJicoKSorLC0+Lw"      '+' is not in the alphabet
"ICEiIyQlJicoKSor LC0uLw"     white space
"ICEiIyQlJicoKSorLC0uL"       impossible length
"ICEiIyQlJicoKSorLC0u"        15 bytes instead of 16
~~~
<!-- END GENERATED VECTORS -->

# Recommended Values {#recommended-values}

| Parameter | Value |
|---|---|
| Timeout for the first request ({{silent}}) | 10 seconds |
| Ping interval ({{keepalive}}) | 30 seconds |
| Closing a connection without Pong | after 60 seconds |
| Client: connection considered lost | after 75 seconds without any frame |
| Client that cannot see Pings: probing `get` ({{keepalive}}) | after 30 seconds without any frame; lost 45 seconds later |
| Reconnection delay | 1 second, doubling up to 60 seconds, with jitter |
| `get` default `limit` | 100 |
| Records per `get` when reading a files box | 4 |
| Subscriptions per connection | at least 1000 |
| Push endpoints per box ({{push-server}}) | 1000 |
| New push endpoints per box from one network address | 10 per hour |
| Retrying a `put` refused for quota or a disabled code ({{sending}}) | once an hour |
| Push `TTL` | 86400 seconds |
| Push `Topic` | `new` |
| Push `Urgency` | `high` |
| Secret path entropy | at least 128 bits |
| Default invite code quota | 1000 boxes, 53687091200 bytes (50 GiB) |
{: title="Recommended values"}

# Protocol Versions {#version-history}

| Version | Defined in | Adds |
|---|---|---|
| 1 | This document | Everything not listed below |
| 2 | This document | The message types `reply`, `quote` and `reaction` ({{replies}}) |
{: title="Protocol versions"}

# Design Notes

This appendix explains choices that are not obvious from the
specification.

* **One kind of object.** Accounts, chats and files are all boxes, so
  a server implements three storage commands, plus two for push
  notifications. The server does not know what a box holds.
* **A minimal server and no coordinator.** A server stores records,
  numbers them and deletes them; it guarantees nothing about delivery
  and does not coordinate a user's devices. Keeping devices in step,
  noticing lost records and recovering from failures is left to
  clients, which is why most rules of this document are client rules.
* **Two boxes per chat.** Reading the history of a chat does not
  download its files.
* **No acknowledgement command.** Records are kept until deleted, so
  the server has nothing to remove after delivery, and every device
  keeps its own cursor.
* **Replies carry a copy, not a reference.** A client can show a reply,
  a quote or a reaction from its own record alone, whether or not it
  holds the original. The cost is that every reaction to a long text
  stores that text again. The copy is one level deep, so a long
  exchange of replies does not grow, and a file's preview, up to 32
  kilobytes, is not copied.
* **Records travel as binary frames.** Base64 inside JSON would add a
  third to the size of every file.
* **The owner token** exists only so that a member of a group cannot
  delete it for everyone.
* **No federation.** Servers never talk to each other. Federation
  would copy every conversation to more servers and push operators
  into trusting each other. A chat lives on its creator's server and
  never moves; a user who leaves a server starts new chats elsewhere
  and keeps the old history on their devices and in exported files.
* **A self tag in group messages** lets every device of the author
  tell its own messages from forgeries written under its `from`. Its
  secret is random and kept in the blob, so that changing the master
  secret does not turn the author's earlier messages into forgeries.
* **Tag identifiers depend on the sender,** so that the tags two
  contacts write for each other cannot be matched by other members.
* **Entries stay in the blob.** A user who leaves a group or hides a
  direct chat and comes back writes under the same `from`; a new one
  would turn the user's own earlier messages into a stranger's, or
  into a third participant, and tags the user wrote for contacts would
  read as written by those contacts. At a few hundred bytes per entry,
  a blob holds thousands of chats.
* **A replaced direct chat stops being a contact** as soon as its
  replacement is in the blob, even before the other participant
  accepts the replacement: tags made with a secret that may have
  leaked prove nothing, so messages confirmed only by them lose their
  confirmation.
* **No comparison codes.** Keys are exchanged in person as a QR code
  or as text over a channel both users trust, and clients show how
  each key came ({{blob}}). A code that two users compare later would
  catch only a key replaced in transit by someone who relays messages
  between two chats, not a key that was copied, since both users
  would then hold the same key.
