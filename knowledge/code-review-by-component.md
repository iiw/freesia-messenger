# Reviewing the code before a merge: one fresh agent per component

## Situation

The author asks whether the code is ready to merge, or for a review wider than the last diff. All suites are green and say little about it.

## Essence

On 2026-12-15 three fresh agents (server, console client, PWA) each found bugs that blocked the merge, with every suite passing. All of them sat where no test looked: between two writes, between two clients, or behind a slow link. The questions that found them:

- **Two clients on one store:** open a second client on the same `storage` and `fileStore` (two browser tabs), change something in one, then reload.
- **Killed between two writes:** make the storage stop answering after the n-th write, then open a new client on it; repeat for every n of a flow (first sync, key change, upload).
- **The answer to a write is lost, then the user changes their mind:** cancel, retry with other arguments, send again. `change-key --cancel` deleted the only account box this way; `create` with a typo blocked the home.
- **What the command said against what happened:** a message dropped from the queue while `send` printed "sent".
- **One identifier, two contents:** another participant writes a message with the file id of someone else's.
- **A write that fails:** throw `QuotaExceededError` once from a storage method and see whether the data ever comes back.
- **Another device changes the account during a reconnect:** build a request, lose the connection, let the other device write, go on.
- **The client leaves during COMMIT:** close the socket 0 to 4 ms after a `put` and compare what is stored with what was announced.
- **Many large answers at once on a slow link:** pipelined `get`s of boxes with previews, reading at 10 Mbit/s.

A second round of three fresh agents on the same day, after the fixes of the first, again found merge-blocking bugs. One clean suite or one review is no proof. The questions that found the new ones:

- **Ending something while it runs:** sign out, stop the account or delete during a download, after the connection was lost once. Then look at what is in the storage a second later, and restart.
- **Two states that nobody combined:** a key change is pending and the account stops. Every button of the screen answers "busy", and the only way out erases the history.
- **A promise in a text, checked literally:** "they stay on the server" after the server's copies were freed; "erases the history" followed by a search for its words; "invited" after the chat was deleted.
- **The real listener, not `httptest`:** a wrapper around the connection that rewrites bytes is invisible to a suite that does not go through it.
- **A slow link, at several speeds:** see [coder-websocket-read-deadline.md](coder-websocket-read-deadline.md).
- **The limit and what it really counts:** a small record in a frame with a 64 KB header.

What fixing the second round taught:

- **End the access, do not chase the tasks.** Sign-out could not wait for every loop that might still write. Giving each sign-in its own handle to the stores, which stops answering at sign-out, covered them all, future ones included (`Access` in `clients/freesia-pwa/js/db.js`).
- **A test that hangs now and then may be the bug.** A new test of the stopped screen failed one run in three. Making the wait longer would have hidden that a write lost on a connection with no followed box was never sent again. Run a new asynchronous test ten times before trusting it, with `--test-timeout` so that it cannot hang.
- **Review the fix like the code.** The first version gave up a waiting key change before the entered key was checked, so a typo would have deleted an account box in use.

A self-review of those fixes, read line by line with a reproduction for each suspicion, found six more bugs in them, one blocking. The questions that found them:

- **What does the code now decide for the user?** Entering the device's own new key answered "no other device made a key" by itself and split the account in two. The button next to it asked.
- **Same data, other shape:** a helper tested on direct chats parsed group records with the same parser and erased every one.
- **An early return that used to be harmless:** once freeing space waits for the server, "skip while freeing" skips files that arrive meanwhile, for good.
- **One flag, several reasons:** "stopped" also covers a server that was only unwell, so a working key was called dead.
- **The test for a rare case may fail for a common reason.** Writing it showed that the client never sent a new invite code to a server that had deleted its boxes: earlier tests had no second box on that server, so nothing was tried before it.

A third round of three fresh agents, after all that, found 17 more, four blocking. The questions that found them:

- **A list whose first item is dead.** A server answers a first request on a deleted box with silence, so a client that gives up after one box loses every chat there. Try each flow with the first chat deleted: new device, new key, sync. The same cause gave three findings in two clients.
- **Numbers that start again.** A box created again reuses sequence numbers, so "the server still has numbers 2 to 4" proved nothing and the only copy of a file was deleted. Ask which field tells the two boxes apart (here the time of the first record).
- **Who closed the connection?** The same "closed before the greeting" came from the server's refusal and from the app going to the background.
- **Values valid in one language only.** The protocol allows any integer as a date; `new Date(9e15).toISOString()` throws, and one message made a chat unopenable.
- **Gigabytes, not kilobytes,** through every deletion, while another user writes.
- **A state the interface shows but the core does not expect:** a chat still being created had a composer, and what was typed there was dropped.

