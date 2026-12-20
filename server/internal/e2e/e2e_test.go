// Package e2e tests the whole server through its WebSocket transport and
// admin API against a real PostgreSQL. Set FREESIA_TEST_DATABASE_URL to
// an empty database the tests may fill; without it they are skipped.
package e2e

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/iiw/freesia-messenger/server/internal/admin"
	"github.com/iiw/freesia-messenger/server/internal/box"
	"github.com/iiw/freesia-messenger/server/internal/gateway"
	"github.com/iiw/freesia-messenger/server/internal/invite"
	"github.com/iiw/freesia-messenger/server/internal/platform"
	"github.com/iiw/freesia-messenger/server/internal/push"
	"github.com/iiw/freesia-messenger/server/internal/testdb"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/blake2b"
)

const secretPath = "/test-secret-path-0123456789abcdef"

type env struct {
	pool    *pgxpool.Pool
	invites *invite.Service
	boxes   *box.Service
	gw      *gateway.Gateway
	srv     *httptest.Server
	admin   *httptest.Server
	url     string
	logs    *logBuffer // what the modules logged
}

// logBuffer keeps log lines for a test to read.
type logBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *logBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *logBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// setup starts a server with push off over a clean database. before runs
// on the event bus ahead of the modules' handlers, so its handlers run
// first.
func setup(t *testing.T, opt gateway.Options, before ...func(*platform.Bus)) *env {
	t.Helper()
	return start(t, opt, push.Options{}, before...)
}

// start is setup with the given push options, wired as in cmd/freesia.
func start(t *testing.T, opt gateway.Options, pushOpt push.Options, before ...func(*platform.Bus)) *env {
	t.Helper()
	return startAt(t, testdb.URL(t), opt, pushOpt, before...)
}

