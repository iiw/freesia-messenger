# freesia-cli

A console client of the Freesia messenger, written in Go from the
protocol draft alone ([spec/draft-buzanov-freesia.md](../../spec/draft-buzanov-freesia.md)).
It shares no code with the server or the PWA. Its only third-party
dependencies are `golang.org/x/crypto` (BLAKE2b, XChaCha20-Poly1305) and
`github.com/coder/websocket`.

The client is a set of commands, not a full-screen interface. Each
command loads the local state, connects to the servers it needs, does
its work and exits; `listen` stays connected.

## Build

Go 1.26.2 or newer (`go.mod`); an older Go downloads that toolchain, which needs the network.

```
cd clients/freesia-cli
go build -o freesia-cli .
```

## Local state

Everything lives in a home directory: `--home DIR`, else
`$FREESIA_HOME`, else `~/.freesia-cli`. The directory is created with
mode 0700 and its files with 0600. It is the client's alone: an existing
folder with other files in it is refused (a home has `lock` beside
`chats`, or an `account.json` with `format` or `master`). `signout` deletes in `chats`, `files` and
`imports` only the files this client names, and leaves anything else.

| File | Contents |
|---|---|
| `account.json` | The format of the home's files (`format`, now 2: a freesia-cli refuses a home of a newer format, since it would drop on its next save what it does not know), the master secret, the account server, the current blob, the account box cursor and generation, pending blob changes, the send queue, unfinished chat creations and file uploads, an unfinished change of the master secret (the new secret and every record written for it), what may be carried over after signing in with a new key, and the invitations declined |
| `chats/<id>.json` | One file per chat: its secret, cursor, generation, the name of its log and how many of the log's bytes count, read position, the number of the imported history attached to it as an archive, and for a chat deleted on the server the number of the imported history that keeps it (`archived`; -1 when it had no message to keep), the protocol version of the client that made it (`archived_by`) and the number of the one it replaced until that is deleted (`renewed`) |
| `chats/<id>.<n>.log` | The decrypted records of the chat's messages box, one JSON line each. A new record is appended; only the chat's `.json` file is written again. Format 1 kept them in the `.json` file: the first save moves them, and a home of format 2 is refused by an older freesia-cli |
| `files/<id>/` | Downloaded files, kept as a local copy |
| `imports/<n>.json` | Imported chat histories, as the files were imported (for a ZIP, its `history.json`), read only |
| `imports/<n>.files/<i>` | The files of imported history `n`: `i` is the index of the file message among the messages a reader keeps (after skipping invalid ones), sorted by `seq` |
| `lock` | Locked by the running command (`flock` on Unix, `LockFileEx` on Windows), so a second command on the same home fails while one runs, `listen` included; on other systems nothing is locked and the user must not run two commands at once |

A chat file that cannot be read (a disk fault, a hand edit) or holds no
chat is left as it is, with a warning on every command: that chat is
left out of the list, of sync and of the send queue (what waits for it,
files and a group's continuation included, stays queued), and the other
chats go on working; deleting an imported history is refused until then,
since the file may name it. It is not read again
from its server: only the file knows some of its state, such as a group
closed for a continuation, which read again would be open to the member
left out of it. Repair the file or restore it from a backup.

The home is a full local copy of the history (the one-failure rule of
the draft): a chat whose server is gone stays readable. The files hold
secrets in plain form; their protection is the device's (draft section
"What It Does Not Protect", "The device").

## Commands

`CHAT` is a number or id from `chats`, or an exact title, as the list
showed it last: a command finds the chat before it syncs, because a
sync may renumber the list (a creation finishing, a chat added on
another device) or rename a group.

Every command parses its arguments the same way: options may come
before or after the other arguments, `--` ends the options (`send Bob
-- -5 degrees`), and `COMMAND -h` prints the command's usage. An
unknown option or a wrong number of arguments is an error.

A name (`--name`, `name`) and a contact's title are at most 64
characters, a group's title at most 100, counted as the PWA counts
them (UTF-16 code units: an emoji is often two), so a name typed here
shows whole on the user's other devices.

