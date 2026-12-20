package engine

import (
	"bytes"
	"errors"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// The send queue (section "Sending"): records are sealed once, kept in
// Account.Outbox, and sent in order until the server stores them.

// hourMS is the hourly retry of a record held for quota or a disabled
// invite code, in milliseconds.
const hourMS = int64(time.Hour / time.Millisecond)

func (e *Engine) newID() uint64 {
	e.acct().NextID++
	return e.acct().NextID
}

// dropOutbox removes the queued records that drop selects.
func (e *Engine) dropOutbox(drop func(*OutItem) bool) {
	a := e.acct()
	out := a.Outbox[:0]
	for _, it := range a.Outbox {
		if !drop(it) {
			out = append(out, it)
		}
	}
	a.Outbox = out
}

// lose notes that a message or an upload is not sent, and why.
func (e *Engine) lose(id uint64, why string) {
	if e.lost == nil {
		e.lost = map[uint64]string{}
	}
	e.lost[id] = why
}

// sentOrQueued tells what became of the message or upload id after a
// sync that returned syncErr: an error if it was dropped, nil if it was
// stored or still waits in the queue. Then the sync's error is a warning:
// returned as the command's error, it would make the user send again.
func (e *Engine) sentOrQueued(id uint64, syncErr error) error {
	if syncErr != nil {
		e.warnErr(syncErr)
	}
	if why, ok := e.lost[id]; ok {
		return errors.New("not sent: " + why)
	}
	return nil
}

// enqueue adds a sealed record to the send queue, with a new id unless it
// has one.
func (e *Engine) enqueue(it *OutItem) {
	if it.ID == 0 {
		it.ID = e.newID()
	}
	e.acct().Outbox = append(e.acct().Outbox, it)
}

// matchOutbox takes a queued record that arrives from the server as
// stored (section "Keepalive and Reconnection").
func (e *Engine) matchOutbox(key string, r wire.Rec) {
	for i, it := range e.acct().Outbox {
		if it.Chat == key && !it.Files && bytes.Equal(it.Record, r.Record) {
			e.acct().Outbox = append(e.acct().Outbox[:i:i], e.acct().Outbox[i+1:]...)
			e.acked(it, r.Seq)
			return
		}
	}
}

// acked does the bookkeeping for a stored queued record.
func (e *Engine) acked(it *OutItem, seq uint64) {
	if it.CreateID == 0 {
		return
	}
	for _, c := range e.acct().Creates {
		if c.ID != it.CreateID {
			continue
		}
		switch it.Purpose {
		case PurposeHello:
			c.HelloSeq = seq
			if cs := e.st.Chats[ChatKey(c.Secret)]; cs != nil {
				c.Gen = cs.Gen
			}
		case PurposePlaceholder:
			c.FilesDone = true
		case PurposeMeta:
			c.MetaDone = true
		}
	}
}

func (e *Engine) removeOut(id uint64) *OutItem {
	for i, it := range e.acct().Outbox {
		if it.ID == id {
			e.acct().Outbox = append(e.acct().Outbox[:i:i], e.acct().Outbox[i+1:]...)
			return it
		}
	}
	return nil
}

// retryHeld lets the next flush send the records of match that a server
// refused to store for now, and reports whether there are any.
func (e *Engine) retryHeld(match func(*OutItem) bool) bool {
	any := false
	for _, it := range e.acct().Outbox {
		if it.Held != "" && match(it) {
			it.NotBefore = 0
			any = true
		}
	}
	return any
}

// flushOutbox sends the records queued for a server in order. A held
// record holds back the later ones of the same box. It reports whether
// something was stored.
func (e *Engine) flushOutbox(server string) bool {
	progress := false
	blockedBox := map[string]bool{}
	blocked := false
	now := e.now().UnixMilli()
	items := append([]*OutItem(nil), e.acct().Outbox...)
	for _, it := range items {
		if !proto.SameServer(it.Server, server) {
			continue
		}
		boxKey := it.Chat
		if it.Files {
			boxKey += "/files"
		}
		if !e.stillQueued(it.ID) {
			continue // dropped with its chat, which an earlier record found deleted
		}
		if cs := e.st.Chats[it.Chat]; cs != nil && cs.Deleted != "" {
			// queued by an earlier version, which kept it
			if text := e.queuedText(it); text != "" {
				e.warnf("chat %q was deleted before this was sent%s", e.chatTitle(it.Chat), text)
			}
			e.removeOut(it.ID)
			e.lose(it.ID, "the chat was deleted")
			continue
		}
		if blocked || blockedBox[boxKey] {
			continue
		}
		if en := e.entry(it.Chat); en != nil && en.Left && en.Kind == proto.EntryDirect && e.slow(server) {
			// or a server that keeps this client waiting would do so for as
			// long as the record waits, although the user hid the chat
			e.removeOut(it.ID)
			e.lose(it.ID, "you hid the chat")
			e.warnf("chat %q is hidden and its server takes too long to answer: what still waited is not sent%s", e.chatTitle(it.Chat), e.queuedText(it))
			continue
		}
		if e.Refused(it.Server) {
			e.tellRefused(it.Server)
			continue
		}
		if it.Purpose == PurposeMsg || it.Purpose == PurposeMeta {
			// written while the group was still in use
			if by := e.ContinuedBy(it.Chat); by != "" {
				e.removeOut(it.ID)
				e.lose(it.ID, "the group is "+by)
				e.warnf("group %q is %s: a message that still waited is not sent there any more%s", e.Title(it.Chat), by, e.queuedText(it))
				continue
			}
		}
		if it.NotBefore > now {
			blockedBox[boxKey] = true
			continue
		}
		cs := e.st.Chats[it.Chat]
		if cs == nil && e.st.Damaged[it.Chat] != "" {
			continue // kept until the chat's file is repaired
		}
		if cs == nil {
			e.removeOut(it.ID)
			e.lose(it.ID, "the chat is unknown")
			continue
		}
		s, err := e.conn(it.Server)
		if err != nil {
			blocked = true
			continue
		}
		if !e.stillQueued(it.ID) {
			continue // matched while catching up
		}
		k := fcrypto.BoxKeys(cs.Secret)
		if it.Files {
			k = filesKeys(cs.Secret)
		}
		invite := it.Invite
		if b := e.Blob(); invite != "" && it.CreateID != 0 && b != nil && b.Invite != "" {
			invite = b.Invite // the user may have entered another since
		}
		ctx, cancel := e.ctx()
		answered := e.untilHi(s, cancel)
		ok, err := s.conn.Put(ctx, wire.PutReq{Box: k.ID, Token: k.Token, Invite: invite, Owner: it.Owner, Record: it.Record})
		err = answered(err)
		cancel()
		if err == nil {
			e.markAccepted(s)
		}
		switch code := wire.Code(err); code {
		case "":
			if err != nil {
				if errors.Is(err, wire.ErrNotAccepted) && !e.accepted(it.Server) {
					e.warnf("%s: %v", it.Server, ErrRefused)
				}
				e.dropConn(s)
				blocked = true
				continue
			}
			e.removeOut(it.ID)
			progress = true
			cs.LastUsed = e.now().UnixMilli()
			if it.Files {
				e.acked(it, ok.Seq)
			} else {
				if err := e.ownAck(s, it.Chat, ok, it.Record); err != nil {
					e.warnErr(err)
				}
				e.acked(it, ok.Seq)
			}
		case "limit", "invite":
			blockedBox[boxKey] = true
			if ms, ok := wire.RetryAfter(err); ok {
				it.NotBefore = now + int64(ms)
				break
			}
			it.Held = HeldInvite
			if code == "limit" {
				it.Held = HeldQuota
			}
			it.NotBefore = now + hourMS
			if it.CreateID != 0 {
				e.warnf("creating %q: %s; the creation is retried every hour, or drop it with cancel %s", e.chatTitle(it.Chat), refused(code, "your invite code"), it.Chat[:6])
			} else {
				e.warnf("chat %q: %s; the message stays queued and is retried later", e.chatTitle(it.Chat), refused(code, "the chat creator's invite code"))
			}
		case "notfound":
			if it.Files {
				blockedBox[boxKey] = true
				if !e.recreateFilesBox(s, it.Chat) {
					it.Held = HeldFilesBox
					it.NotBefore = now + hourMS
				}
			} else {
				// first the records that arrived before the deletion: the
				// server no longer has them
				e.HandleEvents()
				e.lose(it.ID, "the chat was deleted on the server")
				e.chatGone(it.Chat, "the chat was deleted on the server")
				e.removeOut(it.ID)
			}
		default:
			e.removeOut(it.ID)
			e.lose(it.ID, "the server refused the record ("+code+")")
			e.warnf("chat %q: the server refused a record (%s); it was dropped%s", e.chatTitle(it.Chat), code, e.queuedText(it))
		}
	}
	return progress
}

// queuedText returns what a queued record says, for a warning about its
// loss.
func (e *Engine) queuedText(it *OutItem) string {
	text, err := openText(fcrypto.BoxKeys(e.st.Chats[it.Chat].Secret), it.Record)
	if err != nil {
		return ""
	}
	var m *proto.Message
	if e.isGroup(it.Chat) {
		if g, err := proto.ParseGroupRecord(text); err == nil {
			m = g.Msg
		}
	} else if d, err := proto.ParseMessage(text); err == nil {
		m = d
	}
	switch {
	case m == nil:
	case m.Type == proto.TypeText:
		return ": " + quote(m.Body)
	case m.File != nil:
		return ": the file " + quote(m.File.Name)
	case m.Invite != nil:
		return ": the invitation to the group " + quote(m.Invite.Title)
	}
	return ""
}

func (e *Engine) stillQueued(id uint64) bool {
	for _, it := range e.acct().Outbox {
		if it.ID == id {
			return true
		}
	}
	return false
}

// Queued reports whether records for a chat still wait in the send
// queue.
func (e *Engine) Queued(key string) bool {
	for _, it := range e.acct().Outbox {
		if it.Chat == key {
			return true
		}
	}
	return false
}

func (e *Engine) queuedFor(key, purpose string) bool {
	for _, it := range e.acct().Outbox {
		if it.Chat == key && it.Purpose == purpose {
			return true
		}
	}
	return false
}

// --- Writing messages ---

// sealMessage builds the record of a message for a chat: for a group
// with its authorship tags.
func (e *Engine) sealMessage(key string, msg []byte, typ string) ([]byte, error) {
	cs := e.st.Chats[key]
	k := fcrypto.BoxKeys(cs.Secret)
	if !e.isGroup(key) {
		if rec, ok := sealPadded(k, msg); ok {
			return rec, nil
		}
		return nil, errors.New("the message is longer than the largest record")
	}
	// A message too long with every tag leaves out those of contacts that
	// are not confirmed members (section "Whom to Tag").
	for _, full := range []bool{true, false} {
		tags, all := e.tagsFor(key, msg, typ, full)
		if rec, ok := sealPadded(k, proto.GroupRecordJSON(msg, tags)); ok {
			if all {
				cs.TaggedAll = nil
				for _, c := range e.contacts() {
					cs.TaggedAll = append(cs.TaggedAll, c.Key)
				}
				e.st.MarkChat(key)
			}
			return rec, nil
		}
	}
	return nil, errors.New("the message is longer than the largest record")
}

// queueMessage seals a message and adds it to the send queue.
func (e *Engine) queueMessage(key string, msg []byte, typ, purpose string) error {
	return e.queueMessageAs(0, key, msg, typ, purpose)
}

// queueMessageAs is queueMessage with the id of the queued record, 0 for
// a new one.
func (e *Engine) queueMessageAs(id uint64, key string, msg []byte, typ, purpose string) error {
	rec, err := e.sealMessage(key, msg, typ)
	if err != nil {
		return err
	}
	cs := e.st.Chats[key]
	e.enqueue(&OutItem{ID: id, Server: cs.Server, Chat: key, Purpose: purpose, Record: rec})
	return nil
}

// randomID returns a new message id.
func randomID() []byte { return fcrypto.Random(16) }