// startAt is start with the database at url.
func startAt(t *testing.T, url string, opt gateway.Options, pushOpt push.Options, before ...func(*platform.Bus)) *env {
	t.Helper()
	ctx := context.Background()
	pool, err := platform.OpenDB(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	testdb.Reset(t, pool)
	return serveOn(t, pool, opt, pushOpt, before...)
}

// storageLimit is the server-wide storage limit of the next server a
// test starts; 0 means none.
var storageLimit int64

// serveOn starts the modules and the server over pool, migrating it as
// cmd/freesia does at every start.
func serveOn(t *testing.T, pool *pgxpool.Pool, opt gateway.Options, pushOpt push.Options, before ...func(*platform.Bus)) *env {
	t.Helper()
	if err := platform.Migrate(context.Background(), pool, platform.PlatformMigrations(), invite.Migrations(),
		box.Migrations(), push.Migrations()); err != nil {
		t.Fatal(err)
	}
	logs := &logBuffer{}
	log := slog.New(slog.NewTextHandler(logs, nil))
	bus := platform.NewBus()
	for _, f := range before {
		f(bus)
	}
	e := &env{pool: pool, logs: logs}
	e.invites = invite.New(pool, bus, 1000, 50<<30)
	e.boxes = box.New(pool, bus, storageLimit, log)
	pushes, err := push.New(pool, pushOpt, log)
	if err != nil {
		t.Fatal(err)
	}
	opt.SecretPath = secretPath
	if opt.Limits == (gateway.Limits{}) {
		opt.Limits = gateway.Limits{ConnPerMinute: 100000, ConnBurst: 10000, FailPerMinute: 100000,
			FailBurst: 10000, PutPerSecond: 100000, PutBurst: 10000}
	}
	if opt.FirstTimeout == 0 {
		opt.FirstTimeout = 2 * time.Second
	}
	e.gw = gateway.New(opt, e.boxes, e.invites, pushes, log)
	platform.Subscribe(bus, e.boxes.InviteDeleted)
	platform.Subscribe(bus, e.gw.RecordAppended)
	platform.Subscribe(bus, e.gw.BoxesDeleted)
	platform.Subscribe(bus, func(e box.BoxesDeleted) { pushes.BoxesDeleted(e.Boxes) })
	e.srv = httptest.NewServer(e.gw)
	t.Cleanup(e.srv.Close)
	e.url = "ws" + strings.TrimPrefix(e.srv.URL, "http") + secretPath
	e.admin = httptest.NewServer(admin.New(strings.Repeat("t", 40), admin.Deps{
		Invites:      e.invites,
		CountBoxes:   e.boxes.Count,
		DatabaseSize: func(ctx context.Context) (int64, error) { return platform.DatabaseSize(ctx, pool) },
		Connections:  e.gw.Connections,
	}, log))
	t.Cleanup(e.admin.Close)
	return e
}

func (e *env) newCode(t *testing.T, maxBoxes, maxBytes *int64) string {
	inv, err := e.invites.Create(context.Background(), "test", maxBoxes, maxBytes)
	if err != nil {
		t.Fatal(err)
	}
	return inv.Code
}

// secret holds the derived values of a box secret.
type secret struct{ id, token [32]byte }

func derive(s []byte, purpose string) [32]byte {
	h, _ := blake2b.New256(s)
	h.Write([]byte("freesia/v1/" + purpose))
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

func newSecret() secret {
	s := make([]byte, 32)
	rand.Read(s)
	return secret{id: derive(s, "id"), token: derive(s, "token")}
}

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// client is a minimal protocol client for the tests. A background reader
// collects frames, since a read deadline would drop the connection.
type client struct {
	t      *testing.T
	ws     *websocket.Conn
	n      int64
	v      bool // the next request carries v
	frames chan inMsg
}

type inMsg struct {
	m   map[string]any
	rec []byte
	err error
}

func dial(t *testing.T, e *env) *client {
	c := dialUnread(t, e)
	c.readAll()
	return c
}

// dialUnread is dial for a client that reads nothing until readAll.
func dialUnread(t *testing.T, e *env) *client {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, e.url, nil)
	if err != nil {
		t.Fatal(err)
	}
	ws.SetReadLimit(4 << 20)
	t.Cleanup(func() { ws.CloseNow() })
	return &client{t: t, ws: ws, v: true, frames: make(chan inMsg, 1000)}
}

// readAll starts the background reader.
func (c *client) readAll() {
	go func() {
		for {
			typ, data, err := c.ws.Read(context.Background())
			if err != nil {
				c.frames <- inMsg{err: err}
				close(c.frames)
				return
			}
			var rec []byte
			if typ == websocket.MessageBinary {
				l := int(binary.BigEndian.Uint16(data))
				data, rec = data[2:2+l], data[2+l:]
			}
			var m map[string]any
			if err := json.Unmarshal(data, &m); err != nil {
				c.frames <- inMsg{err: err}
				continue
			}
			c.frames <- inMsg{m: m, rec: rec}
		}
	}()
}

func (c *client) next() map[string]any {
	c.t.Helper()
	m, rec, err := c.read(5 * time.Second)
	if err != nil {
		c.t.Fatal(err)
	}
	if rec != nil {
		m["record"] = rec
	}
	return m
}

var errTimeout = errors.New("no frame in time")

func (c *client) read(d time.Duration) (map[string]any, []byte, error) {
	select {
	case f, ok := <-c.frames:
		if !ok {
			return nil, nil, io.EOF
		}
		return f.m, f.rec, f.err
	case <-time.After(d):
		return nil, nil, errTimeout
	}
}

func (c *client) request(m map[string]any) int64 {
	c.n++
	m["n"] = c.n
	if c.v {
		m["v"] = 1
		c.v = false
	}
	data, _ := json.Marshal(m)
	if err := c.ws.Write(context.Background(), websocket.MessageText, data); err != nil {
		c.t.Fatal(err)
	}
	return c.n
}

func (c *client) putFrame(h map[string]any, record []byte) int64 {
	c.n++
	h["t"] = "put"
	h["n"] = c.n
	if c.v {
		h["v"] = 1
		c.v = false
	}
	hb, _ := json.Marshal(h)
	f := make([]byte, 2, 2+len(hb)+len(record))
	binary.BigEndian.PutUint16(f, uint16(len(hb)))
	f = append(append(f, hb...), record...)
	if err := c.ws.Write(context.Background(), websocket.MessageBinary, f); err != nil {
		c.t.Fatal(err)
	}
	return c.n
}

func (c *client) put(s secret, record []byte, extra map[string]any) int64 {
	h := map[string]any{"box": b64(s.id[:]), "token": b64(s.token[:])}
	for k, v := range extra {
		h[k] = v
	}
	return c.putFrame(h, record)
}

// answer reads frames until the answer to request n, skipping hi.
func (c *client) answer(n int64) map[string]any {
	c.t.Helper()
	for {
		m := c.next()
		if m["t"] == "hi" {
			continue
		}
		if num(m["n"]) == n {
			return m
		}
		c.t.Fatalf("unexpected frame %v while waiting for %d", m, n)
	}
}

func num(v any) int64 {
	f, _ := v.(float64)
	return int64(f)
}

func record(n int) []byte {
	r := make([]byte, n)
	rand.Read(r)
	r[0] = 1
	return r
}

// refused checks that the connection is closed with 1008 and no frame.
func refused(t *testing.T, c *client) {
	t.Helper()
	_, _, err := c.read(5 * time.Second)
	if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("expected a close with 1008 and no frame, got %v", err)
	}
	var ce websocket.CloseError
	if errors.As(err, &ce) && ce.Reason != "" {
		t.Fatalf("the close reason must be empty, got %q", ce.Reason)
	}
}

