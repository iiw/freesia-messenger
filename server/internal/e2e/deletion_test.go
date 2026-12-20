package e2e

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/server/internal/gateway"
)

// holdBox locks the row of a box, as a slow transaction would, until the
// returned function is called.
func holdBox(t *testing.T, e *env, s secret) (release func()) {
	t.Helper()
	tx, err := e.pool.Begin(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(context.Background(), `SELECT 1 FROM boxes WHERE id=$1 FOR UPDATE`, s.id[:]); err != nil {
		t.Fatal(err)
	}
	return func() { tx.Rollback(context.Background()) }
}

// waitBlocked waits until a statement in the database waits for a lock.
func waitBlocked(t *testing.T, e *env) {
	t.Helper()
	for range 500 {
		var n int
		if err := e.pool.QueryRow(context.Background(), `SELECT count(*) FROM pg_stat_activity
			WHERE datname=current_database() AND wait_event_type='Lock'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n > 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("nothing waits for the box")
}

func (e *env) records(t *testing.T, s secret) (n int) {
	t.Helper()
	if err := e.pool.QueryRow(context.Background(), `SELECT count(*) FROM records WHERE box=$1`, s.id[:]).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// A deletion goes on when its client leaves: one of many gigabytes takes
// longer than a client waits.
func TestDelOutlivesItsClient(t *testing.T) {
	e := setup(t, gateway.Options{})
	s := newSecret()
	c := dial(t, e)
	c.answer(c.put(s, record(10), map[string]any{"invite": e.newCode(t, nil, nil)}))
	release := holdBox(t, e, s)
	defer release()
	c.request(map[string]any{"t": "del", "box": b64(s.id[:]), "token": b64(s.token[:])})
	waitBlocked(t, e)
	c.ws.CloseNow()
	for range 500 { // until the server has noticed
		if e.gw.Connections() == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	release()
	for range 500 {
		if e.records(t, s) == 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Error("the deletion was given up with its connection")
}

// Deleting a code removes the records, which take the time, before it
// locks a box: writers would wait for the locks with the pool's connections.
func TestInviteDeleteLocksBoxesLast(t *testing.T) {
	e := setup(t, gateway.Options{})
	ctx := context.Background()
	inv, err := e.invites.Create(ctx, "leaked", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	s := newSecret()
	c := dial(t, e)
	c.answer(c.put(s, record(10), map[string]any{"invite": inv.Code}))
	release := holdBox(t, e, s)
	defer release()
	done := make(chan error, 1)
	go func() { done <- e.invites.Delete(ctx, inv.ID) }()
	waitBlocked(t, e)
	if n := e.records(t, s); n != 0 {
		t.Errorf("the deletion waits for a box with %d records still to delete", n)
	}
	release()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	var boxes int
	if err := e.pool.QueryRow(ctx, `SELECT count(*) FROM boxes`).Scan(&boxes); err != nil || boxes != 0 {
		t.Errorf("%d boxes left (%v)", boxes, err)
	}
}

// While the deletion of an invite code holds the records of its boxes, a
// del of one of them answers limit at once instead of waiting with a
// connection of the pool: a few such dels left none for anybody else's
// messages (review 17). Once the records are free it deletes.
func TestDelDoesNotWaitForAnInviteDeletion(t *testing.T) {
	e := setup(t, gateway.Options{})
	ctx := context.Background()
	s := newSecret()
	c := dial(t, e)
	c.answer(c.put(s, record(10), map[string]any{"invite": e.newCode(t, nil, nil)}))
	c.answer(c.put(s, record(10), nil))
	tx, err := e.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	// as the records statement of the invite's deletion does
	if _, err := tx.Exec(ctx, `SELECT 1 FROM records WHERE box=$1 FOR UPDATE`, s.id[:]); err != nil {
		t.Fatal(err)
	}
	for _, upto := range []any{1, nil} {
		start := time.Now()
		m := map[string]any{"t": "del", "box": b64(s.id[:]), "token": b64(s.token[:])}
		if upto != nil {
			m["upto"] = upto
		}
		a := c.answer(c.request(m))
		if a["t"] != "err" || a["code"] != "limit" || a["retry"] != float64(5000) {
			t.Fatalf("del upto %v: %v", upto, a)
		}
		if d := time.Since(start); d > 2*time.Second {
			t.Errorf("del upto %v answered after %v", upto, d)
		}
	}
	tx.Rollback(ctx)
	c.answer(c.request(map[string]any{"t": "del", "box": b64(s.id[:]), "token": b64(s.token[:]), "upto": 1}))
	if n := e.records(t, s); n != 1 {
		t.Errorf("%d records left, want 1", n)
	}
}

// The short lock wait of a del covers its records only. A put holds the
// row of its invite code until it commits; a del that waits for that row
// (here 400 ms, as a slow put or a queue of puts of one code would) waits,
// instead of being refused as if its code were being deleted (a reader of
// the review 17 fix).
func TestDelWaitsForTheInviteRow(t *testing.T) {
	e := setup(t, gateway.Options{})
	ctx := context.Background()
	code := e.newCode(t, nil, nil)
	a := newSecret()
	c := dial(t, e)
	c.answer(c.put(a, record(10), map[string]any{"invite": code}))
	c.answer(c.put(a, record(10), nil))
	var inv int64
	if err := e.pool.QueryRow(ctx, `SELECT invite FROM boxes WHERE id=$1`, a.id[:]).Scan(&inv); err != nil {
		t.Fatal(err)
	}
	tx, err := e.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT 1 FROM invites WHERE id=$1 FOR UPDATE`, inv); err != nil {
		t.Fatal(err)
	}
	go func() { time.Sleep(400 * time.Millisecond); tx.Rollback(ctx) }()
	ans := c.answer(c.request(map[string]any{"t": "del", "box": b64(a.id[:]), "token": b64(a.token[:]), "upto": 1}))
	if ans["t"] != "ok" {
		t.Errorf("a del waiting for its code's row was refused: %v", ans)
	}
	if n := e.records(t, a); n != 1 {
		t.Errorf("%d records left, want 1", n)
	}
}

// An operator whose invite deletion seemed to hang runs it again. The
// rerun waits in memory for the first one, not for the records' locks with
// a connection of the pool: three reruns took every connection of a small
// pool (a reader of the review 17 fix).
func TestInviteDeleteRerunTakesNoConnection(t *testing.T) {
	e := setup(t, gateway.Options{})
	ctx := context.Background()
	inv, err := e.invites.Create(ctx, "rerun", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	a := newSecret()
	c := dial(t, e)
	c.answer(c.put(a, record(10), map[string]any{"invite": inv.Code}))
	// a record held by an outside transaction keeps the first deletion
	// waiting at its first statement
	tx, err := e.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT 1 FROM records WHERE box=$1 FOR UPDATE`, a.id[:]); err != nil {
		t.Fatal(err)
	}
	waiting := func() (n int) {
		if err := e.pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE wait_event_type='Lock' AND query LIKE 'DELETE FROM records WHERE box IN%'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	var wg sync.WaitGroup
	del := func() {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := e.invites.Delete(ctx, inv.ID); err != nil {
				t.Error(err)
			}
		}()
	}
	del()
	for deadline := time.Now().Add(10 * time.Second); waiting() < 1; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the first deletion never waited for the held record")
		}
	}
	del()
	del()
	// the old code had the reruns waiting within milliseconds; nothing
	// marks a rerun that waits in memory, so this watches for a second
	most := 0
	for end := time.Now().Add(time.Second); time.Now().Before(end) && most <= 1; time.Sleep(20 * time.Millisecond) {
		most = max(most, waiting())
	}
	tx.Rollback(ctx)
	wg.Wait()
	if most > 1 {
		t.Errorf("%d deletions waited for the records with a connection each", most)
	}
	if n := e.records(t, a); n != 0 {
		t.Errorf("%d records left", n)
	}
}
