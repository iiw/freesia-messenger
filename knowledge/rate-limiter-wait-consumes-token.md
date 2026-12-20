# golang.org/x/time/rate: Reserve then Cancel does not give the token back

## Situation

Code that wants to know "would this key be rate-limited now?" without taking a token, written as:

```go
r := lim.Reserve()
d := r.Delay()
r.Cancel()
```

Symptom in Freesia: after about 20 ordinary requests from one address, the server answered every request with `err limit retry≈6000` and every WebSocket upgrade with HTTP 429, although nothing had failed. `server/internal/platform/ratelimit.go`, `Limiter.Wait`, was called on every upgrade and every request to check the failed-checks bucket.

## Essence

`Reservation.Cancel` restores tokens only while the reservation's time to act is still in the future. A reservation with no delay acts "now", which is already past when `Cancel` runs, so the token stays taken: every check counts as an event.

## Solution

Read the bucket instead of reserving:

```go
tokens := lim.Tokens()
if tokens >= 1 {
	return 0
}
return time.Duration((1 - tokens) / float64(lim.Limit()) * float64(time.Second))
```

Reserve-then-Cancel is still correct when the delay is positive (the reservation lies in the future), as in `Limiter.Take`.

## How to verify

- `go test ./internal/platform/ -run TestWaitTakesNothing` (1000 checks, then a burst of 20 takes).
- `TestDefaultLimits` in `server/internal/e2e`: 60 requests and 25 connections from one address under `gateway.DefaultLimits`. The other e2e tests raise the limits, which is why they missed the bug.
- Both tests fail on the old `Wait` (checked by putting it back).

## Source

Found by the agent writing the PWA core, 2026-12-11, after the browser client got 429 from `server/scripts/dev.sh`; first suspected (wrongly) to be a client sending refused first requests.
