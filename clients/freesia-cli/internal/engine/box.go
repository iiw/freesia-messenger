package engine

import (
	"cmp"
	"errors"
	"slices"
	"sort"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// Receiving (section "Receiving"): reading a followed box from its
// cursor, records kept aside while a gap is filled, subscriptions.

// syncBox reads a box from its cursor until end.more is false, with live
// set on the first get of the connection, and processes the records.
func (e *Engine) syncBox(s *srv, key string) error {
	k := e.boxKeys(key)
	var before *proto.Blob
	if key == "" {
		before = e.Blob()
	}
	defer func() {
		if key == "" {
			e.checkLostChats(before)
		}
	}()
	reread := false
	for e.alive(key) {
		live := !s.subscribed[k.ID]
		ctx, cancel := e.readCtx()
		answered := e.untilHi(s, cancel)
		cs := e.st.Chats[key] // nil for the account box
		var limit uint64
		if cs != nil {
			limit = cs.ReadLimit
		}
		asked := time.Now()
		recs, end, err := s.conn.Get(ctx, wire.GetReq{Box: k.ID, Token: k.Token, After: e.cursor(key), Live: live, Limit: limit})
		err = answered(err)
		cancel()
		if cs != nil {
			e.fitLimit(key, cs, err, time.Since(asked))
		}
		e.markAccepted(s)
		if err != nil {
			return e.boxError(s, key, err)
		}
		if live {
			s.subscribed[k.ID] = true
			if key != "" {
				e.nameCheck[key] = true
			}
		}
		from := e.cursor(key)
		more, lost := e.handleGet(key, recs, end, s.aside[k.ID])
		if lost && key == "" && !reread {
			// The server lost records: forget the highest rev and read the
			// account box again from the start.
			reread = true
			e.acct().HighRev = 0
			e.acct().Cursor = 0
			continue
		}
		if !more {
			break
		}
		if e.alive(key) && e.cursor(key) == from {
			return errEmptyAnswer
		}
	}
	e.drainAside(s, key)
	return nil
}

// errEmptyAnswer stops the reading of a box whose server says that more
// follows and sends nothing new: asking again would go on forever.
var errEmptyAnswer = errors.New("the server sent no records although it says there are more")

// boxError handles an error answer to a request for a followed box.
func (e *Engine) boxError(s *srv, key string, err error) error {
	switch wire.Code(err) {
	case "notfound":
		e.boxGone(key)
		return nil
	case "":
		if errors.Is(err, wire.ErrLost) || errors.Is(err, wire.ErrNotAccepted) {
			e.dropConn(s)
		}
		return err
	default:
		return err
	}
}

// boxGone handles notfound and gone.
func (e *Engine) boxGone(key string) {
	if key == "" {
		e.stopAccount("the account box no longer exists")
		return
	}
	e.chatGone(key, "the chat was deleted on the server")
}

// handleGet processes a get response once its end has arrived (section
// "Receiving"; see the gap bullet for the kept records). It
// returns end.more, and whether the server lost records. Records kept
// aside while a gap is filled (aside, may be nil) are processed in their
// place among the response's records, also when the response no longer
// holds them: the client received them before they were deleted.
func (e *Engine) handleGet(key string, recs []wire.Rec, end *wire.Frame, aside map[uint64]wire.Rec) (more, lost bool) {
	if !e.checkGen(key, end.Gen) {
		return false, false
	}
	cur := e.cursor(key)
	mark := uint64(0)
	if key == "" {
		mark = e.acct().LostMark
	}
	if end.Head > cur+lostGap && end.Head > mark {
		lost = true
		mark = max(mark, end.Head)
	}
	for _, r := range recs {
		if r.Seq > cur+lostGap && r.Seq > mark {
			lost = true
			mark = max(mark, r.Seq)
		}
	}
	if lost && key == "" {
		e.acct().LostMark = mark
		return true, true
	}
	if len(aside) > 0 {
		// Kept records up to the last one this response covers: its last
		// record, or the head once nothing more follows.
		var limit uint64
		for _, r := range recs {
			limit = max(limit, r.Seq)
		}
		if !end.More {
			limit = max(limit, end.Head)
		}
		have := map[uint64]bool{}
		for _, r := range recs {
			have[r.Seq] = true
		}
		for seq, r := range aside {
			if seq > cur && seq <= limit {
				if !have[seq] {
					recs = append(recs, r)
				}
				delete(aside, seq)
			}
		}
	}
	sort.Slice(recs, func(i, j int) bool { return recs[i].Seq < recs[j].Seq })
	for _, r := range recs {
		if !e.alive(key) {
			return false, lost
		}
		c := e.cursor(key)
		if r.Seq <= c {
			continue
		}
		if r.Seq > c+1 {
			e.noteMissing(key, c+1)
		}
		e.setCursor(key, r.Seq)
		e.process(key, r)
	}
	if !end.More && e.alive(key) {
		c := e.cursor(key)
		if end.Head > c {
			e.noteMissing(key, c+1)
			e.setCursor(key, end.Head)
		}
	}
	return end.More, lost
}

// deliver handles a record from a subscription, or the client's own
// record when the ok to its put arrives (section "Receiving"): a record
// after a gap is kept aside while the gap is read.
func (e *Engine) deliver(s *srv, key string, r wire.Rec) error {
	if !e.alive(key) {
		return nil
	}
	c := e.cursor(key)
	switch {
	case r.Seq <= c:
		return nil
	case r.Seq == c+1:
		e.setCursor(key, r.Seq)
		e.process(key, r)
		e.drainAside(s, key)
		return nil
	}
	// A gap: keep the record aside and read the missing ones.
	k := e.boxKeys(key)
	if s.aside[k.ID] == nil {
		s.aside[k.ID] = map[uint64]wire.Rec{}
	}
	s.aside[k.ID][r.Seq] = r
	if key == "" && r.Seq > c+lostGap && r.Seq > e.acct().LostMark {
		return e.syncBox(s, key)
	}
	for e.alive(key) && e.cursor(key) < r.Seq-1 {
		from := e.cursor(key)
		recs, end, err := e.get(s, wire.GetReq{Box: k.ID, Token: k.Token, After: e.cursor(key)})
		if err != nil {
			return e.boxError(s, key, err)
		}
		more, lost := e.handleGet(key, recs, end, s.aside[k.ID])
		if lost && key == "" {
			return e.syncBox(s, key)
		}
		if !more {
			break
		}
		if e.alive(key) && e.cursor(key) == from {
			return errEmptyAnswer
		}
	}
	// Records below the kept ones that no answer held were deleted.
	e.flushAside(s, key)
	return nil
}

func (e *Engine) drainAside(s *srv, key string) {
	k := e.boxKeys(key)
	aside := s.aside[k.ID]
	for len(aside) > 0 && e.alive(key) {
		c := e.cursor(key)
		for seq := range aside {
			if seq <= c {
				delete(aside, seq)
			}
		}
		r, ok := aside[c+1]
		if !ok {
			return
		}
		delete(aside, c+1)
		e.setCursor(key, r.Seq)
		e.process(key, r)
	}
}

// flushAside processes every kept record above the cursor, in order,
// taking the records between them for deleted ones.
func (e *Engine) flushAside(s *srv, key string) {
	k := e.boxKeys(key)
	aside := s.aside[k.ID]
	seqs := make([]uint64, 0, len(aside))
	for seq := range aside {
		seqs = append(seqs, seq)
	}
	slices.Sort(seqs)
	for _, seq := range seqs {
		r := aside[seq]
		delete(aside, seq)
		if !e.alive(key) {
			continue
		}
		c := e.cursor(key)
		if seq <= c {
			continue
		}
		if seq > c+1 {
			e.noteMissing(key, c+1)
		}
		e.setCursor(key, seq)
		e.process(key, r)
	}
}

// process interprets one record of a followed box.
func (e *Engine) process(key string, r wire.Rec) {
	if key == "" {
		e.processBlobRecord(r)
		return
	}
	e.processChatRecord(key, r)
}

func (e *Engine) processChatRecord(key string, r wire.Rec) {
	cs := e.st.Chats[key]
	e.matchOutbox(key, r)
	text, err := openText(fcrypto.BoxKeys(cs.Secret), r.Record)
	if err != nil {
		return
	}
	if _, err := ijson.ParseObject(text); err != nil {
		return
	}
	cs.Records = append(cs.Records, StoredRecord{Seq: r.Seq, TS: r.TS, Text: string(text)})
	e.st.MarkChat(key)
	e.fresh[key] = true
}

// onServer reports whether the box of key is on the server of s. Only
// that server may speak for it: any other one the user has a chat on could
// name the box as well (its operator may be a member of the group), and
// would end the chat with a gone or hide a message with a record.
func (e *Engine) onServer(key string, s *srv) bool {
	server := e.acct().Server
	if key != "" {
		server = e.st.Chats[key].Server
	}
	return proto.SameServer(server, s.server)
}

// HandleEvents processes the queued subscription events of every
// connection. It returns the servers whose connection closed.
func (e *Engine) HandleEvents() (closed []string) {
	for sk, s := range e.conns {
		for _, ev := range s.conn.TakeEvents() {
			switch ev.Kind {
			case "rec":
				key, ok := e.keyOfBox(ev.Rec.Box)
				if !ok || !e.onServer(key, s) {
					continue
				}
				var before *proto.Blob
				if key == "" {
					before = e.Blob()
				}
				if err := e.deliver(s, key, ev.Rec); err != nil {
					e.warnErr(err)
				}
				if key == "" {
					e.checkLostChats(before)
				}
			case "gone":
				if key, ok := e.keyOfBox(ev.Box); ok && e.onServer(key, s) {
					e.boxGone(key)
				}
			case "closed":
				closed = append(closed, s.server)
				delete(e.conns, sk)
			}
		}
	}
	return closed
}

// ownAck handles the ok to a put of a record to a followed box.
func (e *Engine) ownAck(s *srv, key string, ok *wire.Frame, record []byte) error {
	if ok.HasGen && !e.checkGen(key, ok.Gen) {
		return nil
	}
	return e.deliver(s, key, wire.Rec{Box: e.boxKeys(key).ID, Seq: ok.Seq, TS: e.nowMS(), Record: record})
}

// fitLimit makes the answers of a chat smaller after one that did not fit
// in the time its server has (a long history on a slow link), so that the
// next sync gets part of it, and larger again once answers come quickly.
func (e *Engine) fitLimit(key string, cs *ChatState, err error, took time.Duration) {
	lim := cs.ReadLimit
	switch {
	case errors.Is(err, errTooLong):
		lim = max(1, cmp.Or(lim, wire.DefaultLimit)/4)
	case err == nil && lim != 0 && took < 2*time.Second:
		if lim *= 2; lim >= wire.DefaultLimit {
			lim = 0
		}
	}
	if lim != cs.ReadLimit {
		cs.ReadLimit = lim
		e.st.MarkChat(key)
	}
}
