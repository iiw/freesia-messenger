package platform

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgproto3"
)

// unsentErr is an error that pgconn reports as never sent.
type unsentErr struct{}

func (unsentErr) Error() string     { return "unsent" }
func (unsentErr) SafeToRetry() bool { return true }

func TestDBUnavailable(t *testing.T) {
	netErr := &net.OpError{Op: "read", Net: "tcp", Err: errors.New("connection reset by peer")}
	for _, tc := range []struct {
		name        string
		err         error
		unavailable bool
		unknown     bool // after WriteResult
	}{
		{"nil", nil, false, false},
		{"connect", &pgconn.ConnectError{Config: &pgconn.Config{}}, true, false},
		{"never sent", fmt.Errorf("acquire: %w", unsentErr{}), true, false},
		{"broken after send", fmt.Errorf("commit: %w", netErr), true, true},
		{"unexpected EOF", io.ErrUnexpectedEOF, true, true},
		{"conn closed", pgconn.ErrConnClosed, true, true},
		{"connection exception", &pgconn.PgError{Code: "08006"}, true, true},
		{"too many connections", &pgconn.PgError{Code: "53300"}, true, true},
		{"admin shutdown", &pgconn.PgError{Code: "57P01"}, true, true},
		{"cannot connect now", &pgconn.PgError{Code: "57P03"}, true, true},
		{"unique violation", &pgconn.PgError{Code: "23505"}, false, false},
		{"serialization", &pgconn.PgError{Code: "40001"}, false, false},
		{"query canceled", &pgconn.PgError{Code: "57014"}, false, false},
		{"no rows", pgx.ErrNoRows, false, false},
		{"canceled", fmt.Errorf("read: %w", context.Canceled), false, false},
		{"deadline", context.DeadlineExceeded, false, false},
	} {
		if got := DBUnavailable(tc.err); got != tc.unavailable {
			t.Errorf("%s: DBUnavailable = %v", tc.name, got)
		}
		w := WriteResult(tc.err)
		if got := errors.Is(w, ErrOutcomeUnknown); got != tc.unknown {
			t.Errorf("%s: outcome unknown = %v", tc.name, got)
		}
		if tc.unknown && DBUnavailable(w) {
			t.Errorf("%s: a write of unknown outcome must not be retried", tc.name)
		}
		if !tc.unknown && w != tc.err {
			t.Errorf("%s: WriteResult changed the error to %v", tc.name, w)
		}
	}
}

// fakePostgres accepts connections and leaves each to serve.
func fakePostgres(t *testing.T, serve func(net.Conn)) *pgconn.Config {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			t.Cleanup(func() { c.Close() })
			go serve(c)
		}
	}()
	cfg, err := pgconn.ParseConfig(fmt.Sprintf("postgres://freesia@%s/freesia?sslmode=disable", ln.Addr()))
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

// refuse answers a connection with an error of PostgreSQL.
func refuse(code string) func(net.Conn) {
	return func(c net.Conn) {
		be := pgproto3.NewBackend(c, c)
		if _, err := be.ReceiveStartupMessage(); err != nil {
			return
		}
		be.Send(&pgproto3.ErrorResponse{Severity: "FATAL", Code: code, Message: "refused"})
		be.Flush()
		c.Close()
	}
}

// A PostgreSQL without a free connection, and one that never answers, are
// waited for as one that is down: to a client, a closed first request
// would mean a wrong token. A write that failed so was never sent.
func TestRefusedConnectionsAreWaitedFor(t *testing.T) {
	full := fakePostgres(t, refuse("53300"))
	silent := fakePostgres(t, func(net.Conn) {})
	silent.ConnectTimeout = 50 * time.Millisecond
	for name, cfg := range map[string]*pgconn.Config{"full": full, "silent": silent} {
		_, err := pgconn.ConnectConfig(context.Background(), cfg)
		if err == nil {
			t.Fatalf("%s: connected", name)
		}
		if !DBUnavailable(err) {
			t.Errorf("%s: not waited for: %v", name, err)
		}
		if w := WriteResult(err); w != err {
			t.Errorf("%s: a write that was never sent became %v", name, w)
		}
		var tries atomic.Int32
		if err := WaitDB(context.Background(), slog.New(slog.DiscardHandler), func() error {
			if tries.Add(1) == 1 {
				return err
			}
			return nil
		}); err != nil || tries.Load() != 2 {
			t.Errorf("%s: WaitDB: %v after %d tries", name, err, tries.Load())
		}
	}
	// the caller's own deadline still ends the wait
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := WaitDB(ctx, slog.New(slog.DiscardHandler), func() error {
		_, err := pgconn.ConnectConfig(ctx, silent)
		return err
	}); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("after the caller's deadline: %v", err)
	}
}

// A wrong password stops the server also when the name of the database's
// host leads to another address, which never answers.
func TestWrongPasswordIsNotWaitedFor(t *testing.T) {
	silent, auth := fakePostgres(t, func(net.Conn) {}), fakePostgres(t, refuse("28P01"))
	cfg, err := pgconn.ParseConfig(fmt.Sprintf("postgres://f@127.0.0.1:%d,127.0.0.1:%d/f?sslmode=disable", silent.Port, auth.Port))
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnectTimeout = 50 * time.Millisecond
	if _, err = pgconn.ConnectConfig(context.Background(), cfg); err == nil || DBUnavailable(err) {
		t.Errorf("waited for: %v", err)
	}
}

// While only some connections are refused, waiting and answered requests
// take turns: the log says so once, not each time.
func TestOutageIsLoggedOnce(t *testing.T) {
	dbDown.Store(false)
	dbWarned.Store(nil)
	var out strings.Builder
	log := slog.New(slog.NewTextHandler(&out, nil))
	for range 3 {
		first := true
		if err := WaitDB(context.Background(), log, func() error {
			if first {
				first = false
				return pgconn.ErrConnClosed
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	if n := strings.Count(out.String(), "\n"); n != 2 {
		t.Errorf("%d lines:\n%s", n, out.String())
	}
}
