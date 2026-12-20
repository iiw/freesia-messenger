package push

// Subscriptions against the test database: a push service that says a
// subscription is gone, the limit on new endpoints per box from one
// address, and the limit on endpoints per box. Needs
// FREESIA_TEST_DATABASE_URL; without it the tests are skipped.

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/server/internal/platform"
	"github.com/iiw/freesia-messenger/server/internal/testdb"
)

func dbService(t *testing.T, opt Options) *Service {
	t.Helper()
	url := testdb.URL(t)
	ctx := context.Background()
	pool, err := platform.OpenDB(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	testdb.Reset(t, pool)
	if err := platform.Migrate(ctx, pool, platform.PlatformMigrations(), Migrations()); err != nil {
		t.Fatal(err)
	}
	priv, _, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	opt.Enabled, opt.PrivateKey = true, priv
	s, err := New(pool, opt, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func (s *Service) endpoints(t *testing.T, box [32]byte) map[string]bool {
	t.Helper()
	rows, err := s.pool.Query(context.Background(), `SELECT endpoint FROM push WHERE box=$1`, box[:])
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var ep string
		if err := rows.Scan(&ep); err != nil {
			t.Fatal(err)
		}
		out[ep] = true
	}
	return out
}

// A subscription the push service answers with 404, 410 or 403 is
// deleted; other answers keep it.
func TestExpiredSubscriptionsDeleted(t *testing.T) {
	s := dbService(t, Options{Hosts: []string{"fcm.googleapis.com"}})
	var mu sync.Mutex
	headers := map[string]http.Header{}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		headers[r.URL.Path] = r.Header.Clone()
		mu.Unlock()
		var code int
		fmt.Sscan(strings.TrimPrefix(r.URL.Path, "/"), &code)
		w.WriteHeader(code)
	}))
	defer srv.Close()
	// every push service host leads to the test server
	s.client = &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
		},
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}}
	box := [32]byte{1}
	ip := netip.MustParseAddr("192.0.2.1")
	codes := []int{201, 404, 410, 403, 500, 429}
	for _, c := range codes {
		if err := s.Subscribe(context.Background(), box, fmt.Sprintf("https://fcm.googleapis.com/%d", c), ip); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range codes {
		s.post(fmt.Sprintf("https://fcm.googleapis.com/%d", c), "https://fcm.googleapis.com")
	}
	got := s.endpoints(t, box)
	for _, c := range codes {
		ep := fmt.Sprintf("https://fcm.googleapis.com/%d", c)
		want := c != 404 && c != 410 && c != 403
		if got[ep] != want {
			t.Errorf("after %d the subscription is kept: %v", c, got[ep])
		}
	}
	h := headers["/201"]
	if h.Get("TTL") != ttl || h.Get("Topic") != topic || h.Get("Urgency") != "high" || !strings.HasPrefix(h.Get("Authorization"), "vapid t=") {
		t.Errorf("push headers %v", h)
	}
	// 429 makes the service wait
	s.mu.Lock()
	_, blocked := s.blocked["https://fcm.googleapis.com"]
	s.mu.Unlock()
	if !blocked {
		t.Error("429 did not block the push service")
	}
}

// One address adds at most 10 new endpoints to a box an hour; a box
// holds at most maxPerBox endpoints.
func TestEndpointLimits(t *testing.T) {
	s := dbService(t, Options{Hosts: []string{"fcm.googleapis.com"}})
	ctx := context.Background()
	box := [32]byte{2}
	ip := netip.MustParseAddr("192.0.2.1")
	ep := func(i int) string { return fmt.Sprintf("https://fcm.googleapis.com/ep/%d", i) }
	for i := 0; i < 10; i++ {
		if err := s.Subscribe(ctx, box, ep(i), ip); err != nil {
			t.Fatalf("endpoint %d: %v", i, err)
		}
	}
	var re RetryError
	if err := s.Subscribe(ctx, box, ep(10), ip); !errors.As(err, &re) || re.Retry <= 0 {
		t.Fatalf("an 11th endpoint from one address: %v", err)
	}
	if err := s.Subscribe(ctx, box, ep(3), ip); err != nil {
		t.Errorf("an endpoint already there: %v", err)
	}
	if err := s.Subscribe(ctx, box, ep(10), netip.MustParseAddr("192.0.2.2")); err != nil {
		t.Errorf("another address: %v", err)
	}
	if err := s.Subscribe(ctx, [32]byte{3}, ep(10), ip); err != nil {
		t.Errorf("another box: %v", err)
	}
	if err := s.Subscribe(ctx, box, "https://push.example.org/x", netip.MustParseAddr("192.0.2.3")); !errors.Is(err, ErrBad) {
		t.Errorf("a host not allowed: %v", err)
	}

	full := [32]byte{4}
	if _, err := s.pool.Exec(ctx, `INSERT INTO push(box, endpoint)
		SELECT $1, 'https://fcm.googleapis.com/full/' || g FROM generate_series(1, $2::int) g`, full[:], maxPerBox); err != nil {
		t.Fatal(err)
	}
	if err := s.Subscribe(ctx, full, ep(0), netip.MustParseAddr("192.0.2.4")); !errors.Is(err, ErrFull) {
		t.Errorf("a full box: %v", err)
	}
}

// A push with off removes the pair: records stored after it push nothing
// to that endpoint, now or after a delay.
func TestPushOffStopsPushes(t *testing.T) {
	s := dbService(t, Options{Hosts: []string{"fcm.googleapis.com"}})
	sent := make(chan string, 10)
	s.deliver = func(endpoint, _ string) { sent <- endpoint }
	s.gap = 0
	ctx := context.Background()
	box := [32]byte{3}
	const ep = "https://fcm.googleapis.com/fcm/send/x"
	offline := func(string) bool { return false }
	if err := s.Subscribe(ctx, box, ep, netip.MustParseAddr("192.0.2.1")); err != nil {
		t.Fatal(err)
	}
	s.pushRecord(box, offline)
	select {
	case <-sent:
	case <-time.After(10 * time.Second):
		t.Fatal("no push while on")
	}
	if err := s.Unsubscribe(ctx, box, ep); err != nil {
		t.Fatal(err)
	}
	s.pushRecord(box, offline)
	s.mu.Lock() // a push would wait in the lane or have a sender
	for host, l := range s.lanes {
		if len(l.queue) > 0 {
			t.Errorf("a push to %s after off", host)
		}
	}
	s.mu.Unlock()
	if len(sent) > 0 {
		t.Fatalf("a push after off: %v", <-sent)
	}
	if s.subscribed(ep) {
		t.Error("a delayed push would still be sent")
	}
}

// A push service that refuses pushes is named in the log once, without
// the endpoint, until it accepts one again.
func TestRefusedPushesLogged(t *testing.T) {
	var buf bytes.Buffer
	s := &Service{log: slog.New(slog.NewTextHandler(&buf, nil)), refused: map[string]int{}, failed: map[string]int{}}
	for _, status := range []int{201, 410, 429, 401, 401, 400, 201, 400} {
		s.noteStatus("https://push.example.org", status)
	}
	if n := strings.Count(buf.String(), "refuses pushes"); n != 3 {
		t.Errorf("%d lines for 401, 400 and 400 after a success:\n%s", n, &buf)
	}
}
