# Freesia PWA: protocol core

Plain ES modules, no build step. They load in a browser with
`<script type="module">` under the client's Content Security Policy
(`script-src 'self' 'wasm-unsafe-eval'`) and in Node 24 for the tests. The only
third-party code is libsodium in [`../vendor/libsodium/`](../vendor/libsodium/README.md).

The core never builds HTML. Every text it returns (names, titles, messages,
file names, warnings) is a plain string from an untrusted source: put it into
the page with `textContent`, never with `innerHTML`.

## Modules

| File | Purpose |
|---|---|
| `client.js` | The facade for the UI: `Client` |
| `json.js` | Strict I-JSON parser and compact writer, base64url, byte helpers |
| `crypto.js` | Derivation, box keys, records, padding, authorship tags, file hash, invite codes |
| `keys.js` | Server addresses and key texts (`freesia:` keys) |
| `wire.js` | One WebSocket connection: frames, requests, first request, keepalive, backoff |
| `box.js` | Following boxes: cursors, generations, gaps, lost records, resending puts |
| `account.js` | The account: following its box, queued blob changes, revisions, conflicts |
| `blob.js` | The blob's format: checking it and its entries, applying changes, comparing two blobs |
| `master.js` | Changing the master secret: a new account box, closing and deleting the old one; `FollowUp`: switching to the new account, chats to add back or to replace |
| `messages.js` | Message format: types, bodies, file and invite members, what a message shows and previews |
| `chats.js` | Direct chats and groups: receiving, outbox, joining, leaving, deleting, sending replies, quotes and reactions |
| `answers.js` | Replies, quotes and reactions: the message each refers to, the reactions that stand on a message |
| `emoji.js` | The emoji of the Unicode standard by group, and the fully-qualified form of a text that is exactly one emoji |
| `avatar.js` | Avatars: a person, or three for a group, drawn as an SVG string from a 32-byte seed; `avatarSeed()` derives the seed from a chat's secret, `chatPicture()` and `memberPicture()` draw a chat's and a member's picture |
| `invitations.js` | Group invitations: sending, pending, accepting, forwarding; recreating a group |
| `groups.js` | Group authorship: tags, bindings, members, look-alike names |
| `files.js` | Files: parts, upload, download, verification; `MemoryFileStore` |
| `autodownload.js` | Automatic downloads: the queue of files this device does not have yet |
| `archives.js` | Chat history files and archives: export (a ZIP with the files when asked), the reader of the shared format, read-only archives on this device, deleted chats kept as archives, attaching one to a chat |
| `zip.js` | ZIP files of exports with their files: a writer of stored entries, a reader of stored and deflated ones, ZIP64, CRC-32 |
| `db.js` | Storage: `IDBStorage` (IndexedDB) and `MemoryStorage` |

## Opening a client

```js
import { Client } from './js/client.js';
import { IDBStorage } from './js/db.js';

const client = await Client.open({
  storage: await IDBStorage.open('freesia'),
  fileStore,            // see "File store" below
  // WebSocket, clock, timing, log: optional, for tests; timing.answerWait
  // (10000 ms) is how long setName, renameContact and newContact wait offline
});
client.on('message', ({ chatId, message }) => { /* ... */ });
if (!client.signedIn) {
  // either
  await client.createAccount({ server: 'wss://example.org/<secret path>', invite: code, name: 'Alice' });
  // or
  await client.signIn(accountKeyText);
}
```

After `createAccount` the UI must make the user save `client.accountKeyText()`:
show it masked, with a Copy button. There is no passphrase.

Errors thrown by the facade carry `code`. `createAccount`: `refused` (the
server did not accept the address or the invite code), `unreachable`,
`invite`, `limit`. `signIn` and `addContact`: `invalid`, `newer-version`
(a key kind this version does not know), `address`.

The rule for failures, kept across the core (the top comment of
`client.js` has the details): a call that cannot do what was asked throws
an error with `code`; an outcome the caller is expected to handle comes
back as a value (`{ok: true}` or `{err: code}` from blob changes, which
stay queued after a transient error; the server's final frame from
`setPush` and `here`; `{status}` from `downloadFile`); work in the
background reports through the `warning` and `error` events.

