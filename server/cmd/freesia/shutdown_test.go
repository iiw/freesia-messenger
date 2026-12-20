package main

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/iiw/freesia-messenger/server/internal/box"
	"github.com/iiw/freesia-messenger/server/internal/invite"
	"github.com/iiw/freesia-messenger/server/internal/platform"
	"github.com/iiw/freesia-messenger/server/internal/push"
	"github.com/iiw/freesia-messenger/server/internal/testdb"
)

// Stopping the server waits for a deletion that runs, whether its client
// left or not: what follows it, as dropping the push subscriptions, needs
// the database.
func TestShutdownWaitsForDel(t *testing.T) {
	for _, leaves := range []bool{false, true} {
		shutdownDuringDel(t, leaves)
	}
}

func shutdownDuringDel(t *testing.T, leaves bool) {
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
	code, _ := invite.New(pool, platform.NewBus(), 1000, 50<<30).Create(ctx, "", nil, nil)
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := l.Addr().String()
	l.Close()
	priv, _, _ := push.GenerateKey()
	cmd := exec.Command(os.Args[0], "-test.run=^$")
	cmd.Env = append(os.Environ(), "FREESIA_RUN_MAIN=1", "FREESIA_ARGS=serve", "FREESIA_DATABASE_URL="+testdb.URL(t),
		"FREESIA_SECRET_PATH=/abcdefghijklmnopqrstuvwx", "FREESIA_TLS=off", "FREESIA_LISTEN="+addr, "FREESIA_PUSH=on",
		"FREESIA_VAPID_PRIVATE_KEY="+priv, "FREESIA_VAPID_SUBJECT=mailto:a@b.c")
	var out strings.Builder
	cmd.Stderr = &out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var ws *websocket.Conn
	for range 100 {
		if ws, _, err = websocket.Dial(ctx, "ws://"+addr+"/abcdefghijklmnopqrstuvwx", nil); err == nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if err != nil {
		cmd.Process.Kill()
		t.Fatal(err, out.String())
	}
	b := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	h, _ := json.Marshal(map[string]any{"t": "put", "v": 1, "n": 1, "box": b, "token": b, "invite": code.Code})
	f := binary.BigEndian.AppendUint16(nil, uint16(len(h)))
	ws.Write(ctx, websocket.MessageBinary, append(append(f, h...), 1, 2, 3))
	ws.Read(ctx)
	ws.Read(ctx)
	if _, err := pool.Exec(ctx, `INSERT INTO push(box, endpoint) VALUES ($1, 'https://push.example/x')`, make([]byte, 32)); err != nil {
		t.Fatal(err)
	}
	tx, _ := pool.Begin(ctx)
	tx.Exec(ctx, `SELECT 1 FROM boxes FOR UPDATE`)
	ws.Write(ctx, websocket.MessageText, []byte(`{"t":"del","n":3,"box":"`+b+`","token":"`+b+`"}`))
	count := func(q string) (n int) {
		if err := pool.QueryRow(ctx, q).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	for count(`SELECT count(*) FROM pg_locks WHERE NOT granted`) == 0 {
		time.Sleep(5 * time.Millisecond)
	}
	if leaves {
		ws.CloseNow()
		time.Sleep(100 * time.Millisecond)
	} else {
		go ws.Read(ctx) // a client that answers the close frame
	}
	cmd.Process.Signal(syscall.SIGTERM)
	time.Sleep(300 * time.Millisecond) // nothing shows from outside that it waits
	tx.Rollback(ctx)
	err = cmd.Wait()
	if err != nil {
		t.Errorf("client left %v: the server ended with %v\n%s", leaves, err, out.String())
	}
	if b, p := count(`SELECT count(*) FROM boxes`), count(`SELECT count(*) FROM push`); b != 0 || p != 0 {
		t.Errorf("client left %v: %d boxes and %d push subscriptions are left\n%s", leaves, b, p, out.String())
	}
}
