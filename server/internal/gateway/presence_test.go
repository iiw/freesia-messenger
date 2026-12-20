package gateway

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"log/slog"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/iiw/freesia-messenger/server/internal/box"
	"github.com/iiw/freesia-messenger/server/internal/invite"
	"github.com/iiw/freesia-messenger/server/internal/platform"
	"github.com/iiw/freesia-messenger/server/internal/push"
	"github.com/iiw/freesia-messenger/server/internal/testdb"
)

// A device that leaves while its del is running gets notifications again at
// once, not when the deletion ends; the deletion still ends.
func TestLeavingDuringDelIsOffline(t *testing.T) {
	ctx := context.Background()
	pool, err := platform.OpenDB(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	testdb.Reset(t, pool)
	if err := platform.Migrate(ctx, pool, platform.PlatformMigrations(), invite.Migrations(), box.Migrations(), push.Migrations()); err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.DiscardHandler)
	bus := platform.NewBus()
	inv := invite.New(pool, bus, 1000, 50<<30)
	boxes := box.New(pool, bus, 0, log)
	priv, _, _ := push.GenerateKey()
	p, err := push.New(pool, push.Options{Enabled: true, PrivateKey: priv, Subject: "mailto:a@b.c", Hosts: []string{"push.example"}}, log)
	if err != nil {
		t.Fatal(err)
	}
	g := New(Options{SecretPath: "/s"}, boxes, inv, p, log)
	srv := httptest.NewServer(g)
	defer srv.Close()
	code, _ := inv.Create(ctx, "", nil, nil)

	ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+"/s", nil)
	if err != nil {
		t.Fatal(err)
	}
	b := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	read := func() {
		_, _, err := ws.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
	}
	h, _ := json.Marshal(map[string]any{"t": "put", "v": 1, "n": 1, "box": b, "token": b, "invite": code.Code})
	f := binary.BigEndian.AppendUint16(nil, uint16(len(h)))
	ws.Write(ctx, websocket.MessageBinary, append(append(f, h...), 1, 2, 3))
	read()
	read()
	const ep = "https://push.example/device"
	ws.Write(ctx, websocket.MessageText, []byte(`{"t":"here","n":2,"endpoint":"`+ep+`"}`))
	read()
	waitFor := func(what string, cond func() bool) {
		t.Helper()
		for end := time.Now().Add(5 * time.Second); !cond(); time.Sleep(5 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatalf("timed out: %s", what)
			}
		}
	}
	tx, err := pool.Begin(ctx) // holds the box: a deletion of many gigabytes
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT 1 FROM boxes FOR UPDATE`); err != nil {
		t.Fatal(err)
	}
	ws.Write(ctx, websocket.MessageText, []byte(`{"t":"del","n":3,"box":"`+b+`","token":"`+b+`"}`))
	count := func(q string) (n int) {
		if err := pool.QueryRow(ctx, q).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	waitFor("the deletion waits for the box", func() bool {
		return count(`SELECT count(*) FROM pg_locks WHERE NOT granted`) > 0
	})
	if !g.isOnline(ep) {
		t.Fatal("not online while connected")
	}
	ws.CloseNow()
	waitFor("the device is offline", func() bool { return !g.isOnline(ep) && g.Connections() == 0 })
	if count(`SELECT count(*) FROM boxes`) != 1 {
		t.Fatal("the deletion did not wait: nothing was tested")
	}
	tx.Rollback(ctx)
	waitFor("the deletion ends", func() bool { return count(`SELECT count(*) FROM boxes`) == 0 })
}
