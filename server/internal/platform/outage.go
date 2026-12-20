package platform

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// While PostgreSQL cannot be reached, the server does not treat it as a
// failure: requests wait, unanswered, until it can be reached again. Only
// the connection to the database counts; every other database error is
// handled as before. A server of PostgreSQL that has no connection to give
// (too_many_connections, for example when other programs use it too) cannot
// be reached either.

// ErrOutcomeUnknown means that the connection to the database broke after
// a write was sent: the write may or may not have been applied. The caller
// must not answer either way.
var ErrOutcomeUnknown = errors.New("database connection lost: outcome of the write unknown")

// DBUnavailable reports whether err means that PostgreSQL cannot be
// reached: a failed connection attempt or a broken connection (SQLSTATE
// class 08, 53300, 57P01 to 57P03, network errors, errors pgconn reports as
// never sent). Context errors are not, they are the caller's own; but the
// deadline inside a ConnectError is the one pgx sets for the attempt.
func DBUnavailable(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) {
		return false
	}
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		switch pe.Code {
		case "53300", // too_many_connections
			"57P01", "57P02", "57P03": // admin_shutdown, crash_shutdown, cannot_connect_now
			return true
		}
		return len(pe.Code) == 5 && pe.Code[:2] == "08" // connection exception
	}
	var ce *pgconn.ConnectError
	if errors.Is(err, context.DeadlineExceeded) {
		return errors.As(err, &ce)
	}
	var ne net.Error
	return errors.As(err, &ce) || errors.As(err, &ne) || errors.Is(err, io.EOF) ||
		errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, pgconn.ErrConnClosed) || pgconn.SafeToRetry(err)
}

// unsent reports whether a write failed for want of the database before
// anything reached it: a failed connection attempt, or an error pgconn
// reports as never sent.
func unsent(err error) bool {
	var ce *pgconn.ConnectError
	return errors.As(err, &ce) || pgconn.SafeToRetry(err)
}

// WriteResult turns the error of a write into ErrOutcomeUnknown when the
// connection broke after the write was sent. Errors of a write that never
// left, and all other errors, stay as they are.
func WriteResult(err error) error {
	if DBUnavailable(err) && !unsent(err) {
		return fmt.Errorf("%w (%v)", ErrOutcomeUnknown, err)
	}
	return err
}

// WriteTx runs fn in a transaction and commits it. A statement that fails
// before the commit leaves nothing behind, since PostgreSQL rolls back the
// transaction of a broken connection; a commit that fails for want of the
// database gives ErrOutcomeUnknown. The commit outlives ctx: a client that
// leaves during it would otherwise make the caller take a stored write for
// a failed one, and its event would never be published.
func WriteTx(ctx context.Context, pool *pgxpool.Pool, fn func(pgx.Tx) error) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		tx.Rollback(ctx)
		return err
	}
	return WriteResult(tx.Commit(context.WithoutCancel(ctx)))
}

// dbDown is set while a logged outage lasts, so that it is logged once,
// not once per request. While PostgreSQL refuses only some connections,
// waiting and answered requests take turns: dbWarned, the time of the last
// warning, keeps that to one pair of messages a minute.
var (
	dbDown   atomic.Bool
	dbWarned atomic.Pointer[time.Time]
)

// WaitDB runs f until it returns something other than an error of
// DBUnavailable, waiting 0.5 s after the first failure and doubling up to
// 5 s, or until ctx is done.
func WaitDB(ctx context.Context, log *slog.Logger, f func() error) error {
	wait := 500 * time.Millisecond
	for {
		err := f()
		if !DBUnavailable(err) {
			if err == nil && dbDown.CompareAndSwap(true, false) {
				log.Info("the database can be reached again")
			}
			return err
		}
		if last := dbWarned.Load(); (last == nil || time.Since(*last) >= time.Minute) && dbDown.CompareAndSwap(false, true) {
			now := time.Now()
			dbWarned.Store(&now)
			log.Warn("the database cannot be reached; requests wait for it", "err", err)
		}
		t := time.NewTimer(wait)
		select {
		case <-t.C:
		case <-ctx.Done():
			t.Stop()
			return ctx.Err()
		}
		wait = min(wait*2, 5*time.Second)
	}
}
