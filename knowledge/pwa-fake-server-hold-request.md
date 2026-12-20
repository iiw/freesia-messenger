# Holding one request in the PWA's fake server

## Situation

A test of the PWA core (`clients/freesia-pwa/test/`) must make two calls overlap: for example a second download of a file while the first one waits for the server, or a lost connection in the middle of a request.

## Solution

`test/fake-server.js` runs `hooks.beforeRequest(conn, header, record)` before it answers; returning `'drop'` makes it ignore the request. Keep the arguments and answer later with the server's own handler:

```js
let held = null;
srv.hooks.beforeRequest = (conn, h, record) => {
  if (h.t !== 'get' || h.box !== filesKeys.idText || held) return undefined;
  held = () => srv._handle(conn, h, record);
  return 'drop';
};
// ... start the first call, wait until `held` is set, start the second call ...
held(); // now the first request is answered
```

A lost connection: call `srv.dropAll()` in the hook and return `'drop'`. A get is sent again up to three times after a loss (`_request` in `js/box.js`), so drop it four times to make it fail with `lost`; give the client `timing: { backoffMin: 5, backoffMax: 20 }` or the reconnects take about ten seconds.

## More techniques (2026-12-14)

- **Tell clients apart and take one offline:** `gatedWebSocket(servers, name)` in `test/helpers.js` routes to one or several fake servers by URL, names each socket (`conn.ws.name` in a hook) and has `gate.down` to cut that client off.
- **Hold every get of one box from one client, not only the first:** the first read and the live re-subscription are separate `get`s.
- **A restart:** open a new client on the same `storage` and `fileStore`. Do not await anything of the closed client.
- **A race inside one client, made certain:** wrap the private steps on the instance (`chats._repairMembership`, `chats._stopFollowing`, `chats.ctx.boxes.sync`) with promises the test releases, so that the two calls meet in the bad order every time (`test/group-scenarios.test.js`, "a rejoin while the device stops following…"). A wrapper on a shared method also catches the held call's own earlier use of it: the first version waited on itself and hung until `--test-timeout`. Arm a wrapper only once the held call is inside the step it holds.
- **A file over 2 GB without the memory:** a file store that makes each part from a pattern stamped with its offset and checks every write, and server records re-sealed when read (`Object.defineProperty(r, 'bytes', { get })`, `srv.log = { push() {} }`): `test/bigfile.test.js`, about 25 s and 1 GB of memory.

- **Killed between two writes:** `killAfter(storage, n)` in `test/helpers.js` makes the storage stop for good after `n` more writes, `copyStorage(storage)` gives what a restarted app finds; loop over every `n` until the flow ends by itself (`test/master.test.js`, `test/transfers.test.js`, `test/not-stored.test.js`, 2026-12-15). Two traps: the loop must end on "fewer writes than `n` were asked for", not on a fixed number; and do not wait with `chats.flushed()` on a killed client, it waits its full 30 s. New write methods of the storage go into `WRITES` there, or the kill passes them by.

## Source

Automatic downloads in the PWA, `test/autodownload.test.js`, 2026-12-12.