`client.js` also re-exports the few helpers the interface needs, so that
the interface imports the core only through it: `safeFileName`,
`sniffMedia`, `normaliseInvite`, `isValidAddress`, `unb64u`, `PART_SIZE`,
`MAX_TITLE`, `MAX_GROUP_TITLE`, `qualify`, `emojiGroups`.

## Facade

Account and connection:

| Method | Returns |
|---|---|
| `createAccount({server, invite, name})` | `{keyText}` |
| `signIn(keyText)` | |
| `accountKeyText()` | the master key text |
| `profile()` | `{name, server, invite}` |
| `setName(name)`, `setInvite(code)` | `{ok: true}` or `{err: code}`; a new name is also told to every group the user is in, with a `hello`, and to no direct chat (there the other person sees the name they gave the chat); with `invite` the account box's code is disabled (see `changeMaster`). `setName`: Offline, after `timing.answerWait` (10 s), it answers `queued` and the work goes on by itself, done once the account's server can be reached; what fails then is the warning `not-done` (returned as `{err: 'queued'}`) |
| `status()` | `{[server]: 'idle' or 'connecting' or 'open' or 'waiting' or 'refused'}` |
| `offline()` | whether the account's own server cannot be reached now; a contact's server being down does not count |
| `retryServer(server)` | tries a refused server again |
| `wake()` | the network is back or the app is on screen again: a lost connection is tried again within about a second, not after the whole delay |
| `pause()` | drops the connections (app in the background); they reopen when needed |
| `accountState()` | `{stopped, inviteRefused, masterLeaked, masterChange, restore, leakChecklist}` |
| `retryAccount()` | follows the account box again after the server refused this device |
| `signOut()` | erases everything on this device |
| `close()` | stops without erasing |

Changing the master secret (draft "Changing the Master Secret"):

| Method | Returns |
|---|---|
| `changeMaster({reason, invite, leaked})` | the change's view; `reason`: `leak`, `invite` (the account box's code is disabled; `invite` required) or `recreate` (only for a stopped account) |
| `masterChange()` | `{reason, phase, keyText, invite, error}` or null |
| `confirmMasterSaved()` | the view, or null once the change is finished |
| `answerMasterChange(anotherDevice)` | after phase `ask`: the view, or null |
| `retryMasterChange()` | runs a waiting step again now |
| `cancelMasterChange()` | gives the change up before the old box is closed |
| `continueAccount(keyText, {other})` | `{continues, restore}` or `{continues: false, signedIn}`; a change of the key waiting on this device is given up once the key proves right, or goes on if it is the key that change made: `{continues: false, ask: true}` then means that the user must say whether another device made a new key (`answerMasterChange`) |
| `restoreOffer()` | `[{secret, kind, title, left}]`: old entries the new blob lacks |
| `restoreEntries(secrets)`, `dismissRestore()` | adds the chosen entries back, unchanged; ends the offer |
| `leakChecklist()` | `{deleted, direct, groups}` with `{chatId, title, state, done, archive}`, or null |
| `dismissLeakChecklist()` | |

A change goes through these phases, kept in storage so that it goes on after
a reload: `copy` (the blob is written to the new account box), `save` (show
`keyText` with `keyPanel` until the user has saved it, then call
`confirmMasterSaved()`), `close` (the old box gets a blob with `moved`), `ask`
(the old box was not found: ask whether another device made a new key) and
`delete`. `error` names what a waiting step waits for (for example `lost`); it
goes on after reconnecting. `changeMaster` throws `invite` or `limit` when the
new box could not be created: nothing changed. Until the old box is closed,
the old key stays in use.

