package e2e

// Limits that fire, the server-wide storage limit, unknown fields, the
// default root page and a restart (plan, sections 4.4 and 8).

import (
	"context"
	"io"
	"net/http"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/iiw/freesia-messenger/server/internal/gateway"
	"github.com/iiw/freesia-messenger/server/internal/push"
)

func limitedBy(t *testing.T, m map[string]any, what string) {
	t.Helper()
	if m["t"] != "err" || m["code"] != "limit" || num(m["retry"]) <= 0 {
		t.Fatalf("%s: expected err limit with retry, got %v", what, m)
	}
}

// Each per-address rate limit fires once its burst is spent.
func TestRateLimitsFire(t *testing.T) {
	low := gateway.Limits{ConnPerMinute: 1, ConnBurst: 3, FailPerMinute: 1, FailBurst: 2, PutPerSecond: 1, PutBurst: 3}

	t.Run("put", func(t *testing.T) {
		e := setup(t, gateway.Options{Limits: low})
		code := e.newCode(t, nil, nil)
		c := dial(t, e)
		s := newSecret()
		for i := 0; i < 3; i++ {
			if m := c.answer(c.put(s, record(10), map[string]any{"invite": code})); m["t"] != "ok" {
				t.Fatalf("put %d: %v", i, m)
			}
		}
		limitedBy(t, c.answer(c.put(s, record(10), nil)), "4th put")
		// reading is not limited by puts
		if m := c.answer(c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "after": 3})); m["t"] != "end" {
			t.Errorf("get after the put limit: %v", m)
		}
	})

	t.Run("failed checks", func(t *testing.T) {
		e := setup(t, gateway.Options{Limits: low})
		code := e.newCode(t, nil, nil)
		c := dial(t, e)
		s := newSecret()
		c.answer(c.put(s, record(10), map[string]any{"invite": code}))
		wrong := map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(make([]byte, 32))}
		for i := 0; i < 2; i++ {
			if m := c.answer(c.request(wrong)); m["code"] != "denied" {
				t.Fatalf("wrong token %d: %v", i, m)
			}
		}
		limitedBy(t, c.answer(c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:])})), "after two failed checks")
		// and a new connection from the address is refused
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, resp, err := websocket.Dial(ctx, e.url, nil)
		if err == nil || resp == nil || resp.StatusCode != http.StatusTooManyRequests {
			t.Errorf("new connection after failed checks: %v %v", err, resp)
		}
	})

	t.Run("connections", func(t *testing.T) {
		e := setup(t, gateway.Options{Limits: low})
		for i := 0; i < 3; i++ {
			dial(t, e)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, resp, err := websocket.Dial(ctx, e.url, nil)
		if err == nil || resp == nil || resp.StatusCode != http.StatusTooManyRequests {
			t.Fatalf("4th connection: %v %v", err, resp)
		}
		body, _ := io.ReadAll(resp.Body)
		if len(body) != 0 || resp.Header.Get("Server") != "" {
			t.Errorf("the 429 shows something: %q %v", body, resp.Header)
		}
	})
}

// Past the server-wide storage limit new records get limit; deleting
// records makes room again.
func TestStorageLimit(t *testing.T) {
	storageLimit = 1000
	t.Cleanup(func() { storageLimit = 0 })
	e := setup(t, gateway.Options{})
	a, b := e.newCode(t, nil, nil), e.newCode(t, nil, nil)
	c := dial(t, e)
	s1, s2 := newSecret(), newSecret()
	if m := c.answer(c.put(s1, record(600), map[string]any{"invite": a})); m["t"] != "ok" {
		t.Fatalf("first: %v", m)
	}
	// another code, same server: the limit is the server's
	if m := c.answer(c.put(s2, record(600), map[string]any{"invite": b})); m["code"] != "limit" {
		t.Fatalf("over the server's limit: %v", m)
	}
	if m := c.answer(c.put(s1, record(300), nil)); m["t"] != "ok" {
		t.Fatalf("within the limit: %v", m)
	}
	if m := c.answer(c.request(map[string]any{"t": "del", "box": b64(s1.id[:]), "token": b64(s1.token[:]), "upto": 1})); m["t"] != "ok" {
		t.Fatalf("del: %v", m)
	}
	if m := c.answer(c.put(s2, record(600), map[string]any{"invite": b})); m["t"] != "ok" {
		t.Errorf("after deleting: %v", m)
	}
}

// A request with members this version does not know is served as if
// they were absent (draft, section "Compatibility").
func TestUnknownFieldsIgnored(t *testing.T) {
	e := setup(t, gateway.Options{})
	code := e.newCode(t, nil, nil)
	c := dial(t, e)
	s := newSecret()
	future := map[string]any{"invite": code, "zzz": 1, "future": map[string]any{"a": []any{1, "x"}}}
	if m := c.answer(c.put(s, record(10), future)); m["t"] != "ok" {
		t.Fatalf("put: %v", m)
	}
	n := c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "colour": "green", "sub": true})
	m := c.next()
	if m["t"] != "rec" || num(m["seq"]) != 1 {
		t.Fatalf("get: %v", m)
	}
	if m := c.answer(n); m["t"] != "end" {
		t.Errorf("end: %v", m)
	}
}

// Without a configured page the root is an empty page; other paths are
// 404 with no body.
func TestEmptyRootPage(t *testing.T) {
	e := setup(t, gateway.Options{})
	for _, tc := range []struct {
		method, path string
		status       int
	}{{"GET", "/", 200}, {"HEAD", "/", 200}, {"GET", "/index.html", 404}, {"POST", "/", 404}} {
		req, _ := http.NewRequest(tc.method, e.srv.URL+tc.path, nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != tc.status || len(body) != 0 || resp.Header.Get("Server") != "" {
			t.Errorf("%s %s: %d %q %v", tc.method, tc.path, resp.StatusCode, body, resp.Header)
		}
	}
}

// A restarted server serves what was stored before, numbers new records
// after them, and keeps the quotas.
func TestRestart(t *testing.T) {
	e := setup(t, gateway.Options{})
	maxBoxes := int64(2)
	code := e.newCode(t, &maxBoxes, nil)
	c := dial(t, e)
	s := newSecret()
	for i := 0; i < 3; i++ {
		c.answer(c.put(s, record(10+i), map[string]any{"invite": code}))
	}
	c.answer(c.request(map[string]any{"t": "del", "box": b64(s.id[:]), "token": b64(s.token[:]), "upto": 1}))
	c.ws.CloseNow()
	e.srv.Close()
	e.admin.Close()

	e = serveOn(t, e.pool, gateway.Options{}, push.Options{})
	c = dial(t, e)
	n := c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:])})
	var seqs []int64
	for {
		m := c.next()
		if m["t"] == "hi" {
			continue
		}
		if m["t"] == "rec" {
			seqs = append(seqs, num(m["seq"]))
			continue
		}
		if m["t"] != "end" || num(m["n"]) != n || num(m["head"]) != 3 {
			t.Fatalf("end: %v", m)
		}
		break
	}
	if len(seqs) != 2 || seqs[0] != 2 || seqs[1] != 3 {
		t.Errorf("records after a restart: %v", seqs)
	}
	if m := c.answer(c.put(s, record(10), nil)); m["t"] != "ok" || num(m["seq"]) != 4 {
		t.Errorf("put after a restart: %v", m)
	}
	c.answer(c.put(newSecret(), record(10), map[string]any{"invite": code}))
	if m := c.answer(c.put(newSecret(), record(10), map[string]any{"invite": code})); m["code"] != "limit" {
		t.Errorf("the quota of 2 boxes after a restart: %v", m)
	}
}