func TestSilentServer(t *testing.T) {
	e := setup(t, gateway.Options{RootPage: []byte("<p>hello</p>")})
	for _, tc := range []struct {
		path   string
		status int
		body   string
	}{{"/", 200, "<p>hello</p>"}, {"/x", 404, ""}, {secretPath, 404, ""}} {
		resp, err := http.Get(e.srv.URL + tc.path)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != tc.status || string(body) != tc.body {
			t.Errorf("%s: %d %q", tc.path, resp.StatusCode, body)
		}
		if resp.Header.Get("Server") != "" {
			t.Errorf("%s: Server header %q", tc.path, resp.Header.Get("Server"))
		}
	}

	code := e.newCode(t, nil, nil)
	s := newSecret()
	c := dial(t, e)
	c.answer(c.put(s, record(100), map[string]any{"invite": code}))

	cases := map[string]func(c *client){
		"wrong token": func(c *client) {
			c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(make([]byte, 32))})
		},
		"unknown box": func(c *client) {
			o := newSecret()
			c.request(map[string]any{"t": "get", "box": b64(o.id[:]), "token": b64(o.token[:])})
		},
		"wrong invite": func(c *client) {
			c.put(newSecret(), record(50), map[string]any{"invite": "00000-00000-00000-00000"})
		},
		"no v": func(c *client) {
			c.v = false
			c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:])})
		},
		"here first": func(c *client) {
			c.request(map[string]any{"t": "here", "endpoint": "https://fcm.googleapis.com/x"})
		},
		"unknown command": func(c *client) {
			c.request(map[string]any{"t": "nope", "box": b64(s.id[:]), "token": b64(s.token[:])})
		},
		"malformed": func(c *client) {
			c.ws.Write(context.Background(), websocket.MessageText, []byte(`{"t":"get","n":1,"n":2}`))
		},
		"put as text": func(c *client) {
			c.request(map[string]any{"t": "put", "box": b64(s.id[:]), "token": b64(s.token[:])})
		},
		"del beyond head": func(c *client) {
			c.request(map[string]any{"t": "del", "box": b64(s.id[:]), "token": b64(s.token[:]), "upto": 5})
		},
		"silence": func(c *client) {},
	}
	for name, f := range cases {
		t.Run(name, func(t *testing.T) {
			c := dial(t, e)
			c.t = t
			f(c)
			refused(t, c)
		})
	}
}

func TestPutGetSubscribe(t *testing.T) {
	e := setup(t, gateway.Options{})
	code := e.newCode(t, nil, nil)
	s := newSecret()
	a := dial(t, e)
	r1 := record(300)
	n := a.put(s, r1, map[string]any{"invite": code, "expect": 0})
	hiFrame := a.next()
	if hiFrame["t"] != "hi" || num(hiFrame["v"]) != 1 || num(hiFrame["max_record"]) != box.MaxRecord || hiFrame["vapid"] != nil {
		t.Fatalf("hi: %v", hiFrame)
	}
	ok := a.answer(n)
	if ok["t"] != "ok" || num(ok["seq"]) != 1 || num(ok["gen"]) < 1 {
		t.Fatalf("ok: %v", ok)
	}
	gen := num(ok["gen"])

	// expect conflict
	if m := a.answer(a.put(s, record(10), map[string]any{"expect": 0})); m["code"] != "conflict" {
		t.Fatalf("expected conflict: %v", m)
	}
	// a second connection subscribes
	b := dial(t, e)
	nb := b.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "live": true})
	if b.next()["t"] != "hi" {
		t.Fatal("no hi")
	}
	m := b.next()
	if m["t"] != "rec" || num(m["seq"]) != 1 || !bytes.Equal(m["record"].([]byte), r1) || num(m["n"]) != nb {
		t.Fatalf("rec: %v", m)
	}
	end := b.answer(nb)
	if end["t"] != "end" || num(end["head"]) != 1 || end["more"] != false || num(end["gen"]) != gen {
		t.Fatalf("end: %v", end)
	}
	// a writes; b receives it live, a does not get it back
	r2 := record(500)
	if m := a.answer(a.put(s, r2, map[string]any{"expect": 1})); num(m["seq"]) != 2 {
		t.Fatalf("ok: %v", m)
	}
	m = b.next()
	if m["t"] != "rec" || m["n"] != nil || num(m["seq"]) != 2 || !bytes.Equal(m["record"].([]byte), r2) {
		t.Fatalf("live rec: %v", m)
	}
	if _, _, err := a.read(300 * time.Millisecond); err != errTimeout {
		t.Fatal("the writer got its own record back")
	}
	// get with limit and more
	n = a.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "limit": 1})
	if m := a.next(); num(m["seq"]) != 1 {
		t.Fatalf("rec: %v", m)
	}
	if m := a.answer(n); m["more"] != true || num(m["head"]) != 2 {
		t.Fatalf("end: %v", m)
	}
	// errors after hi
	if m := a.answer(a.put(s, nil, nil)); m["code"] != "bad" {
		t.Fatalf("empty record: %v", m)
	}
	if m := a.answer(a.put(s, record(box.MaxRecord+1), nil)); m["code"] != "toolarge" {
		t.Fatalf("too large: %v", m)
	}
	o := newSecret()
	if m := a.answer(a.put(o, record(10), nil)); m["code"] != "notfound" {
		t.Fatalf("no invite: %v", m)
	}
	if m := a.answer(a.request(map[string]any{"t": "nope"})); m["code"] != "bad" {
		t.Fatalf("unknown t: %v", m)
	}
	if m := a.answer(a.request(map[string]any{"t": "here", "endpoint": "https://x.example/1"})); m["code"] != "bad" {
		t.Fatalf("here with push off: %v", m)
	}
	// a full record fits
	if m := a.answer(a.put(s, record(box.MaxRecord), nil)); m["t"] != "ok" {
		t.Fatalf("max record: %v", m)
	}
	// del upto keeps the head; whole del sends gone
	if m := a.answer(a.request(map[string]any{"t": "del", "box": b64(s.id[:]), "token": b64(s.token[:]), "upto": 2})); m["t"] != "ok" {
		t.Fatalf("del upto: %v", m)
	}
	b.next() // the max record, live
	if m := a.answer(a.request(map[string]any{"t": "del", "box": b64(s.id[:]), "token": b64(s.token[:])})); m["t"] != "ok" {
		t.Fatalf("del: %v", m)
	}
	if m := b.next(); m["t"] != "gone" || m["box"] != b64(s.id[:]) {
		t.Fatalf("gone: %v", m)
	}
	// created again: new generation, seq starts at 1
	m = a.answer(a.put(s, record(10), map[string]any{"invite": code}))
	if num(m["seq"]) != 1 || num(m["gen"]) == gen {
		t.Fatalf("recreated: %v", m)
	}
	if m := a.answer(a.request(map[string]any{"t": "del", "box": b64(s.id[:]), "token": b64(s.token[:]), "upto": 1})); m["t"] != "ok" {
		t.Fatalf("del upto: %v", m)
	}
}

