# Bounding the memory of all connections together

## Situation

Before changing how the server queues frames, reads long frames or answers `get`; when clients get close code 1013 or wait for seconds; when a server with little memory is killed. Code: `server/internal/gateway/memory.go`.

## Essence

A limit per connection says nothing about the server: 32 MiB × 30 connections from one address ended a 1 GB server. One bound for all connections is needed, and what happens **at** the bound decides whether ordinary users notice an attack. Tried in this order on 2026-12-16, each measured with 12 slow clients reading 12 records of 1 MiB under a limit of 5 MiB:

1. Close the connection that holds most: it closed a newcomer that was storing its one record. Slow clients never finished (60 reconnections).
2. Close the one that gave nothing back for longest among the large holders: better, still 34 to 44 connections for 12 clients.
3. **Wait for room first**, at half of the limit, and close only what has stopped: 12 connections for 12 clients, nobody closed. This is what stays.

Waiting alone gives an attacker another weapon: clients that hold half of the limit and read nothing made every other request wait 5 s (48 records took 84 s). So those whose client has moved nothing for 10 s are closed as soon as somebody waits. Progress must be counted in pieces (32 KiB), not in whole records, or a slow phone looks like a stopped one.

A review of this on the same day found that the waiting version still closed honest clients. Every cause was in what counts as progress or as room, not in the idea:

- `r.Read(buf)` of coder/websocket fills the whole buffer (`io.ReadFull`), so progress counted after it came once per record: a 1 MiB upload at 60 KB/s counted as stopped. Read in pieces.
- The time a client spent waiting for the server's own room counted as its standstill, and frames under 32 KiB counted as no progress at all.
- The room reserved for an answer and the same records as frames were counted together for a moment, which passed the limit and closed somebody with nearly every `get`.
- The reader stopped queuing requests while memory was tight, so Pongs stayed unread and the client was dropped as lost.
- A few connections that send 32 KiB every 5 s never count as stopped and kept a `get` with nothing new waiting for 82 s. Now short answers do not wait, and after 30 s of waiting a client that is only slow is closed. (Letting the waiter go over the limit instead broke the bound: 55 MiB of 12.)

So test such a limiter with clients that are slow but **never stop**, in both directions, with small records as well as large ones: the first tests had only clients that were fast or had stopped.

## Pitfalls

