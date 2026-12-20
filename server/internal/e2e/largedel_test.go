package e2e

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/iiw/freesia-messenger/server/internal/box"
	"github.com/iiw/freesia-messenger/server/internal/gateway"
	"github.com/iiw/freesia-messenger/server/internal/push"
)

// More large deletions at once than the pool has connections take half of
// them: everybody else's messages and small deletions go on, also those of
// boxes whose ids begin alike. Held back by a lock on their boxes, the
// deletions last as long as the test needs.
func TestLargeDeletionsLeaveThePool(t *testing.T) {
	url := os.Getenv("FREESIA_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("FREESIA_TEST_DATABASE_URL is not set")
	}
	sep := "?"
	if strings.Contains(url, "?") {
		sep = "&"
	}
	e := startAt(t, url+sep+"pool_max_conns=4", gateway.Options{}, push.Options{})
	ctx := context.Background()
	mallory, alice := e.newCode(t, nil, nil), e.newCode(t, nil, nil)

	holder, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Close(ctx)
	var big []secret
	for i := range 5 {
		s := newSecret()
		big = append(big, s)
		if _, err := e.boxes.Put(ctx, box.PutRequest{Box: s.id, Token: s.token, Invite: &mallory, Record: record(10)}); err != nil {
			t.Fatal(err)
		}
		// large by its bytes, or by the number of its records
		sql := `UPDATE boxes SET bytes = 100 << 20 WHERE id = $1`
		if i > 0 && i < 4 {
			sql = `INSERT INTO records(box, seq, ts, size, data) SELECT $1, g, 0, 1, 'x' FROM generate_series(2, 10001) g`
		}
		if _, err := e.pool.Exec(ctx, sql, s.id[:]); err != nil {
			t.Fatal(err)
		}
	}
	lock, err := holder.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lock.Exec(ctx, `SELECT 1 FROM boxes WHERE invite = (SELECT invite FROM boxes WHERE id = $1) FOR UPDATE`, big[0].id[:]); err != nil {
		t.Fatal(err)
	}

	del := func(ctx context.Context, s secret) chan error {
		done := make(chan error, 1)
		go func() { done <- e.boxes.Del(ctx, s.id, s.token, nil, nil) }()
		return done
	}
	first := del(ctx, big[0])
	waitBlocked(t, e)

	quick, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	store := func(s secret, code string) {
		t.Helper()
		for range 2 {
			if _, err := e.boxes.Put(quick, box.PutRequest{Box: s.id, Token: s.token, Invite: &code, Record: record(100)}); err != nil {
				t.Fatalf("another user's message: %v", err)
			}
		}
	}
	makeLarge := func(s secret) {
		t.Helper()
		if _, err := e.pool.Exec(quick, `UPDATE boxes SET bytes = 100 << 20 WHERE id = $1`, s.id[:]); err != nil {
			t.Fatal(err)
		}
	}
	within := func(what string, done chan error, want error) {
		t.Helper()
		select {
		case err := <-done:
			if !errors.Is(err, want) {
				t.Errorf("%s: %v", what, err)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("%s waits for somebody else's", what)
		}
	}
	// one long deletion does not hold up another user's
	other := newSecret()
	store(other, alice)
	makeLarge(other)
	within("another user's large deletion", del(ctx, other), nil)

	var rest []chan error
	for _, s := range big[1:4] {
		rest = append(rest, del(ctx, s))
	}
	time.Sleep(300 * time.Millisecond) // time for these to take what they can
	leaving, leave := context.WithCancel(ctx)
	left := del(leaving, big[4])
	time.Sleep(100 * time.Millisecond)

	a := newSecret()
	a.id[0], a.id[1] = big[0].id[0], big[0].id[1]
	store(a, alice)
	makeLarge(a) // what counts is how much is deleted, and whether anything is
	part := func(upto int64) chan error {
		done := make(chan error, 1)
		go func() { done <- e.boxes.Del(ctx, a.id, a.token, &upto, nil) }()
		return done
	}
	within("another user's small deletion", part(1), nil)
	within("a deletion beyond the head", part(99), box.ErrBad)

	leave() // a client that leaves before its turn keeps its place
	if err := lock.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	for i, done := range append(rest, left, first) {
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("deletion %d: %v", i, err)
			}
		case <-time.After(30 * time.Second):
			t.Fatalf("deletion %d never ended", i)
		}
	}
	for i, s := range big {
		if a, err := e.boxes.Authenticate(ctx, s.id, s.token); err != nil || a.Exists {
			t.Errorf("box %d: exists %v, %v", i, a.Exists, err)
		}
	}
}