func TestOwnerAndInvites(t *testing.T) {
	e := setup(t, gateway.Options{})
	maxBoxes, maxBytes := int64(2), int64(1000)
	code := e.newCode(t, &maxBoxes, &maxBytes)
	ctx := context.Background()
	g, owner := newSecret(), newSecret()
	c := dial(t, e)
	c.answer(c.put(g, record(100), map[string]any{"invite": code, "owner": b64(owner.token[:])}))
	if m := c.answer(c.request(map[string]any{"t": "del", "box": b64(g.id[:]), "token": b64(g.token[:])})); m["code"] != "denied" {
		t.Fatalf("del without owner: %v", m)
	}
	if m := c.answer(c.request(map[string]any{"t": "del", "box": b64(g.id[:]), "token": b64(g.token[:]), "upto": 1,
		"owner": b64(g.token[:])})); m["code"] != "denied" {
		t.Fatalf("del with a wrong owner: %v", m)
	}
	// quota: bytes
	if m := c.answer(c.put(g, record(901), nil)); m["code"] != "limit" || m["retry"] != nil {
		t.Fatalf("byte quota: %v", m)
	}
	// quota: boxes
	c.answer(c.put(newSecret(), record(10), map[string]any{"invite": code}))
	if m := c.answer(c.put(newSecret(), record(10), map[string]any{"invite": code})); m["code"] != "limit" {
		t.Fatalf("box quota: %v", m)
	}
	// deleting frees quota
	if m := c.answer(c.request(map[string]any{"t": "del", "box": b64(g.id[:]), "token": b64(g.token[:]),
		"owner": b64(owner.token[:])})); m["t"] != "ok" {
		t.Fatalf("del with owner: %v", m)
	}
	inv, _ := e.invites.List(ctx, 0, 10)
	if inv[0].Boxes != 1 || inv[0].Bytes != 10 {
		t.Fatalf("counters: %+v", inv[0])
	}
	// a disabled code: no writes, reads and deletes allowed
	s := newSecret()
	c.answer(c.put(s, record(10), map[string]any{"invite": code}))
	f := false
	e.invites.Update(ctx, inv[0].ID, invite.Patch{Enabled: &f})
	if m := c.answer(c.put(s, record(10), nil)); m["code"] != "invite" {
		t.Fatalf("disabled code: %v", m)
	}
	if m := c.answer(c.put(newSecret(), record(10), map[string]any{"invite": code})); m["code"] != "invite" {
		t.Fatalf("a new box with a disabled code: %v", m)
	}
	n := c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "live": true})
	c.next()
	if m := c.answer(n); m["t"] != "end" {
		t.Fatalf("read with a disabled code: %v", m)
	}
	// deleting the code deletes its boxes and sends gone
	if err := e.invites.Delete(ctx, inv[0].ID); err != nil {
		t.Fatal(err)
	}
	if m := c.next(); m["t"] != "gone" {
		t.Fatalf("gone after deleting the code: %v", m)
	}
	if cnt, _ := e.boxes.Count(ctx); cnt != 0 {
		t.Fatalf("boxes left: %d", cnt)
	}
}

// Deleting a code is finished although the administrator's browser left
// in the middle: otherwise the code stays in the list, disabled, without
// its boxes.
func TestDeleteCodeWhoseClientLeft(t *testing.T) {
	ctx, leave := context.WithCancel(context.Background())
	e := setup(t, gateway.Options{}, func(bus *platform.Bus) {
		platform.Subscribe(bus, func(invite.Deleted) { leave() })
	})
	e.newCode(t, nil, nil)
	list, err := e.invites.List(context.Background(), 0, 10)
	if err != nil || len(list) != 1 {
		t.Fatal(list, err)
	}
	if err := e.invites.Delete(ctx, list[0].ID); err != nil {
		t.Error(err)
	}
	if list, err := e.invites.List(context.Background(), 0, 10); err != nil || len(list) != 0 {
		t.Errorf("codes left: %v, %v", list, err)
	}
}