A device whose account box was closed (`moved`), deleted (`gone`), created
again (`recreated`) or refused (`refused`) stops: the `account` event carries
that state, `signedIn` becomes false and `accountState().stopped` says why.
Ask for the current account key and call `continueAccount`: when the new
account continues the old one (its blob lists a chat with the same `secret` and
`me`), the device keeps its chats and its unstored changes, and
`restoreOffer()` lists old entries to add back only if the user agrees.
Otherwise it returns `{continues: false}` and changes nothing; with
`{other: true}` it erases the device and signs in to that account. When the
user has no newer key, `changeMaster({reason: 'recreate', invite})` makes a new
account box from the device's copy (ask first whether another device made a
new key). After a change because of a leak, `leakChecklist()` lists the chats
made before it: replace or hide each direct chat, recreate each group. After
a new account box made because the old one was deleted with its invite code
(`deleted: true`), it lists only the chats deleted with it and the groups the
user owns, each with the `archive` that keeps its history; a second change
before the list is dismissed widens it.

Chats:

| Method | Returns |
|---|---|
| `listChats()` | chat views, most recent first |
| `getChat(chatId)` | a chat view |
| `messages(chatId, {before, after, limit})` | message views, oldest first; without `before` and `after`, queued messages and files being uploaded last |
| `message(chatId, seq)` | one message view, or null |
| `markRead(chatId)` | |
| `newContact({title, via, replaces, archive})` | `{chatId, keyText}`: give `keyText` to the other person; `replaces`: the direct chat this one replaces (refused with `replacing` while another chat that replaces it waits on this device; until then the old chat's view has `replaced`); `archive`: an archive to attach to the new chat (the history of the replaced one). Offline, after `timing.answerWait` (10 s), it answers `queued` and the work goes on by itself, done once the account's server can be reached; what fails then is the warning `not-done` (thrown; the error's `chatId` is the new chat, already in `listChats()` with `pending`, its archive attached; `chatKeyText` gives its key once it is made) |
| `inspectKey(keyText)` | `{kind, server, title, existing, replaces, refused}` before adding |
| `addContact({keyText, title, via, acceptReplace})` | `{chatId}`; also joins a group from a group key. Offline, after `timing.answerWait` (10 s), it answers `queued` and the work goes on by itself, done once the server can be reached; what fails then for good is the warning `not-done`. The key is kept with the chat's record (`joinArgs`) until the account lists the chat, so it is added at the next start if the app is closed meanwhile; not after `refused`, `notfound` or `unreachable`, which are thrown |
| `chatKeyText(chatId)` | the key while the other side has not written yet, else null; throws `pending` for a chat not made yet and `deleted` for one the server refused or deleted |
| `send(chatId, text)` | the message id (string) |
| `answer(chatId, id, text, {fragment})` | the id of a reply to message `id`, or with `fragment`, a part of that message's text, of a quote. The message may still wait in the send queue: the answer goes after it. Throws `noanswer` (a message of another type, or one that failed), `fragment` (not in the text), `copylong` (no record has room for the copy of the message) |
| `react(chatId, id, emoji, on)` | puts an emoji on message `id`, or takes the user's own back with `on` false; the id of the queued reaction, or null when nothing changes. Throws `noanswer`, and `notemoji` for a text that is not exactly one emoji |
| `sendFile(chatId, {data, name, mime, thumb})` | `{fileId}` |
| `downloadFile(chatId, seq)` | `{status: 'complete' or 'missing' or 'damaged', key}`; joins a download of the same file already running; throws a transient code (`lost`, `unreachable`, ...) when the server cannot be reached: the message gets no status, and the parts already downloaded stay, so the next call goes on from them |
| `setAutoDownload(on)` | turns automatic downloads on or off on this device (see below); off by default in the core |
| `readFile(key, offset, length)` | `Uint8Array` |
| `fileBlob(key)` | `Blob` read from disk as it is used, to show, save or share a file |
| `freeFileSpace(chatId)` | deletes this device's copies of the chat's downloaded files and marks them `freed`; nothing on the server. Copies the server no longer holds stay: returns how many. Throws a transient code, with nothing deleted, when the server cannot be asked. The server still has a file only if its numbers lie in the files box and the box's first record is not newer than the message (a box created again reuses numbers), and not if the box's numbers jump after the file: a server restored from a backup may have lost it |
| `downloadState(file)` (the `file` of a message view) | `{running, done, total}` in parts for a download running now or the parts an interrupted one kept; null if neither (the feed shows "12 MB of 95.4 MB" from it) |
| `downloadAllFiles(chatId)` | downloads, one at a time, every file of the chat not on this device, freed ones included (not missing or damaged); returns how many; the first error stops it |
| `deleteServerFiles(chatId)` | deletes the chat's files on the server for every participant (groups: owner only); ask first. Parts of this device's running uploads are sent again |
| `renameContact(chatId, title)` | renames a direct chat: the entry's `title` in the blob, trimmed, 1 to `MAX_TITLE` (64) UTF-16 code units; seen only on the user's own devices; throws `notdirect`, `pending`, `empty`, `toolong`, or the code of a blob change that could not be stored (it stays queued after a transient one). Offline, after `timing.answerWait` (10 s), it answers `queued` and the work goes on by itself, done once the account's server can be reached; what fails then is the warning `not-done` (thrown) |
| `hide(chatId)`, `leave(chatId)` | Offline, after `timing.answerWait` (10 s), it answers `queued` and the work goes on by itself, done once the server can be reached; what fails then for good is the warning `not-done` |
| `deleteChat(chatId)` | `{filesRemain, archive}`: `archive` is the id of the archive the chat's history became, or null. Throws a transient code, with nothing deleted or recorded, when the server cannot be reached for about 10 s. A deletion that fails between the two boxes is finished the next time the server can be reached. A chat still being made (`pending`) is deleted with the boxes it made: offline, after `timing.answerWait` (10 s), that answers `queued` and is done once the server can be reached |
| `cancelPending(chatId)` | cancels a chat whose creation has not finished |
| `discardQueued(id)` | drops a queued message, or a file upload, that failed |
| `contacts()` | direct chats that are neither hidden nor replaced |
| `search(query, {limit, chatId, after})` | `{total, messages}`: every match counted in `total`, at most `limit` (200) message views in `messages`, newest first (the server's time, then chat and number); in one chat with `chatId`; with `after`, a message of the page before, the page goes on past it |

Groups:

| Method | Returns |
|---|---|
| `createGroup(title)` | `{chatId}`. Offline, after `timing.answerWait` (10 s), it answers `queued` and the work goes on by itself, done once the server can be reached; what fails then for good is the warning `not-done`; the error's `chatId` is the new group, in `listChats()` with `pending` |
| `renameGroup(chatId, title)` | |
| `inviteToGroup(groupId, contactChatId)` | sends an invitation into a direct chat; throws `replaced` for a chat that was replaced |
| `groupKeyText(groupId)` | the group key |
| `members(groupId)` | `{members: [{from, name, own, contacts, contested}], confirmedContacts, lookAlike, title}` |
| `avatar(chatId)` | the chat's picture, an SVG string from `js/avatar.js`: a person for a direct chat, three people for a group; the same on both sides (from the chat's secret) |
| `memberAvatar(groupId, from)` | a group member's small picture, an SVG string; the same for every member of the group, another in another group |
| `pendingInvitations()` | invitations received from the contact (not from a third participant of the chat) and not answered, one per group: `{id, ids, from: [{chatId, title}], fromChat, title, server, rejoin, replaces, exclude}`; a group several contacts invited the user to has every invitation in `ids` and every inviting chat in `from`; `id` is the one to accept (one that continues a group, else the newest) |
| `acceptInvitation(id)`, `declineInvitation(id or ids)` | joining with one invitation answers the others (the group is joined); declining takes one id or a whole entry's `ids`. `acceptInvitation`: offline, after `timing.answerWait` (10 s), it answers `queued` and the group is joined once its server can be reached; what fails then for good is the warning `not-done` |
| `recreateGroup(groupId, {exclude})` | a new group that replaces this one; the old one is read only at once, and if the app is closed before the end, the invitations go out at the next start; `cancelPending` of the new group makes the old one writable again. Offline, after `timing.answerWait` (10 s), it answers `queued`; the error's `chatId` is the new group, in `listChats()` with `pending` |
| `forwardTargets(groupId)`, `forwardInvitation(groupId, contactIds)` | |

Chat history and archives (plan 3.8; the file format is in
`docs/architecture.md`, section 5.3). Archives stay on this device: nothing is
written to a box or to the blob, so another device or a participant never
sees them.

| Method | Returns |
|---|---|
| `exportChat(chatId, {files})` | `{name, blob}`, not encrypted: `<title> history.json` and its `text`; with `files`, `<title> history.zip` holding the files this device has whole |
| `exportSize(chatId)` | `{files, bytes}`: what `files` would add |
| `importHistory(file)` | the new archive's info; `file` is a File or Blob (JSON or ZIP) or the JSON's text; throws an `ArchiveError` with `code` `format` (not a Freesia history), `version` (a newer version), `toolarge` (over 256 MiB) |
| `archiveChat(chatId)` | the new archive's info: the chat's history kept as an archive, as its export with files would have it, the files moved into it (the old chat after a direct chat was replaced); a chat deleted on the server has its archive already |
| `listArchives()` | `[{id, title, kind, exported, imported, deleted, count, attachedTo, chat}]`, newest import first; `chat` names the deleted chat an archive was kept from |
| `archiveMessages(id, {before, limit})` | archived message views (see Views), oldest first: the last `limit` (50), or those before index `before` |
| `chatArchive(chatId)` | the info of the archive attached to the chat, or null |
| `attachArchive(chatId, id)` | shows the archive above the chat's first message; a chat has one archive at most, and an archive is attached to one chat at most (attaching it again moves it) |
| `detachArchive(chatId)` | |
| `deleteArchive(id)` | the archive of a deleted chat takes the chat's own messages with it |

Push notifications:

| Method | Returns |
|---|---|
| `vapidKey(server)` | the VAPID key from the server's `hi`, or null |
| `setPush(chatId, endpoint, on)` | the server's final frame |
| `pushOffered(server)` | false once the server said `hi` without `vapid` (push off there) |
| `here(server, endpoint)` | sends `here` on the connection open now, never on a later one; the final frame (`lost` if none is open) |
| `getLocal(name)`, `setLocal(name, value)` | values the UI keeps on this device (push settings, the automatic downloads setting); erased on sign-out |

## Events

`client.on(event, fn)` and `client.off(event, fn)`.

| Event | Data |
|---|---|
| `message` | `{chatId, message}`: a new message view; of a stored reaction also `touched`: the `seq` of the message whose reactions it changed, or null |
| `sent` | `{chatId, id, seq}`: a queued message was stored |
| `messages-changed` | `{chatId}`: reload the messages |
| `chats-changed` | `{chatId?}`: reload the chat list |
| `archives-changed` | `{id?}`: reload the archives; a chat whose archive changed also gets `messages-changed` |
| `invitation` | `{chatId, seq, title}` |
| `transfer` | `{fileId, chatId, dir: 'up' or 'down', done, total, finished, status, key}`; `fileId` matches `file.file` of a message view; a download also has the file's `hash`, since another message may name the same id with another file; a finished download has `seq`, `status` and, when complete, the store `key` |
| `status` | `{server, status}` |
| `account` | `{state}`: `signed-out`, `changed` (another account box is in use), or why the account stopped: `moved`, `gone`, `recreated`, `refused` |
| `master-change` | the view of a change of the master secret, after each step |
| `warning` | `{code, message, ...}`, for example `master-leaked`, `files-remain`, `push-limit`, `account-invite` (a write to the account box was refused with `invite`), `storage-full` (a file did not fit: only smaller ones, or none, are downloaded automatically for now), `not-stored` (received records cannot be stored on this device; they are read again until they can, and the warning comes once per such time), `not-done` (work that answered `queued` failed later for good; `cause` is its error code; a transient failure, sign-out included, is not told, unless the work was given up for it (a key on a server that cannot be reached); a key kept for a later start and given up then is told the same way; `limit` and `invite`, after which the work stays pending and is tried again, have `retried: true`) |
| `error` | `{code, message, ...}`; with `chatId` and `id` for a queued message that will never be stored; `code` `original`: the message it answers never was; with `reaction: true` and `seq` for a reaction, which leaves the queue at once |

## Views

A chat view: `id, kind ('direct' or 'group'), title, server, unread, lastTs,
preview, pending, left, deleted, peerName, owner, closed, continuedBy,
thirdParticipant, canShowKey, replaced, archived, archive, reacted`. `reacted`
lists the unread reactions, oldest first (the last 100): `{seq, emoji, on,
from, n}`, `seq` the message each is on, `n` how many unread ones it stands
for. The `preview` of a reaction has its emoji as `text`, and `on`. A deleted chat is
`archived` once its history is an archive (`archive` is its id, null when
there was nothing to keep); the chat list leaves it out. While `pending` (the
chat is not created yet) messages and files wait on the device, there is no key
to show, and `deleteChat` cancels the creation. Times are at most 8.64e15, the
last date of JavaScript: the protocol allows later ones.

A message view: `chatId, seq, id, from, ts, serverTs, type ('text' or 'file' or 
'invite' or 'reply' or 'quote' or 'reaction' or ...), own, pending, shown, text?,
name?, title?, file?, invite?, original?, fragment?, on?, reactions?, author,
warning?, warningContacts?, placeholder?`.

`original` of a reply, a quote and a reaction is the copy of the message it
refers to: `{seq, id?, from, own, name, contacts?, ts, text or file: {name, size}}`.
`seq` is null when that message is not in the chat; a queued view has its `id`
too. `name` is the user's own name for the contact in a direct chat (null for
a third participant) and the member's name in a group, where `contacts` are
the contacts the user knows this member as: a member may take any name, so
show them too. They say only whom the answer means: nothing confirms that
`from` wrote the copy. `reactions` are those that stand on the message:
`[{emoji, from, own, author, third}]`, the user's queued ones included; `emoji`
may be any text of up to 64 bytes. A reaction itself (`text` its emoji, `on`)
is `shown` only when it holds the `reactions` on a message that is not in the
chat, or when it changes nothing (a forgery) and has a `warning`: show the
warning alone then.

`author` in a direct chat: `{status: 'own'}` or `{status: 'peer', name}`. In a
group: `{status, name, contacts, confirmed}`, where `status` is `own`,
`contact` (confirmed by a contact's tag), `unconfirmed`, `forgery`,
`own-forgery` or `contested`. Show `name` as confirmed only when `confirmed`
is true. `warning` is `third-participant`, `forgery`, `forgery-own-name` or
`contested`; `warningContacts` are the contacts who wrote it in the name of
another member (`forgery`), or all who wrote as this member (`contested`).

An archived message view (`archiveMessages()`) has `archived: true`,
`archive` (its archive's id), `n` (its index in the archive), `chatTitle`,
`seq: null`, `id: null` and no `from`; `author` is `{status: 'own'}` or
`{status: 'peer' or 'member', name, confirmed}`, as the file has it, and
`warning` is one of the codes above or `other`. Its `original` has `n`, the
index of the message in the archive, if it is there. Its `file` has `name`, `mime`
and `size`, and `key` when the file is in the archive (`readFile(key)`).

`file.download` of a file message view is null until a download ends, then
`{status, key}`: `complete` (with the store `key`), `missing`, `damaged`, or
`freed` after `freeFileSpace`.

A queued message view has `pending: true`, `seq: null`, and `failed` or
`waiting` when it could not be sent yet. A file being uploaded is shown the
same way, with `id` the file id, `file` (with `file`, the file id, and
`thumb`) and `upload: {done, total}` (parts); its message is queued after
the last part, and its queued view carries the same `file.file` and
`thumb`, so the interface can keep one bubble from the upload to the stored
message. A queued message leaves the queue only once its stored copy is in
`messages()`, so it is never missing from both in between; `sent` follows.

## Automatic downloads

While `setAutoDownload(true)` is in force, `autodownload.js` downloads every
file message whose `download` is still null, one at a time, newest first:
the whole history once (again each time they are turned on, and after
`messages-changed`), then new file messages as they arrive. Files marked
`complete`, `missing`, `damaged` or `freed` are never taken, so a file whose
space was freed comes back only through `downloadFile`. A file whose server
cannot be reached is skipped until a connection to it opens, the downloads
are turned on again, or 15 seconds pass; a download cut off this way goes on
from the parts it has. A `QuotaExceededError` gives one
`storage-full` warning; for a day, or until the client is opened again after
the user freed space, only smaller files are taken then: together at most half
of what was free, so that messages still fit. If not even one part was
written, or another transfer ran at that moment and may have taken the space,
this holds only until the client is opened again. `setAutoDownload(false)` starts no new download; one
running finishes. The PWA calls it with its setting (on unless turned off),
and with false while the page is hidden.

## File store

`fileStore` keeps file bytes outside IndexedDB. `MemoryFileStore` in `files.js`
is the reference; a browser store (for example on OPFS) implements the same
async methods:

```
write(key, offset, bytes)   read(key, offset, length) -> Uint8Array
size(key) -> number (-1 if there is no such file)        delete(key)
import(key, data)           keys() -> string[]
blob(key) -> Blob or null   (read from disk as it is read: to show a file, for a ZIP)
```

A write that does not fit on the device must reject with an error named
`QuotaExceededError` (the browser's own error does; `opfs.js` keeps its name
across the worker): that is how automatic downloads know to stop.

## Storage

`IDBStorage.open(name)` and `MemoryStorage` implement the same async methods:
`kvGet/kvSet/kvDel`, `chatGet/chatPut/chatAll/chatDel`, `msgPut/msgGet/msgById/
msgList/msgAll/msgEach`, `msgOfType/msgToFetch/msgKeysByFile/msgSearch`,
`outbox*`, `transfer*`, `archive*`, `clear`, `close`. Keep them to the core:
the formats are internal.

Nothing that runs often reads a whole history: a picture's message holds
its thumbnail twice (about 80 KB), and 2 000 pictures were 160 MB read each
time the chat list was shown (review 16). The chat list's invitations
(`msgOfType`), the automatic downloads at each start (`msgToFetch`: file
messages without a download status), freeing space (`msgKeysByFile`) and
search (`msgSearch`: the texts and file names come from index keys, and only
the messages that match are read) go through indexes. What must go through
a whole history (an export, a group checked again after the contacts
changed) reads it a page of 200 at a time (`messagesOf` in `db.js`), so only
a page is held in memory. `msgAll` and `msgEach` are left for tests.

## Connections

The first request of every connection is chosen so that the server accepts
it: a get on a box known to exist (the account box first), else a put that
creates its box with the invite code, else a get on a box not known either way,
else a waiting request on a box not tried yet. Only a server that closes the
connection itself refuses; a connection the client drops (the app goes to the
background) says nothing about the box. The server of every chat in the blob
counts as known: a connection that fails is tried again. A box whose first request was refused is not used as a first request again
until a later request on it succeeds. Reconnects back off from 1 s to 60 s
with jitter; the backoff starts again only after a connection stayed open
30 s, or with `wake()`. A `limit` error with `retry` (a rate limit) is sent again after that time if it is at most a minute (a read or a `put` for as long as the server asks, since a server answers an outage of its database that way too; any other request 20 times at most, then it fails with `limit`); a longer one is not waited for. An answer to `get` with more records than its `limit`, a record of another box or a `seq` not above the last, subscription records waiting over 64 MiB on one server, and records kept aside for gap fills over 64 MiB in one box, end that connection.

## Tests

From the repository root:

```bash
node --test 'clients/freesia-pwa/test/*.test.js'
```

The quoted glob matters: Node 24 does not accept a directory argument.
`test/integration.test.js` runs only with `FREESIA_SERVER` and
`FREESIA_INVITE` set, for example by `server/scripts/dev.sh --env FILE`; its
tests that need more invite codes also need `FREESIA_ADMIN_URL` and
`FREESIA_ADMIN_TOKEN`.
`test/browser.html` checks the core in a browser: serve the repository root
over HTTP and open it.