Write down and check every suspicion of a self-review: one of these was noted in the self-review before, neither checked nor reported, and turned out to be data loss.

A fourth round found two blocking bugs, both made or made worse by the fixes of the third. The older findings were rare faults. The questions that found them:

- **Who was waiting for the failure?** A fix turned "give up on this server" into "keep trying". Every caller that awaited the error now waited for ever: downloads, hiding a chat, and once the start of the app. After such a change list all callers and run each with that server down, with a second server that works.
- **What does the retry cost each time?** Trying every box with growing pauses is right once; with nothing remembered, every command paid it again (a minute at sign-in, half a minute per command). Measure with the production rate limits: `server/scripts/dev.sh` raises them and hides this.
- **After a restore from a backup** heads are 2^32 higher, so a range check against `head` takes lost records for present ones.
- **An error, then another command.** A deletion that failed offline was carried out by the next command, after the user had gone on writing.

For the fixes of the fourth round every caller of a changed function was listed before writing, and two fresh agents then read only the diff (about 15 minutes each, with the copies `old` and `new` side by side so that every probe runs on both). They still found 11 things, seven of them caused by those fixes. What the caller lists had missed:

- **"Down" has more than one form.** The fake server refuses a connection at once; a machine that is switched off answers nothing, and a WebSocket in CONNECTING has no time limit of its own. Test with a socket that never answers, too.
- **An error where there was a wait also reaches callers that ignore the result.** `sync` returned `unreachable` and the next line went on with an old member list, writing a second `leave`.
- **A mark that saves time must say what clears it.** A server remembered as dead hid a chat added there later by another device.
- **Work moved to the background loses its order and whoever waited for it:** requests sent at once fail together with the first; a shutdown closed the database under a deletion it used to wait for.
- **The client's own close is not the server's failure** (the app goes to the background).

And one of the new tests passed on the code without its fix, because it ended before the wrong record could be sent: check the queue, not only what arrived.

A fifth round of three agents (21 to 41 minutes each) found no data loss, and the worst finds were in places no round had looked at. The questions that found them:

- **What if the user goes Back while it runs?** Every `await` in a screen that then navigates acted on whatever screen was open by then: with the real `App` over `test/fake-dom.js`, Back during "Create chat" left a screen without a way out.
- **What does this code keep from another person, and how long may it be?** A contact's name went into the account blob uncut and filled it; the limit was checked only on what the user types.
- **What does the client believe the server still has?** A push subscription was sent once and never again, so a server that dropped it (a 403, a restore) ended notifications for good under a switch that said "on".
- **Random walks** (two people, two devices each, two servers, then compare everything) found a "Try again" that tried nothing. A walk that fails only sometimes is worth half an hour: one unexplained refusal came down to a leftover in `tried` (`js/wire.js`) and a test of 30 lines.

Two fresh agents then read only the fixes of the fifth round (about 11 minutes each) and again found bugs made by them, four in the PWA. What had been missed:

- **Work repeated to be safe stands in someone's way.** Sending the push subscriptions again at each start delayed `here` to every other server. Ask what now waits behind the new requests, with a server that does not answer.
- **A number kept about the device** (free space) must be right after a restart, after a transfer that took the space for a moment, and for files that need no space because they are here already. Put the check where the code knows whether anything will be written, not in the queue before it.
- **A new kind of temporary failure is rarely all or nothing.** "Too many connections" hits some requests only: the log message meant for once per outage came out hundreds of times.

A sixth round of three agents on 2026-12-16 (23 to 30 minutes each), asked "are there blockers" and "is it production ready", found no lost message. What it found came from looking at the program as its operator or owner meets it, which no earlier brief had asked for. The questions that found things:

- **What does the operator see when it fails?** A certificate that cannot be issued left a log that said only "listening". Run the README literally, each command as printed, in every mode it describes: the restore commands did not work in proxy mode, and nothing said that `docker compose up -d` after `git pull` keeps the old image.
- **Multiply the limit per connection by the connections allowed.** 32 MB per connection is harmless once; 30 connections from one address ended a 1 GB server (`docker run --memory 1g`).
- **Fill the disk for real** (a tmpfs volume of 400 MB): PostgreSQL stops at less than half of the storage limit, because its log takes the rest, and does not start again.
- **What is stored again with every record?** A member list with uncut names made the writes grow with the square of their number.
- **What does opening a screen read?** Every downloaded file in view went fully into memory.
- **Redirect every command that prints something irreplaceable to a full disk** (`hdiutil create -size 1m`): exit 0 and an empty key file.
- **Names chosen by others, as file names:** `.zshenv` saved into the home folder runs at the next shell.
- **Identifiers that look like options:** one base64url id in 64 starts with `-`.

Ask for the other client each time: the uncut names cost the console client little (measured), and it already replaced the characters that made messages vanish in the PWA; the stale `hello` fixed in the PWA was still in the console client.

The seventh round, three fresh agents reading only the fixes of the sixth (9, 14 and 28 minutes), found five faults that the fixes had brought in, with every suite green: the memory limit closed clients that were slow but active ([server-memory-bound](server-memory-bound.md)), a user's own old messages were called forged after a restored account joined a group again, a slow server could not be joined for as long as the retries ran, finished commands exited with an error, and an id after an option was refused. So:

- **Never call a round of fixes done without a fresh reader of the fixes.** It is cheaper than the round that found the bugs, and in both cases so far it found regressions.
- **Give each agent's tests back as asserting tests**, and put the fault back to see them fail: two of nine new tests passed with the fault in place (the state they needed never arose).
- **Check the other client for each finding**: the false "forged" was in the console client too, where nobody had looked, and it names an innocent contact as the forger.

The eighth round, three fresh agents on 2026-12-17 (15 to 16 minutes each), came back with "blockers: none" three times. One of their "should fix" was a blocker all the same: a reproduction written for the other client and for the worst case (the owner of a group) showed that a group member with a modified server destroys everybody's files. So judge the severity yourself, after running the finding in both clients and for the most powerful victim. The questions that found things:

- **Who may say this?** A client with connections to several servers took an event (`rec`, `gone`) from any of them for any chat, by the box id alone. Ask of every incoming message whether its sender is the one who may send it.
- **Does a limit count time or silence?** 120 s for a whole answer makes a chat unreadable on a slow link, for ever, because nothing is kept of the attempt. Run every flow at 256 kbit/s.
- **What does one screen update cost with 100 contacts, and how often does it run?** The chat list was built anew for each of 2000 received messages: 51 s against 0.1 s with the list hidden. Measure with a listener that does what the screen does.
- **What else is in the folder when the README's command runs?** A backup written next to the Dockerfile goes into the build cache.
- **How many long operations fill the connection pool?** Four deletions on four connections stopped everybody.
- **What holds a name twice in a file system that ignores case?** Two ids became one file on macOS.

The fixes of the eighth round were again read by one fresh agent per component (old and new copies side by side, only the list of fixes as context). In the clients no fix had broken anything, but two of them stopped short of their own purpose; on the server one fix brought a new fault:

- **Follow the thing to its next state.** "Delete the copy of a file being sent when its chat goes" covered the upload and not the moment after it, when the upload has become a queued message. List every state the thing passes through, and fix all of them.
- **Two clocks.** A wait was judged by `Date.now()`, its timer by a clock that may stand still while the device sleeps; after a sleep the code took the attempt for due and did nothing. A clock moved by hand in a test needs both: the wall time and the timers.
- **Run the scenario of the finding itself to its end, several times.** The new limit in the console client was right and its test green, yet the slow read still failed in about two of five tries: the server cut the connection ([coder-websocket-read-deadline.md](coder-websocket-read-deadline.md)). One good run would have hidden it.
- **Who waits in the new queue, and what waits behind them?** "One large deletion at a time" kept the connection pool free and made every user's large deletion wait for a stranger's, with the whole connection of its client behind it. Half of the pool serves both. Measure the one who waits, not only the bystander.
- **A run in which every test was skipped looks like a run that passed.** Without `FREESIA_TEST_DATABASE_URL` the server tests print `ok`; run mutations with `-v` and look for `FAIL`.
- **Put the fault back at every layer.** The slow-link fix had a test for the connection and none for the engine that sets its limit.