func TestConcurrentPuts(t *testing.T) {
	e := setup(t, gateway.Options{})
	code := e.newCode(t, nil, nil)
	s := newSecret()
	c := dial(t, e)
	c.answer(c.put(s, record(10), map[string]any{"invite": code}))

	// Several puts with the same expect: exactly one succeeds. The clients
	// are driven from the test's goroutine (t.Fatal may not be called from
	// others); each connection has its own worker in the server, so the
	// puts still run concurrently there.
	var racers []*client
	for range 8 {
		racers = append(racers, dial(t, e))
	}
	var ns []int64
	for _, c := range racers {
		ns = append(ns, c.put(s, record(10), map[string]any{"expect": 1}))
	}
	oks := 0
	for i, c := range racers {
		switch m := c.answer(ns[i]); {
		case m["t"] == "ok":
			oks++
		case m["code"] != "conflict":
			t.Fatalf("unexpected %v", m)
		}
	}
	if oks != 1 {
		t.Fatalf("%d puts with the same expect succeeded", oks)
	}

	// parallel writers: a subscriber sees every seq in order
	sub := dial(t, e)
	n := sub.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "live": true, "after": 2})
	sub.answer(n)
	const writers, each = 6, 20
	var ws []*client
	for range writers {
		ws = append(ws, dial(t, e))
	}
	for range each {
		for i, w := range ws {
			ns[i] = w.put(s, record(64), nil)
		}
		for i, w := range ws {
			w.answer(ns[i])
		}
	}
	for want := int64(3); want < 3+writers*each; want++ {
		m := sub.next()
		if num(m["seq"]) != want {
			t.Fatalf("live record %v, want seq %d", m["seq"], want)
		}
	}

	// gets made while parallel puts commit read the records only in seq
	// order: never a record whose predecessor is not readable yet
	const last = 2 + writers*each + writers*each
	done := make(chan struct{})
	for _, w := range ws {
		go func() {
			for range each {
				w.answer(w.put(s, record(64), nil))
			}
			done <- struct{}{}
		}()
	}
	r := dial(t, e)
	for seen := int64(2 + writers*each); seen < last; {
		n := r.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "after": seen})
		for {
			m := r.next()
			if m["t"] == "hi" {
				continue
			}
			if m["t"] == "end" && num(m["n"]) == n {
				break
			}
			if num(m["seq"]) != seen+1 {
				t.Fatalf("a get read seq %v after %d", m["seq"], seen)
			}
			seen++
		}
	}
	for range ws {
		<-done
	}
}

