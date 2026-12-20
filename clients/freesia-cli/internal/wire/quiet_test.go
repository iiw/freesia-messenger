package wire

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// answers serves one connection: the script runs after the first request.
func answers(t *testing.T, script func(ctx context.Context, c *websocket.Conn)) Conn {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		if _, _, err := c.Read(r.Context()); err != nil {
			return
		}
		script(c.CloseRead(r.Context()), c)
	}))
	t.Cleanup(srv.Close)
	conn, err := WSDialer{}.Dial(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http"), make(chan struct{}, 1))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(conn.Close)
	return conn
}

var aBox = strings.Repeat("A", 43)

func sendRec(ctx context.Context, c *websocket.Conn, n string, seq int) {
	h := `{"t":"rec",` + n + `"box":"` + aBox + `","seq":` + strconv.Itoa(seq) + `,"ts":1}`
	c.Write(ctx, websocket.MessageBinary, append([]byte{byte(len(h) >> 8), byte(len(h))}, append([]byte(h), make([]byte, 100)...)...))
}

const quietFor = 400 * time.Millisecond

func TestALongAnswerIsNotCutWhileRecordsCome(t *testing.T) {
	conn := answers(t, func(ctx context.Context, c *websocket.Conn) {
		c.Write(ctx, websocket.MessageText, []byte(`{"t":"hi","v":1,"max_record":1048576}`))
		for i := range 8 {
			time.Sleep(quietFor / 3)
			sendRec(ctx, c, `"n":1,`, i+1)
		}
		c.Write(ctx, websocket.MessageText, []byte(`{"t":"end","n":1,"head":1,"more":false,"gen":1}`))
		<-ctx.Done()
	})
	start := time.Now()
	recs, end, err := conn.Get(context.Background(), GetReq{Quiet: quietFor})
	if err != nil || end == nil || len(recs) != 8 {
		t.Fatalf("%d records, end %v, %v after %v", len(recs), end, err, time.Since(start))
	}
	if time.Since(start) < 2*quietFor {
		t.Fatal("the answer took no longer than the limit: nothing tested")
	}
}

// Records of a subscription, pings and the greeting are no part of the answer.
func TestAnAnswerThatStopsIsLost(t *testing.T) {
	conn := answers(t, func(ctx context.Context, c *websocket.Conn) {
		c.Write(ctx, websocket.MessageText, []byte(`{"t":"hi","v":1,"max_record":1048576}`))
		sendRec(ctx, c, `"n":1,`, 1)
		for i := 2; ctx.Err() == nil; i++ {
			time.Sleep(quietFor / 4)
			sendRec(ctx, c, "", i)
			c.Ping(ctx)
		}
	})
	start := time.Now()
	_, _, err := conn.Get(context.Background(), GetReq{Quiet: quietFor})
	if took := time.Since(start); !errors.Is(err, ErrLost) || took < quietFor || took > 6*quietFor {
		t.Fatalf("%v after %v", err, took)
	}
	if conn.Alive() {
		t.Error("the connection stays in use")
	}
}