The ninth round, three fresh agents on the same day (11 to 17 minutes each), got a list of the known findings that can wait, so that they did not report them again. One blocker, on the server, in a place eight rounds had passed over. The questions that found things:

- **What does the standard library keep before our code runs?** The memory bound counts our frames; `net/http` took up to 1 MiB of header lines per connection (`MaxHeaderBytes` not set), which became 15 MB of heap each: 50 connections and 49 MB of traffic held 734 MB, without the secret path or a code. List every default limit of a library between the socket and the first line of our code.
- **An event that acts at once among events that wait in a queue.** `rec` waited for storage, `gone` did not, so messages already on the device were dropped. Instant storage in memory hides this: give every storage call 1 ms.
- **Fail one write at a time, for every n, and wait for recovery.** The write of a message recovered, the write of the cursor after it did not.
- **A rule one client's interface enforces and the other's command does not:** a group that was continued elsewhere was read only in the PWA, and the console client still sent to it, to the member who had been excluded.
- **"The first n of the list" after something was put in front of it.** Remove by identity, not by position.
- **A label that a fix turns into a rule: who can set it?** The console client marked any chat an invitation named as "continued", which was harmless text. The fix that made a marked chat read only let a contact close one of the user's direct chats for good. Found by the reader of the fixes, not by the fix's own tests; the PWA had the check for a group already. It happened again one round later, in a rule derived from invitations ([Closing a group that another one continues](continued-groups.md)): ask it while designing, not after.
- **Two things that wait for the same condition:** a refused message waited an hour, a refused file part was sent again every 5 s.

The tenth round, three fresh agents on 2026-12-17, again given the list of known findings, found blockers in both clients and none on the server. Two of the three verdicts needed correcting: an "out of memory" rated as "should fix" in the console client was measured at 2.5 to 5.5 GB in the PWA, where it comes back at every start. The questions that found things:

- **What else has the same name?** The PWA names the copy of a file by id and hash, so a second message with the same pair and another size made it delete the good copy before downloading. Never delete or overwrite a good copy before the new one is verified, and ask who else may write the parts of a name.
- **Text chosen by others, used to look something up:** an exact group title won over a chat id, so a group renamed to the id of another chat received its messages.
- **A number from the server that becomes the length of a loop or a list.** Two file parts acknowledged 2^30 apart made the sender list everything between them. A range check against "lost records" (2^31) is no bound on memory.
- **A cancel that loses its answer.** The server had done it, the saved state still said "go on", and the next sync went on. Save the decision before the request.
- **Text that waits when its chat goes:** who is told, and does the text survive anywhere?
- **The layer below the last fix:** after the header limit, unfinished TLS handshakes of 64 KB each, 2000 per address. Run such an attack in a container with the memory the README names, and from several addresses.
- **One dead party among many behind shared workers:** an unreachable push service held the workers for 10 s per endpoint.

The readers of the tenth round's fixes found no fault on the server, and in the clients that the fix for "a cancel that loses its answer" had closed one path of four. The questions that found things:

- **Press the second button while the first one still works.** "Cancel the change" during a slow "Continue" deleted both copies of an account in the PWA. Hold the server's answers in a test and call every other action of the screen. Refuse in the core, not only in the button: a dialog opened before may still be there.
- **Is the guard about a fact, or about an error?** The console client took "a connection was opened" for "the old box was read", because a helper opens a bare connection when the proper one fails. Before something irreversible, check the fact itself.
- **One answer with several meanings.** "Closed before `hi`" means that the box does not exist, or that the server is restarting. One more attempt later tells them apart; a message of success does not.
- **What does the next background run do with a wish that could not be carried out?** The user asked to cancel, the server was away, and the next `sync` completed the change.
- **What did the user do on another device meanwhile?** After a reconnection, waiting work went out before the account box was read.
- **Is there still a screen for the failure?** A file that failed because its chat had left the list could not be discarded, and its copy stayed on the device.
- **Before the old thing is closed, is the new one still there?** An operator who deleted the new invite code with its boxes, while the new key waited to be saved, left a change that could neither be finished nor dropped, or no account at all.
- **Fail one write in memory too.** A state machine that sets its fields, then saves, goes on from the new state although the save failed. Put the fields back when the save throws.
- **Random walks of what the interface offers** (one action at a time, with lost answers, refusals and restarts), ended by "can the user still write to an open account?", found in half a minute what the single tests had missed.
- **A mutation that does not compile counts as caught.** Look for the name of the failed test, not at the exit code, and run the tests once without any fault first.