func TestRestored(t *testing.T) {
	e := setup(t, gateway.Options{})
	code := e.newCode(t, nil, nil)
	s := newSecret()
	c := dial(t, e)
	c.answer(c.put(s, record(10), map[string]any{"invite": code}))
	if _, err := e.boxes.Restored(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	m := c.answer(c.put(s, record(10), nil))
	if num(m["seq"]) != 1<<32+2 {
		t.Fatalf("seq after restore: %v", m["seq"])
	}
	if _, err := e.boxes.Restored(context.Background(), 2); err != nil {
		t.Fatal(err)
	}
	m = c.answer(c.put(s, record(10), nil))
	if num(m["seq"]) != 3<<32+3 {
		t.Fatalf("seq after second restore: %v", m["seq"])
	}
}

func TestAdminAPI(t *testing.T) {
	e := setup(t, gateway.Options{})
	do := func(method, path, token, body string) (int, map[string]any) {
		req, _ := http.NewRequest(method, e.admin.URL+path, strings.NewReader(body))
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var m map[string]any
		json.NewDecoder(resp.Body).Decode(&m)
		return resp.StatusCode, m
	}
	tok := strings.Repeat("t", 40)
	if st, _ := do("GET", "/admin/v1/stats", "", ""); st != 401 {
		t.Fatalf("no token: %d", st)
	}
	if st, _ := do("GET", "/admin/v1/stats", "wrong", ""); st != 401 {
		t.Fatalf("wrong token: %d", st)
	}
	st, m := do("POST", "/admin/v1/invites", tok, `{"note":"Alice","max_bytes":1000}`)
	if st != 201 || m["code"] == nil || num(m["max_boxes"]) != 1000 || num(m["max_bytes"]) != 1000 {
		t.Fatalf("create: %d %v", st, m)
	}
	id := fmt.Sprint(num(m["id"]))
	st, m = do("GET", "/admin/v1/invites/"+id, tok, "")
	if st != 200 || m["code"] != nil || m["note"] != "Alice" {
		t.Fatalf("show: %d %v", st, m)
	}
	st, m = do("PATCH", "/admin/v1/invites/"+id, tok, `{"enabled":false}`)
	if st != 200 || m["enabled"] != false {
		t.Fatalf("disable: %d %v", st, m)
	}
	if st, _ := do("DELETE", "/admin/v1/invites/"+id, tok, ""); st != 204 {
		t.Fatalf("delete: %d", st)
	}
	if st, _ := do("GET", "/admin/v1/invites/"+id, tok, ""); st != 404 {
		t.Fatalf("deleted: %d", st)
	}
	st, m = do("GET", "/admin/v1/stats", tok, "")
	if st != 200 || m["database_bytes"] == nil {
		t.Fatalf("stats: %d %v", st, m)
	}
	// The list, page by page.
	for i := 0; i < 3; i++ {
		if st, m := do("POST", "/admin/v1/invites", tok, `{"note":"n"}`); st != 201 {
			t.Fatalf("create %d: %d %v", i, st, m)
		}
	}
	list := func(q string) []any {
		req, _ := http.NewRequest("GET", e.admin.URL+"/admin/v1/invites"+q, nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var v any
		json.NewDecoder(resp.Body).Decode(&v)
		if resp.StatusCode != 200 {
			t.Fatalf("list%s: %d %v", q, resp.StatusCode, v)
		}
		if m, ok := v.(map[string]any); ok {
			v = m["invites"]
		}
		items, _ := v.([]any)
		for _, it := range items {
			if it.(map[string]any)["code"] != nil {
				t.Fatalf("list%s shows a code: %v", q, it)
			}
		}
		return items
	}
	all := list("")
	if len(all) < 3 {
		t.Fatalf("list: %v", all)
	}
	first := fmt.Sprint(num(all[0].(map[string]any)["id"]))
	if page := list("?after=" + first + "&limit=1"); len(page) != 1 || num(page[0].(map[string]any)["id"]) <= num(all[0].(map[string]any)["id"]) {
		t.Fatalf("list after %s: %v", first, page)
	}
	// Unknown paths and methods answer in JSON too.
	if st, m := do("GET", "/admin/v1/nothing", tok, ""); st != 404 || m["error"] == nil {
		t.Fatalf("unknown path: %d %v", st, m)
	}
	if st, m := do("PUT", "/admin/v1/stats", tok, ""); st != 405 || m["error"] == nil {
		t.Fatalf("wrong method: %d %v", st, m)
	}
	// Wrong tokens are limited: after a burst the address gets 429, even
	// with the right token.
	for i := 0; i < 20; i++ {
		do("GET", "/admin/v1/stats", "wrong", "")
	}
	if st, m := do("GET", "/admin/v1/stats", tok, ""); st != 429 || m["error"] == nil {
		t.Fatalf("after many wrong tokens: %d %v", st, m)
	}
}

// TestDefaultLimits runs ordinary traffic under the default limits: many
// successful requests and connections from one address must never count
// as failed checks.
func TestDefaultLimits(t *testing.T) {
	e := setup(t, gateway.Options{Limits: gateway.DefaultLimits})
	code := e.newCode(t, nil, nil)
	s := newSecret()
	c := dial(t, e)
	if a := c.answer(c.put(s, record(100), map[string]any{"invite": code})); a["t"] != "ok" {
		t.Fatalf("put: %v", a)
	}
	for i := 0; i < 60; i++ {
		n := c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "limit": 1})
		for {
			m := c.next()
			if m["t"] == "rec" {
				continue
			}
			if m["t"] != "end" || num(m["n"]) != n {
				t.Fatalf("get %d: %v", i, m)
			}
			break
		}
	}
	c.ws.Close(websocket.StatusNormalClosure, "")
	for i := 0; i < 25; i++ {
		d := dial(t, e)
		n := d.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "limit": 1})
		for {
			m := d.next()
			if m["t"] == "hi" || m["t"] == "rec" {
				continue
			}
			if m["t"] != "end" || num(m["n"]) != n {
				t.Fatalf("connection %d: %v", i, m)
			}
			break
		}
		d.ws.Close(websocket.StatusNormalClosure, "")
	}
}

// TestDisabledCodeIsNotAFailedCheck writes to a box whose code was
// disabled: the token is right, so the answers are not failed checks and
// must not rate-limit the address, which may still read its boxes.
func TestDisabledCodeIsNotAFailedCheck(t *testing.T) {
	e := setup(t, gateway.Options{Limits: gateway.DefaultLimits})
	code := e.newCode(t, nil, nil)
	s := newSecret()
	c := dial(t, e)
	c.answer(c.put(s, record(10), map[string]any{"invite": code}))
	inv, _ := e.invites.List(context.Background(), 0, 1)
	f := false
	if _, err := e.invites.Update(context.Background(), inv[0].ID, invite.Patch{Enabled: &f}); err != nil {
		t.Fatal(err)
	}
	for i := range gateway.DefaultLimits.FailBurst + 5 {
		if m := c.answer(c.put(s, record(10), nil)); m["code"] != "invite" {
			t.Fatalf("put %d to a box of a disabled code: %v", i, m)
		}
	}
	n := c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:])})
	c.next()
	if m := c.answer(n); m["t"] != "end" {
		t.Fatalf("read after the refused puts: %v", m)
	}
}

