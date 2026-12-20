package wire

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const hiFrame = `{"t":"hi","v":1,"max_record":1048576}`

// What a server sends beyond what was asked for ends the connection, and
// none of it is kept.
func TestRecordsNobodyAskedFor(t *testing.T) {
	otherBox := "B" + aBox[1:]
	for name, script := range map[string]func(ctx context.Context, c *websocket.Conn){
		"more than the limit": func(ctx context.Context, c *websocket.Conn) {
			for i := 1; ctx.Err() == nil; i++ {
				sendRec(ctx, c, `"n":1,`, i)
			}
		},
		"one record again and again": func(ctx context.Context, c *websocket.Conn) {
			for ctx.Err() == nil {
				sendRec(ctx, c, `"n":1,`, 2)
			}
		},
		"a record already known": func(ctx context.Context, c *websocket.Conn) { sendRec(ctx, c, `"n":1,`, 1) },
		"another box": func(ctx context.Context, c *websocket.Conn) {
			h := `{"t":"rec","n":1,"box":"` + otherBox + `","seq":2,"ts":1}`
			c.Write(ctx, websocket.MessageBinary, append([]byte{0, byte(len(h))}, h+"record"...))
		},
	} {
		conn := answers(t, func(ctx context.Context, c *websocket.Conn) {
			c.Write(ctx, websocket.MessageText, []byte(hiFrame))
			script(ctx, c)
			<-ctx.Done()
		})
		start := time.Now()
		recs, _, err := conn.Get(context.Background(), GetReq{After: 1, Limit: 3, Quiet: 10 * time.Second})
		if !errors.Is(err, errTooMuch) || !errors.Is(err, ErrLost) || recs != nil || conn.Alive() {
			t.Errorf("%s: %d records, %v, alive %v", name, len(recs), err, conn.Alive())
		}
		if took := time.Since(start); took > 3*time.Second {
			t.Errorf("%s: %v", name, took)
		}
	}
}

// A get without limit takes the 100 records a server sends then.
func TestAnAnswerOfTheDefaultLength(t *testing.T) {
	for n, ok := range map[int]bool{100: true, 101: false} {
		conn := answers(t, func(ctx context.Context, c *websocket.Conn) {
			c.Write(ctx, websocket.MessageText, []byte(hiFrame))
			for i := range n {
				sendRec(ctx, c, `"n":1,`, 10*i+5) // deleted records leave gaps
			}
			c.Write(ctx, websocket.MessageText, []byte(`{"t":"end","n":1,"head":2000,"more":true,"gen":1}`))
			<-ctx.Done()
		})
		recs, _, err := conn.Get(context.Background(), GetReq{Quiet: 10 * time.Second})
		if (err == nil) != ok || ok && len(recs) != n {
			t.Errorf("%d records: got %d, %v", n, len(recs), err)
		}
	}
}

// New records that nobody takes yet are kept up to a limit.
func TestTooManyEvents(t *testing.T) {
	h := `{"t":"rec","box":"` + aBox + `","seq":1,"ts":1}`
	frame := append(append([]byte{0, byte(len(h))}, h...), make([]byte, 1<<20)...)
	conn := answers(t, func(ctx context.Context, c *websocket.Conn) {
		c.Write(ctx, websocket.MessageText, []byte(hiFrame))
		c.Write(ctx, websocket.MessageText, []byte(`{"t":"end","n":1,"head":0,"more":false,"gen":1}`))
		for ctx.Err() == nil && c.Write(ctx, websocket.MessageBinary, frame) == nil {
		}
	}).(*wsConn)
	if _, _, err := conn.Get(context.Background(), GetReq{Live: true, Quiet: 10 * time.Second}); err != nil {
		t.Fatal(err)
	}
	// taking them in time keeps the connection
	taken := 0
	for start := time.Now(); taken < 2*maxQueued>>20; {
		if taken += len(conn.TakeEvents()); time.Since(start) > 20*time.Second || !conn.Alive() {
			t.Fatalf("%d events taken, alive %v", taken, conn.Alive())
		}
		time.Sleep(time.Millisecond)
	}
	for start := time.Now(); conn.Alive(); time.Sleep(10 * time.Millisecond) {
		if time.Since(start) > 20*time.Second {
			t.Fatal("the connection stays open")
		}
	}
	if n := len(conn.TakeEvents()); n > maxQueued>>20+1 {
		t.Errorf("%d events kept", n)
	}
}

// With Patience, an answer may go on only while it comes at Pace.
func TestPatience(t *testing.T) {
	const patience = 400 * time.Millisecond
	trickle := func(size int) Conn {
		h := func(seq byte) []byte {
			return []byte(`{"t":"rec","n":1,"box":"` + aBox + `","seq":` + string('1'+seq) + `,"ts":1}`)
		}
		return answers(t, func(ctx context.Context, c *websocket.Conn) {
			c.Write(ctx, websocket.MessageText, []byte(hiFrame))
			for i := range byte(8) {
				time.Sleep(patience / 4)
				b := h(i)
				c.Write(ctx, websocket.MessageBinary, append(append([]byte{0, byte(len(b))}, b...), make([]byte, size)...))
			}
			c.Write(ctx, websocket.MessageText, []byte(`{"t":"end","n":1,"head":8,"more":false,"gen":1}`))
			<-ctx.Done()
		})
	}
	get := GetReq{Quiet: 5 * time.Second, Patience: patience}
	start := time.Now()
	if _, _, err := trickle(1).Get(context.Background(), get); !errors.Is(err, ErrLost) || time.Since(start) > 3*patience/2+200*time.Millisecond {
		t.Errorf("a trickle: %v after %v", err, time.Since(start))
	}
	// 8 records of 4 KB in 0.8 s are 40 KB/s
	if recs, _, err := trickle(4<<10).Get(context.Background(), get); err != nil || len(recs) != 8 {
		t.Errorf("a slow link: %d records, %v", len(recs), err)
	}
}
