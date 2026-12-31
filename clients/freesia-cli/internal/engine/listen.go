package engine

import (
	"context"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

// Keepalive values (section "Keepalive and Reconnection").
const (
	lostAfter = 75 * time.Second
	tickEvery = 5 * time.Second
)

// Printer receives the messages that arrive while listening. An error
// ends the listening: what could not be printed is not marked read.
type Printer func(key string, vm *ViewMsg) error

// Listen stays connected, follows every box live and hands messages to
// print until ctx ends: first the others' messages that were not read
// yet, then every new one. What was printed counts as read. Lost connections are reopened with
// increasing delays.
func (e *Engine) Listen(ctx context.Context, print Printer, warn func(key, w string)) error {
	if e.st.Account == nil {
		return ErrNoAccount
	}
	printed := map[string]uint64{}
	warned := map[string]bool{}
	known := map[string]uint64{} // what this device had before
	for k, cs := range e.st.Chats {
		printed[k], known[k] = cs.ReadUpTo, cs.Cursor
		if cs.ReadUpTo < cs.Cursor {
			e.fresh[k] = true
		}
	}
	emit := func() error {
		later := map[string]bool{}
		for key := range e.fresh {
			// Without an entry, after a join that was cut off, nobody can
			// tell who wrote what: its messages are printed once it is there.
			if e.entry(key) == nil && e.createOf(key) == nil {
				later[key] = true
				continue
			}
			msgs, warnings := e.Messages(key)
			for _, w := range warnings {
				if !warned[key+"\x00"+w] {
					warned[key+"\x00"+w] = true
					warn(key, w)
				}
			}
			for _, m := range msgs {
				if m.Seq > printed[key] && !(m.Own && m.Seq <= known[key]) {
					if err := print(key, m); err != nil {
						return err
					}
				}
			}
			if cs := e.st.Chats[key]; cs != nil {
				printed[key] = cs.Cursor
				e.MarkRead(key)
			}
		}
		e.fresh = later
		return nil
	}
	if err := e.Sync(); err != nil {
		e.warnErr(err)
	}
	if err := emit(); err != nil {
		return err
	}
	ticker := time.NewTicker(tickEvery)
	defer ticker.Stop()
	lost := map[string]string{} // server key → address, of connections said to be lost
	e.lostSaid = lost
	defer func() { e.lostSaid = nil }()
	// a server that could not be reached at the start is said once it is
	for _, server := range e.servers() {
		if s := e.conns[proto.ServerKey(server)]; s == nil || !s.conn.Alive() {
			lost[proto.ServerKey(server)] = server
		}
	}
	for {
		select {
		case <-ctx.Done():
			return e.Close()
		case <-e.wake:
		case <-ticker.C:
		}
		endSync := e.beginSync()
		for _, server := range e.HandleEvents() {
			e.scheduleRetry(server)
			e.warnf("connection to %s lost; reconnecting", server)
			lost[proto.ServerKey(server)] = server
		}
		for _, s := range e.conns {
			if s.conn.Idle() > lostAfter {
				e.dropConn(s)
				e.scheduleRetry(s.server)
				e.warnf("nothing arrived from %s for %v; reconnecting", s.server, lostAfter)
				lost[proto.ServerKey(s.server)] = s.server
			}
		}
		if e.acct().Stopped == "" || len(e.conns) > 0 {
			e.reconcile()
		}
		for key, server := range lost {
			if s := e.conns[key]; s != nil && s.conn.Alive() {
				e.warnf("connected to %s again", server)
				delete(lost, key)
			}
		}
		endSync()
		if err := emit(); err != nil {
			return err
		}
		e.saveOrWarn()
	}
}