// TestNothingAtOrBelowHeadAfterEnd delays the delivery of a stored record
// until a get with live has answered with a head that includes it: the
// subscription must not send it again (protocol draft, section
// "Subscriptions": records with seq greater than end.head).
func TestNothingAtOrBelowHeadAfterEnd(t *testing.T) {
	var armed sync.Once
	entered, release := make(chan struct{}), make(chan struct{})
	block := false
	var mu sync.Mutex
	e := setup(t, gateway.Options{}, func(bus *platform.Bus) {
		platform.Subscribe(bus, func(box.RecordAppended) {
			mu.Lock()
			b := block
			mu.Unlock()
			if b {
				armed.Do(func() { close(entered); <-release })
			}
		})
	})
	code := e.newCode(t, nil, nil)
	s := newSecret()
	a := dial(t, e)
	a.answer(a.put(s, record(10), map[string]any{"invite": code}))

	mu.Lock()
	block = true
	mu.Unlock()
	n2 := a.put(s, record(10), nil) // stored, its event held back
	<-entered

	b := dial(t, e)
	n := b.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "live": true})
	for {
		m := b.next()
		if m["t"] == "end" {
			if num(m["head"]) != 2 || num(m["n"]) != n {
				t.Fatalf("end: %v", m)
			}
			break
		}
	}
	close(release)
	a.answer(n2)
	if m, _, err := b.read(300 * time.Millisecond); err != errTimeout {
		t.Fatalf("a record at or below end.head after end: %v %v", m, err)
	}
	a.answer(a.put(s, record(10), nil))
	if m := b.next(); m["t"] != "rec" || num(m["seq"]) != 3 || m["n"] != nil {
		t.Fatalf("live record after end: %v", m)
	}
}

// TestPushAndHere runs the push and here commands with push on (draft,
// sections "push: Subscribe a Device to Push Notifications" and "here:
// Mark a Device as Online"). No record is stored in a box with a push
// subscription, so no push service is contacted.
func TestPushAndHere(t *testing.T) {
	priv, pub, err := push.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	e := start(t, gateway.Options{}, push.Options{Enabled: true, PrivateKey: priv,
		Subject: "mailto:operator@example.org", Hosts: []string{"fcm.googleapis.com"}})
	code := e.newCode(t, nil, nil)
	s := newSecret()
	const ep = "https://fcm.googleapis.com/fcm/send/test-endpoint"
	pushReq := func(s secret, endpoint string, off bool) map[string]any {
		m := map[string]any{"t": "push", "box": b64(s.id[:]), "token": b64(s.token[:]), "endpoint": endpoint}
		if off {
			m["off"] = true
		}
		return m
	}

	c := dial(t, e)
	n := c.put(s, record(10), map[string]any{"invite": code})
	if m := c.next(); m["t"] != "hi" || m["vapid"] != pub {
		t.Fatalf("hi with push on: %v", m)
	}
	c.answer(n)

	for name, f := range map[string]func(c *client){
		"here first":            func(c *client) { c.request(map[string]any{"t": "here", "endpoint": ep}) },
		"push to another host":  func(c *client) { c.request(pushReq(s, "https://push.example.org/x", false)) },
		"push with wrong token": func(c *client) { c.request(pushReq(secret{id: s.id}, ep, false)) },
	} {
		t.Run(name, func(t *testing.T) {
			c := dial(t, e)
			c.t = t
			f(c)
			refused(t, c)
		})
	}

	d := dial(t, e)
	if m := d.answer(d.request(pushReq(s, ep, false))); m["t"] != "ok" {
		t.Fatalf("push as the first request: %v", m)
	}
	if m := d.answer(d.request(pushReq(s, ep, false))); m["t"] != "ok" {
		t.Fatalf("push of an existing pair: %v", m)
	}
	if m := d.answer(d.request(pushReq(s, "https://push.example.org/x", false))); m["code"] != "bad" {
		t.Fatalf("push to a host that is not allowed: %v", m)
	}
	if m := d.answer(d.request(pushReq(secret{id: s.id}, ep, false))); m["code"] != "denied" {
		t.Fatalf("push with a wrong token: %v", m)
	}
	if m := d.answer(d.request(pushReq(newSecret(), ep, false))); m["code"] != "notfound" {
		t.Fatalf("push for an unknown box: %v", m)
	}
	if m := d.answer(d.request(map[string]any{"t": "here", "endpoint": ep})); m["t"] != "ok" {
		t.Fatalf("here: %v", m)
	}
	if m := d.answer(d.request(map[string]any{"t": "here", "endpoint": ep})); m["code"] != "bad" {
		t.Fatalf("a second here: %v", m)
	}
	count := func() int {
		var n int
		if err := e.pool.QueryRow(context.Background(), `SELECT count(*) FROM push`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if count() != 1 {
		t.Fatalf("%d push subscriptions, want 1", count())
	}
	if m := d.answer(d.request(pushReq(s, ep, true))); m["t"] != "ok" || count() != 0 {
		t.Fatalf("push off: %v, %d left", m, count())
	}
	if m := d.answer(d.request(pushReq(s, ep, true))); m["t"] != "ok" {
		t.Fatalf("push off for an absent pair: %v", m)
	}
	// deleting the box deletes its push subscriptions
	d.answer(d.request(pushReq(s, ep, false)))
	if m := d.answer(d.request(map[string]any{"t": "del", "box": b64(s.id[:]), "token": b64(s.token[:])})); m["t"] != "ok" {
		t.Fatalf("del: %v", m)
	}
	if count() != 0 {
		t.Fatalf("%d push subscriptions left after the box was deleted", count())
	}
}

// TestSubscriptionLimit asks for more subscriptions than a connection may
// hold: limit without retry (draft, section "err").
func TestSubscriptionLimit(t *testing.T) {
	e := setup(t, gateway.Options{MaxSubscriptions: 2})
	code := e.newCode(t, nil, nil)
	c := dial(t, e)
	var boxes []secret
	for range 3 {
		s := newSecret()
		c.answer(c.put(s, record(10), map[string]any{"invite": code}))
		boxes = append(boxes, s)
	}
	live := func(s secret) map[string]any {
		n := c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "live": true, "after": 1})
		return c.answer(n)
	}
	for i, s := range boxes[:2] {
		if m := live(s); m["t"] != "end" {
			t.Fatalf("subscription %d: %v", i, m)
		}
	}
	if m := live(boxes[0]); m["t"] != "end" {
		t.Fatalf("a second get with live for a subscribed box: %v", m)
	}
	if m := live(boxes[2]); m["code"] != "limit" || m["retry"] != nil {
		t.Fatalf("a subscription beyond the limit: %v", m)
	}
}