Output follows one rule. The data a command is asked for (a key, a
list, messages) goes to stdout and nothing else does, so it can be
redirected. A command that only changes something prints one line to
stdout that says what it did, with "it waits for the next sync" when
some of it is still in the send queue or among the blob changes not
stored yet: a message queued is sent by the next sync, so it must not be
sent again. `send` fails when the message will never be sent: the chat
was deleted, or the server refused it. Warnings, notes and errors go to stderr, prefixed with
`freesia-cli:`; an error is one line, and the advice on what to do, if
any, follows it indented.

| Command | What it does |
|---|---|
| `create --server URL --invite CODE --name NAME (--key-out FILE \| --show-key)` | Create an account; the account key goes to a new file (0600) or to stdout. After a failed `create` or `signin` (a typo in the address, the code or the key) either can be run again on the same home |
| `signin` | Sign in with the account key text read from stdin; loads every chat and its history. On a home that stopped using its account (the master secret was changed elsewhere), it signs in to the account that continues it and keeps the history |
| `key` | Print the account key (with a warning on stderr); refused on a device that stopped using the account, whose key no longer works. After a mere refusal by the server the key is printed with a note: it may still work (`sync --retry`) |
| `signout --yes` | Sign out on this device: erase the home's copy of the account (the master secret, every chat's history, the downloaded files, the imported histories); servers are not contacted, so the user's other devices keep working. Without `--yes` it says what would be erased and what is still unsent; signing back in needs the account key |
| `version` | Print the version of freesia-cli (a whole number) and of the protocol; `--version` too |
| `name NEW` | Change your display name in the blob and tell every group you are in with a `hello`; in a direct chat only a new contact sees it, the others keep the name they gave you |
| `account status` | The account, a key change in progress, why the device stopped using the account box, what may be carried over |
| `account invite CODE` | Change the invite code that new chats and groups are created with (the blob's `invite`), for example to a new code from the operator; existing boxes stay on their code. Creations that were refused are tried again with the new code |
| `account change-key [--invite CODE] (--key-out FILE \| --show-key) [--no-other-key]` | Change the master secret after a leak, or continue an interrupted change; prints the checklist below when done |
| `account change-key --cancel` | Drop a change that has not closed the old account box: the new box is deleted, the new secret forgotten. If the connection goes meanwhile, the next `sync` finishes the cancelling. Should the old box turn out to be closed already (only the answer was lost), the change is finished instead, with a warning |
| `account move --invite CODE (--key-out FILE \| --show-key) [--no-other-key]` | Move the account to a new account box with a new invite code, when the code of the account box is disabled |
| `account restore --no-other-key [--invite CODE] (--key-out FILE \| --show-key)` | Create a new account box from this device's copy of the blob, when the old box is gone and no device has a newer key |
| `account carry-over [--yes \| --discard]` | After signing in with a new key: show, add or drop the blob changes this device kept and the entries the new blob lacks |
| `account checklist` | After a leak: every direct chat to replace or hide, every group to recreate |
| `sync [--retry]` | Catch up every chat, send the queue, store pending blob changes, finish interrupted steps; `--retry` also contacts servers that stopped accepting this client, and takes back an account that stopped because its server refused it (the server may only have been unwell). Messages held for the chat creator's invite code or for space are tried again by every command that connects |
| `chats [--all]` | List chats: number, id, kind, title, unread count, how the key was exchanged, hidden/left/replaced/deleted. A chat deleted on the server is left out once its history is kept as an imported history, or once it proved to have no message to keep; `--all` lists it too, marked `deleted, history in imported N` or `deleted, no history to keep` |
| `read CHAT [--all]` | Sync, then print new messages (or the whole history, after the archive attached to the chat) with authors, confirmation status in groups and warnings; for a deleted chat kept as an imported history, one line naming it |
| `send CHAT TEXT...` | Send a text message. If somebody deletes the chat while a message still waits, a warning prints its text |
| `send-reply CHAT MSG TEXT...` | Answer a text, a file, a reply or a quote. MSG is the number that `read` prints, without its `#` (a shell takes `#5` for a comment); the line printed names the message answered |
| `send-quote CHAT MSG --fragment FRAGMENT TEXT...` | Answer a part of a text. FRAGMENT is copied exactly from the message, capital letters and spaces included, but without what `read` adds: the four spaces before a further line, and a space in place of a tab. The line printed shows what was quoted |
| `send-reaction CHAT MSG EMOJI [--remove]` | Put exactly one emoji on a message, or take it back. An emoji already there is not sent again. With no such emoji of yours on the message, `--remove` fails and lists those you have there |
| `listen` | Print the others' unread messages, then stay connected with live subscriptions and print messages as they arrive, reconnecting with growing delays (a lost connection and its return are each said once on stderr); what is printed counts as read. It holds the home's lock, so other commands on that home fail while it runs: to write while listening, sign a second home in as another device (`--home` and `signin`) |
| `contact new --title T [--via text\|scan]` | Create a direct chat and print its key text to stdout |
| `contact add [--title T] [--via text\|scan] [--replace\|--no-replace]` | Join a direct chat from key text on stdin; without `--title`, the other side's name is used |
| `contact key CHAT [--via text\|scan]` | Print the key of a direct chat again, only while the other side has not joined (the chat is read first); `--via text` records in the blob that the key was given as text |
| `contact replace CHAT [--title T] [--via ...]` | Create a chat that replaces CHAT (after a leak) and print its key |
| `contact rename CHAT TITLE...` | Change the name you gave a contact: the `title` of the direct chat's entry in the blob, which only your devices see; a hidden chat can be renamed too |
| `hide CHAT` | Hide a direct chat (`left` in the blob) |
| `delete CHAT --yes` | Read the chat, then delete the files box and then the messages box on the server; only the owner deletes a group. The chat's history is kept as an imported history (below). Nothing is deleted or recorded if the chat's server cannot be reached; a deletion interrupted once it began is finished by the next `sync` |
| `cancel CHAT` | Drop a chat or group whose creation has not finished (for example refused for quota) and delete the boxes it created |
| `search TEXT... [--chat CHAT] [--all]` | Search the texts and file names of the messages on this device, case-insensitively, in every chat or in CHAT; prints each match as `read` does, with the chat's title first, oldest first. Of more than 50 matches it prints how many there are and the newest 50; `--all` prints every one. It does not connect to a server |
| `export CHAT FILE [--files]` | Write the history of a chat to a new file (0600) as plaintext JSON in the history format shared with the PWA (below), with a warning; `--files` writes a ZIP with the files that are in the local copy (`file get-all` downloads them first) |
| `import FILE` | Keep a copy of a history file (JSON or ZIP) exported by either client in the home, with the files a ZIP holds; it is never written to any box |
| `imported [N]` | List imported histories, or print history N; a file message shows where its file is kept, or that it is not in the archive |
| `imported N --delete --yes` | Delete imported history N and its files from this home; an archive that named it is detached, and a deleted chat it kept stays out of `chats` (`--all` shows it as having no history to keep) |
| `attach CHAT N` | Attach imported history N to CHAT as an archive: `read CHAT --all` prints it, between markers, above the chat's first message. One archive per chat (attaching another replaces it); the attachment is kept on this device only, never in a box or the blob |
| `attach CHAT --from OLD` | Keep the history of chat OLD as an imported history, with its downloaded files, and attach it to CHAT: after a direct chat was replaced, the old chat's history above the new one (plan 3.8). `contact add --replace` suggests this command when the chat it joined replaces one |
| `detach CHAT` | Remove the archive attached to CHAT; the imported history stays |
| `file send CHAT PATH` | Send a file in parts of 1000000 bytes, then its file message. A file whose parts are not all uploaded when you leave the group or hide the chat is not sent, and a warning names it |
| `file get CHAT MSG OUT` | Download a file (MSG is the number printed by `read`, without its `#`, or a prefix of the message or file id), check its length and hash, and save it to the new file OUT (0600; an existing file is refused); if OUT is a folder, the file is saved there under the name in its file message, sanitised. A file downloaded before is taken from the local copy in `files/`. A download that loses its connection keeps the parts it has (`<file>.part`, with how far it got in `<file>.part.json`); the next `file get` or `get-all` asks the server only for the rest and says how many parts were already there |
| `file get-all CHAT` | Download every file of the chat that is not in the local copy (`files/`) into it, newest first, with the checks of `file get`; prints a line per file and a summary, reports a file that fails and goes on with the others |
| `file free CHAT --yes` | Delete every record of the chat's files box |
| `file local [CHAT] [--delete]` | How many downloaded files each chat has in the local copy (`files/`) and the space they take; `--delete` removes from this home those the server still has: `file get` or `get-all` downloads them again. A file the server no longer has stays, since no other copy may exist (the files box may have been created again since: its first record is then newer than the message), nor does one stored before the server was restored from a backup; without a connection nothing is removed. The files of a chat deleted on the server whose history is not kept yet are refused, since they are the only copy |
| `group create TITLE` | Create a group |
| `group invite GROUP CONTACT` | Write an invitation to the direct chat with CONTACT; refused for a chat that was replaced |
| `group key GROUP` | Print the group key (to show in person) |
| `group join` | Join a group from its key text on stdin |
| `group invitations` | List invitations received in direct chats from the contact; one written by a third participant of the chat is not listed |
| `group accept ID [--from CONTACT]` | Join the group of an invitation. Invitations to one group that name different servers, or that continue different groups (`replaces`), are refused without `--from`, the contact whose invitation to take: whoever knows the group's key can send one, a group joined at the wrong server cannot be joined at the right one later, and an invitation that continues a group closes that group. An invitation that arrives with other terms while the command runs is not taken; the command says so. An invitation to a group of the account that names another server is not listed |
| `group decline ID` | Decline every listed invitation to that group, whoever sent it: on this device only, nobody is told; `group invitations` stops listing them and `group accept` no longer finds them. A new invitation is listed again |
| `group rename GROUP TITLE...` | Rename a group for everyone: writes a `meta` message. Any member may; not a group left, deleted or continued by another |
| `group leave GROUP` | Leave a group (`left` in the blob first, then `leave`) |
| `group members GROUP` | List members, their names, how each is bound to your contacts, and their ids |
| `group recreate GROUP [--exclude MEMBER]... [--title T] [--into GROUP2]` | Create a group that continues GROUP and invite every remaining member who is a contact, with `replaces` and `exclude`; MEMBER is an id from `group members`, a name or a contact's title; `--into` uses an existing group of yours (when the creation did not finish at once). If the command is interrupted or the server cannot be reached, the next sync finishes it: the new group is created, GROUP closed and the invitations sent; `cancel` of the new group drops it. GROUP is read only on this device from then on; messages and files that still waited for it are not sent, and a warning names them |
| `group forward ID [--to CONTACT]...` | After joining a continuation: forward the invitation unchanged to contacts who are confirmed members of the old group, except those tagged on an excluded member's messages and those who joined already |

### Replies, quotes and reactions

`read` and `listen` print the message an answer refers to, by its number
and its author, with the beginning of its text:

```
#12 2025-12-03 08:20 Alice: Dinner at 7. Shall I buy bread?
  reactions: 👍 Bob, Carol (not confirmed); ❤️ Bob
#13 2025-12-03 08:21 Bob, in reply to #12 Alice "Dinner at 7. Shall I buy bread?": see you
#14 2025-12-03 08:21 Bob, quoting #12 Alice "Shall I buy bread?": yes, please
#15 2025-12-03 08:22 Bob put 👍 on #12 Alice "Dinner at 7. Shall I buy bread?"
#16 2025-12-03 08:23 Bob took back 🎉 from #12 Alice "Dinner at 7. Shall I buy bread?"
```

The line `reactions:` is printed by `read --all`: the emoji that stand
after everything read, at most ten, with at most ten names each. It
begins with two spaces, the further lines of a text with four, so a text
cannot imitate it; a warning about a message begins with two spaces and
`!` for the same reason. An imported or attached history has no such
line, only the lines of who put and took back what. Names and titles are
chosen by others, and must not pass for other parts of a line: one with
a comma, a colon, a bracket or another sign that means something there
is printed in quotation marks, as `"Alice (you)"` for a member who calls
themselves so, and so is a reaction whose text is no emoji this client
knows.

An answer carries a copy of the message it refers to. When that message
is not on this device, the copy is printed as far as a text is (32768
characters), beside the fragment of a quote, followed by `(that message
is not here)`: it is what the author of the answer says was written, and
nothing confirms it. In a group, a reaction that comes with a warning (a
forgery, or a sender several contacts wrote as) changes nothing, and
only the warning is printed.

An answer cannot be sent to a message so long that its copy leaves no
room in a record (1 MiB). The emoji known are those of Unicode Emoji
18.0; a newer one is shown when it arrives, and `--remove` takes it back,
but it cannot be put.

Reactions, also those taken back, count as unread. `search` looks into
the text of a reply or a quote, not into the copy it carries, and leaves
reactions out. Answers that arrived while version 1 ran on this home,
which showed replies as messages of a newer version and nothing for
reactions, count as read if it had read the chat: `read CHAT --all`
prints them.

Unread counts leave out `hello` and `leave` (joins, name changes,
leaves), also when a warning shows them. `chats` marks a chat with an
archive attached.

### History files

`export` writes, and `import` reads, the history format both Freesia
clients share (`"format": "freesia-history"`, `"version": 1`), so a
history exported by the PWA opens here and the other way round. It is
the clients' own format, not part of the protocol:

```json
{
 "format": "freesia-history",
 "version": 1,
 "exported": 1765000000000,
 "title": "Alice",
 "kind": "direct",
 "messages": [
  {"seq": 3, "ts": 1765000000000, "server_ts": 1765000000123, "author": "Alice", "type": "text", "text": "hi"}
 ]
}
```

`exported` is in unix milliseconds; `deleted: true` marks a chat
deleted on its server. `messages` are in `seq` order: the messages the
client shows (`text`, `file` with `name`, `mime` and `size` but not the
file, `invite` with the group's `title`) and the events `hello` (with
the `name` announced), `leave` and `meta` (with the new `title`);
invalid records, unknown types and messages not shown are left out.
A `reply`, a `quote` and a `reaction` have their own `text` (a reaction's
is the emoji) and an `original` with the `ts` and the `author` of the
message referred to and its `text`, or a file's `name` and `size`; `own`
if the user wrote it, and its `seq` if it is in this chat. A quote also
has its `fragment`, a reaction `"on": true` unless it takes the emoji back.
`author` is the author's name without decorations such as "(you)", or
empty; `own` marks the user's own messages; in a group, `confirmed`
marks an author whose authorship is confirmed. `warning` is one of
`third-participant`, `forgery`, `forgery-own-name` and `contested`; an
unknown code is shown as a warning. A reader ignores unknown members,
refuses another format or version, a file over 256 MiB, and messages
that are not a list, and skips a message whose `seq`, `ts` or
`server_ts` is not a non-negative integer (the times at most
8640000000000000, the last date JavaScript can hold), whose `type` is not a
string, a `text` without a string `text`, or a `file` without a `file`
object with a string `name` and an integer `size`. A `reply`, `quote` or
`reaction` is skipped without a string `text` or a valid `original`, a
`quote` also without a string `fragment`; an `original` whose `seq` is
no such integer counts as not in the chat. Every string is untrusted and printed as plain text.

`export --files` writes a ZIP instead. Its entry `history.json` is the
history file above, except that a file message whose file is in the
ZIP has `path` in its `file` object (after `size`): the name of the
entry that holds the file, `files/<seq>-<name>` with the name made
safe as `file get` does. Only files whose local copy matches the
message's size and hash are written, stored without compression, after
`history.json` in `seq` order. `import` takes a file that starts with
`PK\x03\x04` for a ZIP. It reads the first entry named exactly
`history.json` (at most 256 MiB uncompressed, checked before it is
read; stored or deflated) and refuses a ZIP without one. A file
message's file is taken from the first entry its `path` names, only if
that entry's size is the message's `size` and it reads whole with a
matching CRC-32 (computed by the reader, so a CRC-32 field of 0 is
checked too, for `history.json` as well); otherwise the message is
kept without its file. An entry serves only the first message, in the
order of the messages kept, whose `path` names it: later messages
naming it get no file, so the files kept take no more room than the
ZIP. A `path` that is not a string counts as none. A ZIP is imported
only from a file; a plain history file may come from a pipe. `path` is only looked up
among the entries, never used as a path on this device; entries no
message names are ignored.

### Deleted chats

When a chat is deleted on the server (by `delete`, or found deleted
during a sync), this device keeps the history it has as an imported
history: what `export --files` writes, with `deleted: true`, stored as
`imports/<n>.json` with the downloaded files moved to
`imports/<n>.files/` (linked where the file system can, else copied,
then removed from `files/`). If a file cannot be moved or the state
cannot be saved, nothing is kept and it is tried again on the next sync.
A chat that is not in the account, as after a join that was cut off,
waits until it is. The deletion's output or warning names `n`; chats
deleted before this was done are kept on the next sync. The chat then
leaves `chats` (`chats --all` lists it) and `read` points to `imported
n`. The chat's records stay in its files in `chats/` until `imported n
--delete --yes`, which erases the messages there too and leaves only who
joined, left or invited whom: groups still use that, for example to
confirm a contact.

A freesia-cli of version 1 did not know replies, quotes and reactions and
left them out of the histories it kept. They are added on the next sync,
once: the rest of the history and its files stay as they were, but it
gets a new number, which a warning tells. A history kept by `attach
--from` stays without them; the same command again makes a new one.

### Changing the master secret

`account change-key` follows the five steps of the draft: the new
secret and every record written are kept in `account.json` until the
old box is deleted, so an interrupted change is finished by a later
`account change-key` (steps 2 and 3) or by any `sync` (steps 4 and 5).
The new key is written as text, to a new file or to stdout, as
`create` does. Changes other devices make meanwhile are carried over
to the new box; a closing blob that keeps conflicting, or that the
server refuses with `invite` or `limit`, is skipped and the old box is
deleted. If another device closes the old box first, this device
deletes its new box and stops. If the old box disappears before this
device closes it, the command asks whether another device made a new
key (`--cancel` or `--no-other-key`).

A device that finds the account box closed, deleted or created again
stops using it and asks for the current key. `signin` then keeps the
home's history; the blob changes the device could not store, and the
entries of its last blob that the new blob lacks, are shown and added
only with `account carry-over --yes`, and only to an account that
continues the old one (an entry with the same secret and `me`).
Another account is refused: use a new `--home` for it.

Example with two homes on one machine:

```
freesia-cli --home /tmp/a create --server "$FREESIA_SERVER" --invite "$FREESIA_INVITE" --name Alice --key-out /tmp/a.key
freesia-cli --home /tmp/b create --server "$FREESIA_SERVER" --invite "$FREESIA_INVITE" --name Bob --key-out /tmp/b.key
freesia-cli --home /tmp/a contact new --title Bob > /tmp/chat.key
freesia-cli --home /tmp/b contact add < /tmp/chat.key
freesia-cli --home /tmp/a send 1 "Hello Bob"
freesia-cli --home /tmp/b read 1
```

## What is implemented

- Derivation, records, padding, strict I-JSON parsing (duplicates, lone
  surrogates, noncharacters, depth over 32), protocol integers, strict
  base64url, canonical compact writing in the draft's member order.
- The transport: binary and text frames, `v` on the first request,
  `hi`, request numbers, subscriptions, `gone`, protocol errors that
  close the connection, `limit` with `retry`, HTTP 429 on connect, the
  first request naming the box most likely to exist and trying the
  others when a server that accepted the client closes before `hi`.
- Servers of others: an answer with more records than asked for, of
  another box or out of order, and new records piling up past 64 MiB,
  end the connection; a `retry` over a minute is not waited for. Each
  foreign server gets a time budget per command (a minute of waiting,
  ten of reading; a quarter of that for an hour once it used it up),
  after the user's own server, so that a server that keeps the client
  waiting delays only its own chats, to the next sync. The next command
  goes on with the chat where the time ran out, and a chat whose answer
  did not fit in that time asks for fewer records until answers come
  quickly again.
- Keepalive: Ping frames are observed; `listen` takes a connection with
  nothing for 75 seconds for lost and reconnects from 1 second doubling
  to 60 seconds with jitter.
- Receiving: cursor and generation per box, processing in `seq` order,
  gaps kept aside and filled with `get`, deleted records, raising the
  cursor to `end.head`, generation changes and `notfound`/`gone` taken
  for deletions, a jump of more than 2^31 taken for lost records (the
  account box is read again from 0).
- The send queue: records resent after reconnecting, a record that
  arrives with the bytes of a queued one taken as stored, every error
  code of section "Sending" (hourly retry for quota and disabled codes).
- The blob: current blob by `rev` and `seq`, old versions ignored,
  updates with `expect`, conflict and reapply, own record detection,
  deleting older versions, unknown members and entries carried over,
  entries never removed, lost entries added back, `moved` and other
  reasons to stop using the account.
- Direct chats: creation (hello, files placeholder, entry, key),
  joining, existing and `left` entries, `replaces` (asks the user),
  hiding, deletion, the third-participant warning, `via`, the missing
  `hello` written again.
- Files: parts, `skip`, generation and lost-record restarts, the files
  box created again by a participant whose account is on the chat's
  server (the owner in a group), downloading in batches of 4, hash and
  length checks, name sanitising.
- Changing the master secret, moving the account to a new invite
  code, creating a new account box from the local copy, the other
  devices' side with carried-over changes and entries, and the
  checklist after a leak.
- Recreating a group without members (`replaces`, `exclude`), the
  continuation shown with the old group and the excluded members under
  the names the user knows, and forwarding it.
- Cancelling a chat creation that the server refuses for quota or an
  invalid code.
- History export to a plaintext file in the format shared with the PWA,
  with the downloaded files in a ZIP if asked, read-only import, an
  imported history attached to a chat as its archive, and the history
  of a chat deleted on the server kept as an imported history.
- Replies, quotes and reactions: the copy of the original, finding the
  original by its copy, the reactions that stand on a message, and those
  that wait in the send queue.
- Search of the messages on this device, renaming a group with `meta`,
  declining invitations, and downloading every file of a chat.
- Groups: creation with owner token, invitations, joining by key,
  leaving and rejoining under the same `me`, whom to tag (self tag,
  confirmed contacts, every contact on `hello`/`leave` and after a new
  contact, left unreplaced chats on `hello`/`leave`, dropping
  unconfirmed contacts' tags when too long), checking tags with firm,
  provisional and contested bindings and forgeries, member list rules,
  look-alike names (an approximation of UTS #39 skeletons), the missing
  `hello`/`leave` written after reading the account box again.

## What is not implemented

- Push notifications (`push`, `here`): a console client has no push
  subscription.
- QR codes: keys are text; `--via scan` records that the key was shown
  in person by other means. The account key of a master secret change
  is text too.
- Moving the account to another server: a new account box is always
  on the account's server.

## Tests

Unit tests, including every vector of
[spec/test-vectors.json](../../spec/test-vectors.json) and engine tests
against an in-memory server (`internal/fakeserver`):

```
go test ./...
```

Integration tests against a real server run when `FREESIA_SERVER` and
`FREESIA_INVITE` are set, for example from `server/scripts/dev.sh`:

```
sh ../../server/scripts/dev.sh --env /tmp/freesia.env &
set -a; . /tmp/freesia.env; set +a
go test -count=1 ./internal/integration/
```

The tests of the master secret change and the account move also need
`FREESIA_ADMIN_URL` and `FREESIA_ADMIN_TOKEN`: they make invite codes
through the admin API, disable one, and delete them, with their boxes,
at the end.

The server's per-address rate limits apply to these tests; the client
waits as the server asks (`limit` with `retry`, HTTP 429). The test
helper in `internal/integration/logdialer_test.go` logs every refused
request. `tools/interop/` in the repository root checks this client
against the PWA's protocol core.
