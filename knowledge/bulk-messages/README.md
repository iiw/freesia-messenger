# Filling a chat with thousands of messages

| File | Purpose |
|---|---|
| [engine_zz_bulk.go](engine_zz_bulk.go) | Goes into a copy of `clients/freesia-cli/internal/engine/`: `SendBulk()` queues texts and sends them in batches, one sync per batch |
| [main_zz_bulk.go](main_zz_bulk.go) | Goes into the root of the same copy: the `bulk CHAT N` command, which sends "Сообщение i из N" |

**Situation.** The author asks for a long chat to test the client, for example "write 3000 messages into the chat with me". The messages come from a console-client test account that is already the author's contact; see the stand notes in the private repository.

**Essence.**

- Running `freesia-cli send` once per message is slow, and each run opens a new connection. The server allows 60 new connections a minute per address, burst 30 (`DefaultLimits` in server/internal/gateway/gateway.go), so 3000 runs take about 50 minutes and hit the limit.
- `SendText()` runs a full `Sync()` for every message.
- The put limit is 100 a second, burst 500, which is no obstacle. One process that queues 100 messages and then syncs once sent 3000 messages in 41 seconds over the LAN.

**Solution.** Build a throwaway copy, never the CLI in the repository:

```sh
S=<scratch>
cp -r clients/freesia-cli $S/clibulk
cp knowledge/bulk-messages/engine_zz_bulk.go $S/clibulk/internal/engine/zz_bulk.go
cp knowledge/bulk-messages/main_zz_bulk.go $S/clibulk/zz_bulk.go
# in $S/clibulk/main.go, before `case "listen":`, add:
#   case "bulk":
#       return cmdBulk(e, args)
(cd $S/clibulk && go build -o $S/bulk-cli .)
$S/bulk-cli --home <account dir> bulk <chat id prefix> 3 # first a trial run on a test account's chat
$S/bulk-cli --home <account dir> bulk <chat id prefix> 3000
```

**How to verify.** Read the chat back and check the count and the order:

```sh
freesia-cli --home <dir> read <chat> --all | grep "из 3000" | awk '{n=$0; sub(/.*Сообщение /,"",n); sub(/ из.*/,"",n); if (n!=++i) bad++} END {print i, bad+0}'
```

The check prints `3000 0`.

**A long chat on a local server, for the browser pane.**
1. Start `server/scripts/dev.sh --env <scratch>/dev2.env` in the background.
2. Create the sending account with the bulk binary (`create --server … --invite … --name Bob --key-out <scratch>/bob.key`: without `--key-out FILE` or `--show-key` it refuses; then `contact new --title Me --via text > key.txt`).
3. Pick an origin of the pane whose server is gone (`http://localhost:8090`) and clear it: see [pwa-browser-testing.md](../pwa-browser-testing.md).
4. In the page, set up the account through the facade instead of typing into the forms:
   ```js
   const { running } = await import('/js/ui/main.js');
   const c = running.app.client;
   await c.createAccount({ server, invite, name: 'Viktor' });
   await c.addContact({ keyText, title: 'Bob', via: 'text' });
   ```
5. Reload the page (the welcome screen does not switch by itself; a new account then shows Save your key: tick "I have saved my key" and Continue), run `sync`, then `bulk` from the binary. A first message sent with `send` before `bulk` gives a message far back to search for (2026-12-14: a search result older than the feed's first page opened the chat at its end).

3000 messages arrived in 25 seconds.

**Feed checks used with it** (2026-12-13, automatic loading of earlier messages):
- Set `scrollTop` near the top and compare the first visible message and its pixel `top` before and after the page is added: they must be equal.
- Steps of `scrollTop -= 300` every 50 ms imitate a fast fling. Timers of a hidden pane are throttled to about a second, so measure how long a load takes on the device, not there.

**Pitfalls.** `grep -c "Alice (CLI): …"` finds 0 lines: the sender's own messages are printed as "Alice (CLI) (you): …".

**Source.** The author's request of 2026-12-13, "write 3000 messages into the chat with me".