// TestManyGetsOnSlowLink asks for far more at once than the send queue
// holds and reads nothing for a while, as a client that syncs all its
// chats over a slow link does: the server waits for the client instead of
// closing the connection with 1013 again and again (draft, sections
// "Requests and Responses" and "Limits").
func TestManyGetsOnSlowLink(t *testing.T) {
	e := setup(t, gateway.Options{})
	code := e.newCode(t, nil, nil)
	w := dial(t, e)
	const perBox = 6
	boxes := make([]secret, 10) // 60 MiB
	for i := range boxes {
		boxes[i] = newSecret()
		for range perBox {
			if m := w.answer(w.put(boxes[i], record(1<<20), map[string]any{"invite": code})); m["t"] != "ok" {
				t.Fatal(m)
			}
		}
	}
	c := dialUnread(t, e)
	for _, s := range boxes {
		c.request(map[string]any{"t": "get", "box": b64(s.id[:]), "token": b64(s.token[:]), "live": true})
	}
	time.Sleep(time.Second) // far more than the database needs for all of them
	c.readAll()
	if m := c.next(); m["t"] != "hi" {
		t.Fatal(m)
	}
	for i := range boxes {
		for range perBox {
			if m := c.next(); m["t"] != "rec" || num(m["n"]) != int64(i+1) {
				t.Fatalf("box %d: %v", i, m["t"])
			}
		}
		if m := c.next(); m["t"] != "end" || num(m["n"]) != int64(i+1) {
			t.Fatalf("box %d: %v", i, m["t"])
		}
	}
}

// TestCloseAfterHi checks the closures after hi (draft, sections "Frames"
// and "Protocol Errors"): 1009 for a text frame over 65535 bytes, 1008
// for a request without a valid n.
func TestCloseAfterHi(t *testing.T) {
	e := setup(t, gateway.Options{})
	code := e.newCode(t, nil, nil)
	s := newSecret()
	for _, tc := range []struct {
		name  string
		frame []byte
		want  websocket.StatusCode
	}{
		{"too large", []byte(`{"t":"nope","n":2,"x":"` + strings.Repeat("a", 65536) + `"}`), websocket.StatusMessageTooBig},
		{"no n", []byte(`{"t":"get"}`), websocket.StatusPolicyViolation},
		{"not an object", []byte(`[1]`), websocket.StatusPolicyViolation},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := dial(t, e)
			c.t = t
			c.answer(c.put(s, record(10), map[string]any{"invite": code}))
			if err := c.ws.Write(context.Background(), websocket.MessageText, tc.frame); err != nil {
				t.Fatal(err)
			}
			_, _, err := c.read(5 * time.Second)
			if websocket.CloseStatus(err) != tc.want {
				t.Fatalf("got %v, want a close with %d", err, tc.want)
			}
		})
	}
}

// TestShutdown checks that Gateway.Shutdown closes a connection that got
// hi with status 1001, drops one that did not without a close frame, and
// drops connections that arrive afterwards.
func TestShutdown(t *testing.T) {
	e := setup(t, gateway.Options{})
	code := e.newCode(t, nil, nil)
	a := dial(t, e)
	a.answer(a.put(newSecret(), record(10), map[string]any{"invite": code}))
	b := dial(t, e) // no first request yet

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	e.gw.Shutdown(ctx)
	if ctx.Err() != nil {
		t.Fatal("Shutdown waited for its deadline")
	}
	if _, _, err := a.read(5 * time.Second); websocket.CloseStatus(err) != websocket.StatusGoingAway {
		t.Fatalf("after hi: expected a close with 1001, got %v", err)
	}
	for name, c := range map[string]*client{"before hi": b, "after Shutdown": dial(t, e)} {
		if _, _, err := c.read(5 * time.Second); err == nil || err == errTimeout || websocket.CloseStatus(err) != -1 {
			t.Fatalf("%s: expected the connection dropped without a close frame, got %v", name, err)
		}
	}
}