The twelfth round, three fresh agents on 2026-12-18 (9, 17 and 24 minutes), asked again for blockers and "production ready", found one blocker, on the server, made by the eleventh round's own fix; both clients came back "no blockers". The questions that found things:

- **Multiply what the draft guarantees per connection by the connections one address may open.** The fix that gave subscriptions their own budget let every connection keep its first 1000 unchecked (the draft's minimum), and one address may hold 1000 connections: 400 connections of one user, each subscribed to the 1000 boxes their own invite code allows, took 216 MB (about 0.5 KB a subscription); two or three addresses fill the 1 GB machine the README names. A guarantee "per connection" needs a bound on connections, or a refusal of new connections once the budget is full.
- **A call that waits for the network where the user waits for an answer.** Offline, Save name and Rename contact in the PWA spin until the device is back (the change is kept and applied, nothing is lost); give such calls an answer when the server cannot be reached.
- **A promise about the platform, checked against its spec.** "A new version runs only after Update": a waiting service worker becomes active by itself once every window of the app is closed, so a phone that kills the app runs the new version at the next start.

Two rounds of fresh readers checked the twelfth round's fixes (old and new copies, the diff, 6 to 11 minutes each). The second still found 9, none blocking, most where the fix stopped short of its own rule:

- **Close the same hole on every door.** The server made room for a subscription only after its `get` succeeded ("a wrong token closes nobody"), but made room for a new connection at the upgrade: a stranger who knew only the secret path got authenticated users closed with 1013. Every action that can close or refuse others must come after the request has proven itself.
- **Count what the budget protects, not what the heap profile says.** 64 KiB per connection matched the live heap (61 KiB with TLS), not the 84 KiB of resident memory; a full budget on 1 GB plus PostgreSQL would not fit. Count resident memory.
- **Quarantining a broken thing: list everything that waits for it.** A damaged chat file was left out of sync and the send queue, but a group continuation accepted meanwhile was dropped (the old group stayed open for good to the member left out), an upload was dropped as "chat no longer exists", a history number it still named was given away, and a checklist called it "chat 0". Grep for every queue and list keyed by the chat.
- **"Not offered twice" must hold one Back away.** Offline Replace went to the waiting key screen; Back showed the leak list with Replace still offered, because "replaced" came from the server's list only. Count local pending work in the state that guards the button.
- **A new warning path reaches the transient failures too.** Turning late failures into a toast also toasted sign-out's own `closed`.

The thirteenth round, three fresh agents on 2026-12-18 (7, 11 and 17 minutes), found no blocker in any component and called all three production ready; each found one "should fix", two of them gaps in the twelfth round's own fixes:

- **A fix for one door: check the others of the same kind.** "Answer offline within 10 s" covered name, rename and new contact; adding a scanned key, a new group, hide and leave still spun, and a key scanned offline was lost when the app closed. List every call of the class, not the ones the finding named.
- **What a budget weighs when it closes others must have proven itself, all of it.** Making room only after the first request stopped a stranger closing someone directly; strangers' waiting upgrades still counted in the sum that decided whether room was needed, so an honest newcomer closed another honest user.
- **A fix's own state must not loop.** A continuation kept for a damaged chat reported progress on every call, so every sync ran all its rounds and saved.

Fresh readers of those fixes then found five more, none blocking:

- **"Kept to retry" needs the codes it retries on, listed, not "not transient".** The PWA kept a scanned key for a retry unless the error was in `TRANSIENT`, which includes `refused`: a key a server refused went back to it at every start and reconnection, invisible. Keep only on the codes that mean the attempt was cut off (`lost`, `closed`).
- **Silencing a warning: check who shows the one left.** `not-done` was dropped for `limit` because "the core warns itself", but the UI never toasted that core warning.
- **Mutate each new line of a budget.** A reader removed single conditions from `seats.go`: three of seven passed every test, because the e2e tests could not choose the victim. Make the side effect (closing a socket) a field, and unit-test the choice with it recorded.

## Solution

- One agent per component, read-only for the repository, working on a copy in the scratchpad, told to reproduce each finding or mark it unconfirmed. Give it the draft, the threat model and the settled decisions, and no opinion about the code.
- Ask for the reproductions to stay in the scratchpad, then run them yourself against the current code before reporting. Also check whether the other client has the same bug: an agent that only read the other client wrote "probably the same", and a ten-line script settled it (two of two were there).

The eleventh round, three fresh agents on 2026-12-18 with the list of known findings, found two blockers, in both clients, and nothing on the server above "should fix". The questions that found things:

- **Multiply a text chosen by others by the number of messages.** A contact's 1 MB name went into every archived message of a deleted chat: 2 GB built again by every command. Cut what others choose where it is parsed, not where it is shown; keep the user's own imports uncut.
- **Count what a server sends against what was asked.** Neither client checked a `get`'s answer against its `limit`, box and order: one foreign server filled 5 to 8 GB in a second, at every start. Ask of every list the network fills: who bounds it, by what?
- **What does one hostile server block for all others?** One `get` held back (silence, or `limit` with a long `retry`) stopped new contacts, new groups, a key change and hiding in the PWA, and every command for minutes in the console client, because the account's sync awaited every chat. Look for an `await` on a chat's server in any path that every action takes. A `retry` of 2^40 ms overflows `setTimeout` into a busy loop.
- **An intention kept only in memory.** "Recreate group" and "Join" closed the old group after the network work; the app closed in between left it open, and the excluded member read on. Store the intention with the thing it is about, before the first irreversible step, and finish it from the sync.
- **A control run that is no control.** One reproduction's "control" mode was the attack itself; the agent's numbers compared the attack with itself. Run the control yourself and look at what it sends.

Reading these fixes, the PWA's mutation run showed two tests that passed with their check removed: each bad answer broke two rules at once (another box and more records than the limit). Make each probe wrong in one way only.

Fresh readers of the fixes (one per component, given the old and new copies and the diff) found new faults in five of the eight fixes. The patterns:

- **A budget made for short-lived things, used for long-lived ones.** Subscriptions counted with frames kept the server above its limit for good: endless 1013 closes, and idle subscribers chosen as stalled. Give each kind its own budget; over it refuse the new request, never close the old connection.
- **A cap on retries turns an outage into the quota path.** The PWA gave up after 20 `limit` answers and took that as "quota used up": an hour's wait and "out of space". The gateway answers a database outage with `limit` + `retry`. Retry for as long as the server asks; cap only what the protocol does not bound (a `retry` over a minute, none, not a number).
- **A per-sync time budget starves what comes last.** Every command read a slow server's chats in the same order, so the late ones were never read; and a single answer longer than the whole budget was thrown away whole, so nothing progressed. Go on where the last one stopped (persisted: each CLI command is a new process), and ask for less after a cut.
- **A bound on one store leaks through its neighbour.** Records kept aside for a gap fill left the backlog count, so a server that failed every gap fill grew memory without bound.
- **Two writes with a kill between them.** The intention was stored with the new group, the close of the old one in a second write; a kill between them left the old group open. Check every write boundary of a multi-step change with `killAfter(n)`.
- **A test whose order hides the bug.** Both "slow push server" tests passed with the servers synced one after the other, because the good one came first. Put the hostile one first.

The sixteenth round (three fresh agents on 2026-12-18, after PWA 136 and server `751faa8`) found no blockers. Every component was called production ready. The questions that found what was left:

- **Does a deadline mean "no progress" or "all of it"?** The server's writer gave one whole message a minute, and the docs said "takes nothing for a minute". Below about 17.5 KB/s, a 1 MiB file part never arrived: the connection was cut at 60 s on every try. Test long answers on a link slower than the size divided by the timeout.
- **Count what a "said once" promise says over minutes.** `listen` printed a server's outage about 12 times a minute, though the README promises once. Run it for three minutes with a server down, and count the lines.
- **A fix of one kind: list its siblings.** PWA 133 gave four offline actions an answer within 10 s. Join on an invitation, Recreate group and deleting a waiting chat were of the same kind and still spun.
- **After `queued`, watch the screen when the work finishes later.** PWA 137's Join answered offline, and the group was joined once online, but its invitation card stayed in the chat list until the screen was opened again (fixed in 139). The unit tests checked the core; only the simulator showed the card. A UI test with the fake DOM now covers it (`test/offline-ui.test.js`).

The seventeenth round (three fresh agents on 2026-12-18, asked only "is it ready for production?", after PWA 139 and server `e819315`) found no blockers and six real findings, all reproduced again on the current code. The questions that found them:

- **A fix in one direction: check the other.** The server's writer got "a minute without progress"; the reader still let Pings cut a client's long upload (see [coder-websocket-read-deadline.md](coder-websocket-read-deadline.md)).
- **A new listener on a frequent event: count the work with many chats.** PWA 139 redrew invitations on `chats-changed`, which fires once per synced box: one reconnect with 100 chats read IndexedDB 10,100 times. The guard skipped the redraw, not the reads.
- **A database version raise makes a rollback one-way.** After a deploy goes back below a version with a newer IndexedDB, the old page cannot open the database and never shows Update.
- **What else lives in the folder you delete?** `signout --yes` removed `files/`, `imports/` and `chats/` under any `--home`, also a folder the user already used.
- **A long operator action holds row locks: who waits behind it with a pool connection?** Small `del`s on the boxes of an invite code being deleted took all four connections, and every user's `put` waited until the deletion ended.

Three fresh readers of the seventeenth round's fixes (8 to 15 minutes each, one per component) found that every component's fix stopped short or brought a fault, with every suite green:

- **`SET LOCAL` lasts to the end of the transaction.** A `lock_timeout` meant for the records statement also covered the later `UPDATE invites`, which every `put` of the code holds: a `del` of a busy code was refused, and a large one rolled back after all its work. Reset it (`SET LOCAL lock_timeout = 0`) right after the statement it was meant for.
- **Can the operator start it twice?** An admin command that seems to hang gets run again; each rerun of an invite deletion waited for the first one's locks with a pool connection. Serialise such work per key in memory.
- **A change key that includes order changes on every sync.** The guard of the invitations compared the chat list in its display order, which new messages change: the reads stayed N×N on the usual reconnect. Compare sets, sorted.
- **A file name as a home mark.** "Has `account.json`" also matched another program's settings file. Check the contents, and let a destructive command delete only names it writes.
- **A format raise must come before the data moves.** Chats moved to logs before `account.json` said format 2; a save that stopped halfway left a home an older binary would read as empty.
- **Offline paths of an update screen.** The screen asked the network before applying an update that was already waiting.

The eighteenth round (three fresh agents on 2026-12-18, production readiness, code `dcd793a`) found no blockers; the server had nothing to report. What the clients' readers found, all reproduced again:

- **Can a broken release be replaced?** The PWA's worker keeps serving the approved shell, and only a running page approves a newer one. A release that fails at start-up (or a shell cached from a half-copied deploy) leaves installed apps on it for ever, with no Update button on the fatal screen. Test the update path from a version that does not start.
- **Which copy of a duplicate id decides?** The console client's `file local --delete` asked whether *any* record with a message id was still held, while the view shows only the first; a contact reusing the id deleted the only local copy. Decide from the record the user sees, or keep when in doubt.
- **A change dropped in a background loop, reported as done.** The PWA's blob loop dropped an entry that did not fit and `addEntry` still said ok: the chat lived on this device only. The console client refuses before creating boxes; compare the two clients on every limit.
- **Trim after the cut, not before.** A file name cut to 255 bytes could end in a dot or a space, which the draft forbids.

Version 2 of the console client (replies, quotes, reactions) went through four steps on 2026-12-31: four fresh agents with different angles (protocol and hostile input; state over time; a user with only the README; the whole client with a random walk), two readers of the fixes, one more reader beside one agent on the whole client with version 1 homes, and a last reader. Blockers: one, then none. What was new:

- **Different angles, not the same brief four times.** Only the "state over time" agent found the blocker ([histories-kept-by-older-clients.md](histories-kept-by-older-clients.md)); three of four found the same fault in the output.
- **A fix for the values the report names leaves their siblings.** Quoting authors left titles, then the inviter's name, then the title of a history: [hostile-text-in-output.md](hostile-text-in-output.md).
- **A walk against a model written from the draft** found two faults of version 1 that all earlier rounds had passed: joining a group again while the `leave` waits, and `listen` counting a cut-off join as read.
- **Arguments that are not UTF-8** were missed by all nine agents and found by the review on GitHub: a quoted part cut inside a letter (`head -c`) is in the text by its bytes, but the JSON writer replaces the broken bytes, so nobody saw the quote. Every new argument that ends up in a message needs `checkText`, also when it is compared with a text that is known to be good.
- **A test with a time limit needs its mutation too.** The test against a slow substring search passed with `strings.Contains` (0.8 s, limit 1 s) until the text was made twice as long.

Version 2 of the PWA, the same day: again four fresh agents with different angles (protocol and hostile input; state over time; the interface in a real browser; regressions and both clients together), 9 to 20 minutes each. One blocker, ten faults to fix. What was new:

- **An `await` put into a loop that had none.** The start-up read each chat's record without a pause; the new "read old answers again" waited inside that loop, so the account's box could finish syncing in between, took the chats not read yet for new ones and wrote empty records over them: groups lost their members and names for good. Instant memory storage hides it; `slowStorage()` in `clients/freesia-pwa/test/helpers.js` gives every call a few ms. Ask of every new `await`: who may run now that could not before, and what do they find half made?
- **A name others chose, shown in a new place.** The author line said "Mom (Eve)" for the contact Eve who calls herself "Mom"; the new cards and reactions said "Mom" alone. When a name appears in a new place, take the whole rule with it, not the name.
- **A warning that names people: read it as the victim.** "Forged: this message claims to come from Bob" named the forger as the one who did not write it, since version 1, and a test asserted the sentence. Compare each warning's sentence with what the core puts into it.
- **A limit in the chat, none in its copy.** 50 reactions of one sender in the chat, all of them in the archive made from it, with quadratic work.
- **A smooth scroll is cancelled by whatever sets the scroll position,** here the older messages read on the way. A jump to a message goes there at once.
- **Second and third round, readers of the fixes:** the fix of the blocker moved the fault to a neighbour (`resume()`, called by the connection, ran in the same half-made state), and making `init()` wait for `resume()` let one refused write (a full disk) keep the app from starting. A call that moves from "in the background" to "awaited" brings its failures along.
- **`busy(button, fn)` answers at once while the button is busy.** A loop `while (…) await showOlder()` around it spun on microtasks and froze the page. A loop that waits for progress ends when a pass made none.
- **A condition for "not yet" needs a way out for every member.** "The chat stays unread while reactions wait to be seen" never ended for a reaction whose message shows nothing any more. For each thing waited for, ask what happens when it can no longer come.
- **Speed has no failing test.** Two hidden icon buttons in each bubble and one `:has()` on the chat screen made scrolling up through a long chat three to five times slower, and nothing failed. After any change to what a bubble is made of, scroll up through a few thousand messages in the old and the new version (Playwright, `Performance.getMetrics`, `RecalcStyleDuration`).
- **The feed is a live region:** an element made anew with the same content is read out again. Change only what changed.
- **Shared test server:** hundreds of accounts of one reviewer used up the invite code's boxes for the others. Raise `max_boxes` of the dev server's code first (`PATCH /admin/v1/invites/1`).

Two fresh readers of the eighteenth round's fixes (8 and 12 minutes) found each fix right and each one short of its whole fault:

- **A room check must count the work in flight.** "Does one more entry fit?" passed for two chats made at once (or offline one after the other), since an entry is queued only once its boxes exist. Count what is being made, and let the dropped change answer its caller with an error instead of an event only.
- **A memory fix of one reader: list every reader of the same file.** Streaming `import` and `imported` left `import` of a ZIP, `attach`, `imported N --delete` and the history kept for a deleted chat reading the whole tree; the architecture already claimed otherwise.
- **A flag set only by the new version.** The rescue watchdog waited for `freesiaStarted`, which an older `main.js` from a half-copied deploy never sets: it would cover a working app. Check what is on screen too (the loading logo).
- **A cut that serves a longer name.** A file name cut to 255 bytes became the end of a ZIP path with a `<seq>-` prefix: 260 bytes, refused when unpacked. Cut to what is left after the prefix.

## Source

The author's request: "start an independent agent for each of the server, the CLI and the PWA to self-review the code: is it ready to merge, are there critical bugs", 2026-12-15. For the draft itself see [spec-review-with-fresh-agents.md](spec-review-with-fresh-agents.md).