- A frame sent to many subscribers is in memory once: count it once, or a busy group closes its own members.
- A request that waits for the database must not hold its room, or a long outage closes healthy connections.
- Frames too short to wait for room add up too: 250 unfinished ones of 50 KiB.
- The gateway counts WebSockets only. 10,000 TLS connections that never ask for one held 900 MB; the listener counts those (`countedListener`).
- Go's `crypto/tls` reads a first handshake message of up to 64 KiB and takes several times that: three addresses with 2000 unfinished ones each restarted a server with 1 GB. `maxHandshakeBytes` (8 KiB, in `internal/platform/net.go`) ends them. Measure an attacker who stays just **below** a new limit, not the old attack: against a limit of 16 KiB the old one took 23 MB and the adapted one, from 6 addresses, still restarted the server; against 8 KiB it took 814 MB. The floor, 12,000 connections that send 100 bytes, is 424 MB.
- Write the mutation first: a test of "memory stays bounded" passed with the closing switched off, since waiting alone kept the bound.
- Not only frames take memory. A subscription (a live `get`) is about 420 bytes in the maps of the connection and the gateway (measured with `runtime.MemStats` over 1,000,000 of them); 5000 per connection over many connections are hundreds of MB with no frame waiting. Each counts `subCost` (512) in `seats.go`, the budget it shares with the connections: taken in `subscribe` (called by `addSub`), given back in `gone()`, in the error path of `execGet`, and all at once in `cleanup()`, which drops the queues first and then clears `c.subs`, so that a late `gone` gives nothing back twice. Over the budget a connection that already holds 1000 (the draft's floor) is refused a new one, with `limit` and no `retry`; one within the 1000 makes room after its `get` succeeded (`fit`), by closing a connection of the address that takes most. Room for a new connection is made only once its first request is accepted (`seated`, before `hi`): at the upgrade a stranger with no token would otherwise close others. Until then it counts apart (`waiting`), never in what room is made for: counted with the others, thousands of upgrades from strangers' /64s filled the budget, and every honest newcomer then closed another honest user (review 13, `TestWaitingStrangers`). When only waiting ones make the budget full, `admit` refuses the address that has most of them, not the seated address that takes most (else strangers kept users' reconnects out), and a connection is seated only after `hi`, so one closed for room gets 1013, never the 1008 the PWA takes for a refused box. `seats.close` is a field so that unit tests (`seats_test.go`) record victims instead of closing sockets: the e2e tests had left three lines of this logic unchecked (a mutation of each passed). Tests: `TestSubscriptionsCount` (`Subscribed()` back to 0 after every connection closes, `Queued()` 0 meanwhile).
- Do not count subscriptions in the frame budget. Tried in the eleventh review and refuted by a fresh reader: subscriptions live as long as their connection, frames only for a moment. Counted together, the subscriptions alone kept the total above the limit, so the eviction closed a connection with 1013, its client came back and subscribed again, and so on forever; and idle subscribers, who hold much and move nothing, were picked as the stalled ones. Anything long-lived needs a budget of its own. Since review 12 that budget is `gateway/seats.go` (connections and subscriptions together); the author chose that when it is full the address that takes most gives way: a connection of it is closed with 1013 (a newcomer from that address itself gets 429), and the 1000 subscriptions per connection that the draft requires stay unrefusable ("we will not remove the rule"). Room is made only after a subscription's `get` succeeded: a `get` with a wrong token must close nobody (a first version closed another client's connection that way).

## How to verify

`go test -race -run 'Memory|Tight|SlowClients|FewKeep|Shared|WaitingGets|ShortFrames|LiveRecords|Seats|SubscriptionsCount' ./internal/e2e`. In a container with `--memory 1g`: 200 connections that ask and do not read took about 300 MB, and another client's small records went through without delay.

## What one idle connection costs (measured 2026-12-18)

The frame budget (`memory.go`, `Options.MaxQueued`; no variable sets it) does not count the connections themselves; since review 12 `seats.go` counts them, at 96 KiB each (the resident memory measured with TLS below, rounded up: counting the 61 KiB live heap would let a full budget outgrow a 1 GB machine together with PostgreSQL). Server RSS on macOS arm64, Go 1.26, every connection idle with 10 subscriptions, one client on 127.0.0.1:

| Connections | TLS | `GOMEMLIMIT` | RSS |
|---|---|---|---|
| 1000 | off | none | 84 MB |
| 4000 | off | none | 259–275 MB |
| 10000 | off | none | 621 MB |
| 10000 | on (`FREESIA_TLS=files`) | none | 842 MB |
| 10000 | off | 400MiB | 509 MB |
| 10000 | on | 400MiB | 639 MB |

So about 48 KB live per connection without TLS and 61 KB with it; without a memory limit the garbage adds a third. A heap and goroutine profile of 4000 connections: 4 goroutines each (the reader inside coder/websocket, `work`/`next`, `writer`, `pinger`), net/http's bufio reader and writer (4 KB each) kept by coder/websocket, stacks about a third of RSS. A subscription costs about 200 B (`subscribe` + `addSub` in the profile).

How: the twelfth review's probe (a Go client that creates boxes, opens N WebSockets and subscribes each to S boxes, then the script reads `ps -o rss=`). Run the server with `FREESIA_LIMIT_CONNECTIONS_PER_MINUTE` and `_BURST` raised (before review 12 also `FREESIA_LIMIT_CONNECTIONS_OPEN`, now gone); for TLS give it a self-signed certificate for `IP:127.0.0.1` with `FREESIA_TLS=files` and let the client skip verification. For a profile add a file with `import _ "net/http/pprof"` and `go http.ListenAndServe("127.0.0.1:PORT", nil)` to a copy of `cmd/freesia`, then `curl .../debug/pprof/heap?gc=1` and `go tool pprof -top`. 10 000 connections from one client need no `ulimit` change on macOS (the shell's is 1048576, `kern.maxfilesperproc` 245760).
