package engine

import (
	"bytes"
	"errors"
	"fmt"
	"slices"
	"sort"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// Sync connects to every server the account uses, catches up every
// followed box, sends the queue, stores pending blob changes and
// finishes interrupted steps. Errors of single servers are reported
// through Warn; the error returned is the first one that stops the
// account itself.
func (e *Engine) Sync() error {
	if e.st.Account == nil {
		return ErrNoAccount
	}
	defer e.beginSync()()
	a := e.acct()
	if a.Creating {
		if err := e.finishCreate(); err != nil {
			return err
		}
	}
	// chats deleted before their history was kept on deletion
	e.keepAllDeleted()
	firstErr := e.reachAccount()
	if a.Rekey != nil {
		e.resumeRekey()
	}
	for range 4 {
		progress := e.reconcile()
		if !progress {
			break
		}
	}
	e.finishDeletions()
	if err := e.Save(); err != nil {
		return err
	}
	return firstErr
}

// reachAccount connects to the account's server, which reads the account
// box.
func (e *Engine) reachAccount() error {
	if e.acct().Stopped == "" {
		if _, err := e.conn(e.acct().Server); err != nil {
			return fmt.Errorf("account server: %w", err)
		}
	}
	return nil
}

// finishDeletions finishes the deletions this device began and did not
// end (section "Deleting a Chat"); one that fails again is tried on the
// next sync.
func (e *Engine) finishDeletions() {
	for key, cs := range e.st.Chats {
		if !cs.Deleting || cs.Deleted != "" || e.entry(key) == nil {
			continue
		}
		if e.Refused(cs.Server) {
			e.warnf("the deletion of chat %s is not finished: its server no longer accepts this client; run sync --retry to try it again", Quoted(e.Title(key)))
			continue
		}
		if err := e.deleteNow(key); err != nil {
			e.warnf("finishing the deletion of chat %s failed (%v); it is tried again on the next sync", Quoted(e.Title(key)), err)
		} else {
			e.warnf("the deletion of chat %s was finished", Quoted(e.Title(key)))
		}
	}
}

// SyncRetry is like Sync but also retries servers that stopped
// accepting this client, because the user asked, and follows the
// account box again if its server's refusal stopped it.
func (e *Engine) SyncRetry() error {
	a := e.acct()
	a.Refused = nil
	a.Silent = nil
	a.Slow = nil
	if a.Stopped == stoppedRefused {
		a.Stopped = ""
	}
	return e.Sync()
}

// reconcile brings the local state in line with the blob and the
// queue. It reports whether it did something that may need another
// round.
func (e *Engine) reconcile() bool {
	progress := false
	// Records and gone frames that subscriptions delivered meanwhile.
	e.HandleEvents()
	e.followChats()
	// Server by server, each is caught up with and then gets what waits for
	// it. The account's own comes first, with the changes of the blob, so
	// that nothing there depends on how long the servers of others take.
	var blobErr error // a change that failed is not tried again in this round
	store := func() {
		if blobErr != nil {
			return
		}
		var done bool
		if done, blobErr = e.storeChanges(); done {
			progress = true
		}
		if blobErr != nil {
			e.warnf("blob: %v", blobErr)
		}
	}
	others := false
	for _, server := range e.servers() {
		if !others && !proto.SameServer(server, e.acct().Server) {
			others = true
			store()
		}
		if !e.Refused(server) {
			if err := e.readBoxes(server); err != nil {
				e.warnServer(server, err)
			}
		}
		if e.flushOutbox(server) {
			progress = true
		}
	}
	e.stopFollowing()
	store()
	if e.continueGroups() {
		progress = true
	}
	if e.resumeUploads() {
		progress = true
	}
	if e.blobChanged {
		e.blobChanged = false
		progress = true
	}
	if e.selfHeal() {
		progress = true
	}
	e.saveOrWarn()
	return progress
}

// readBoxes catches up the followed boxes on a server.
func (e *Engine) readBoxes(server string) error {
	keys := e.followedOn(server)
	if len(keys) == 0 {
		return nil // only records wait for it, and their turn comes next
	}
	s, err := e.conn(server)
	if err != nil {
		return err
	}
	sk := proto.ServerKey(server)
	if i := slices.Index(keys, e.acct().ReadNext[sk]); i > 0 {
		keys = append(keys[i:], keys[:i]...)
	}
	for _, key := range keys {
		if s.subscribed[e.boxKeys(key).ID] {
			continue
		}
		if err := e.syncBox(s, key); err != nil {
			if errors.Is(err, errTooLong) {
				if e.acct().ReadNext == nil {
					e.acct().ReadNext = map[string]string{}
				}
				e.acct().ReadNext[sk] = key
			}
			return err
		}
	}
	delete(e.acct().ReadNext, sk)
	return nil
}

// storeChanges adds the chats whose creation is finished to the blob and
// stores its pending changes. It reports whether it did something.
func (e *Engine) storeChanges() (bool, error) {
	progress := e.resumeCreates()
	n := len(e.acct().Pending)
	if n == 0 || e.acct().Stopped != "" {
		return progress, nil
	}
	err := e.updateBlob()
	return progress || len(e.acct().Pending) < n, err
}

// servers lists the servers of the account and of followed chats: the
// account's own first, and those that kept this client waiting a short
// while ago last.
func (e *Engine) servers() []string {
	seen := map[string]bool{}
	var out []string
	add := func(s string) {
		k := proto.ServerKey(s)
		if !seen[k] {
			seen[k] = true
			out = append(out, s)
		}
	}
	if e.acct().Stopped == "" {
		add(e.acct().Server)
	}
	keys := e.chatKeys()
	for _, k := range keys {
		cs := e.st.Chats[k]
		if cs.Following && cs.Deleted == "" {
			add(cs.Server)
		}
	}
	for _, it := range e.acct().Outbox {
		add(it.Server)
	}
	own := func(s string) bool { return proto.SameServer(s, e.acct().Server) }
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if own(a) != own(b) {
			return own(a)
		}
		return !e.slow(a) && e.slow(b)
	})
	return out
}

func (e *Engine) chatKeys() []string {
	keys := make([]string, 0, len(e.st.Chats))
	for k := range e.st.Chats {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func (e *Engine) followedOn(server string) []string {
	var out []string
	if e.acct().Stopped == "" && proto.SameServer(e.acct().Server, server) {
		out = append(out, "")
	}
	for _, k := range e.chatKeys() {
		cs := e.st.Chats[k]
		if cs.Following && cs.Deleted == "" && !cs.Creating && proto.SameServer(cs.Server, server) {
			out = append(out, k)
		}
	}
	return out
}

// followChats creates local state for every chat of the blob and
// decides which messages boxes are followed.
func (e *Engine) followChats() {
	b := e.Blob()
	if b == nil {
		return
	}
	for _, en := range b.Entries() {
		key := ChatKey(en.Secret)
		if e.st.Damaged[key] != "" {
			continue // left out: see State.Damaged
		}
		cs := e.st.Chats[key]
		if cs == nil {
			cs = &ChatState{Secret: en.Secret, Server: en.Server, Gen: en.Gen, Records: []StoredRecord{}}
			e.st.Chats[key] = cs
			e.st.MarkChat(key)
		}
		if !bytes.Equal(cs.Me, en.Me) || !bytes.Equal(cs.Self, en.Self) {
			cs.Me, cs.Self = en.Me, en.Self
			e.st.MarkChat(key)
		}
		if cs.Creating {
			cs.Creating = false
			e.st.MarkChat(key)
		}
		if cs.Deleted == "" && cs.Gen != 0 && en.Gen != 0 && cs.Gen != en.Gen {
			e.chatGone(key, "the chat's box was deleted and created again by someone")
		}
		if cs.Gen == 0 {
			cs.Gen = en.Gen
		}
		want := !en.Left && cs.Deleted == ""
		if en.Left && en.Kind == proto.EntryGroup {
			e.leaveAfterHellos(key)
		}
		if cs.Following && !want {
			// A group that was left is read up to its head before that, so
			// that the member check is made: see stopFollowing. A hidden
			// direct chat needs no such check, and its server is not asked.
			if en.Kind == proto.EntryDirect {
				cs.Following = false
				e.st.MarkChat(key)
			}
		} else if want && !cs.Following {
			cs.Following = true
			e.st.MarkChat(key)
			// added by another device: its server may have refused only the
			// chats known here before
			e.acct().Refused = remove(e.acct().Refused, proto.ServerKey(cs.Server))
		}
	}
}

// stopFollowing ends, after the boxes were read, the following of the
// groups marked left. One whose server did not answer is not read again.
func (e *Engine) stopFollowing() {
	for _, cs := range e.st.Chats {
		if en := e.entryOf(cs); cs.Following && en != nil && en.Left {
			cs.Following = false
			e.st.MarkChat(ChatKey(cs.Secret))
		}
	}
}

// chatGone records that a chat no longer exists on the server.
func (e *Engine) chatGone(key, reason string) {
	cs := e.st.Chats[key]
	if cs == nil || cs.Deleted != "" {
		return
	}
	if cs.Creating {
		return
	}
	if cs.Deleting {
		// this device's own deletion, whose answer was lost
		reason = "deleted by you"
		cs.Deleting = false
	}
	cs.Deleted = reason
	cs.Following = false
	e.st.MarkChat(key)
	// Drop records queued for its messages box. What the user wrote is kept
	// nowhere else, and a command that ended said that it is queued.
	var unsent []string
	e.dropOutbox(func(it *OutItem) bool {
		drop := it.Chat == key && !it.Files
		if drop {
			e.lose(it.ID, reason)
			if it.Purpose == PurposeMsg {
				unsent = append(unsent, e.queuedText(it))
			}
		}
		return drop
	})
	for _, text := range unsent {
		e.warnf("chat %s: a message that still waited is not sent: %s%s", Quoted(e.chatTitle(key)), reason, text)
	}
	// A client that learns that the messages box no longer exists
	// deletes its files box, in case a deletion was interrupted; for a
	// group, only the owner can.
	en := e.entry(key)
	if en != nil && (en.Kind == proto.EntryDirect || en.Owner != nil) {
		e.deleteFilesBox(key, en)
	}
	// Its history is kept as an imported history (plan 3.8).
	e.warnf("chat %s: %s; %s", Quoted(e.chatTitle(key)), reason, e.keepDeletedNote(key))
}

func (e *Engine) deleteFilesBox(key string, en *proto.ChatEntry) error {
	cs := e.st.Chats[key]
	fk := filesKeys(cs.Secret)
	s, err := e.conn(cs.Server)
	if err != nil {
		return err
	}
	req := wire.DelReq{Box: fk.ID, Token: fk.Token}
	if en != nil {
		req.Owner = ownerToken(en.Owner)
	}
	ctx, cancel := e.ctx()
	defer cancel()
	err = s.conn.Del(ctx, req)
	if wire.Code(err) == "notfound" {
		return nil
	}
	return err
}

// entry returns the blob entry of a chat, or nil.
func (e *Engine) entry(key string) *proto.ChatEntry {
	cs := e.st.Chats[key]
	if cs == nil {
		return nil
	}
	return e.entryOf(cs)
}

func (e *Engine) entryOf(cs *ChatState) *proto.ChatEntry {
	b := e.Blob()
	if b == nil {
		return nil
	}
	en := b.Find(cs.Secret)
	if en == nil || !en.Usable {
		return nil
	}
	return en
}

// accountRead reports whether the account box is read up to its head and
// followed on an open connection, so that the blob is the latest one.
func (e *Engine) accountRead() bool {
	s := e.conns[proto.ServerKey(e.acct().Server)]
	return s != nil && s.subscribed[e.accountKeys().ID]
}

// --- Interrupted steps ---

// selfHeal writes the hello or leave that an interrupted step left out
// (sections "Creating a Direct Chat" and "Members, Name and Leaving"),
// and tells the groups a changed name with a hello. A direct chat gets no
// such hello: the other side sees the name they gave the chat, and the
// record would only notify them of nothing.
func (e *Engine) selfHeal() bool {
	b := e.Blob()
	if b == nil || e.acct().Stopped != "" {
		return false
	}
	progress := false
	reread := false
	for _, en := range b.Entries() {
		key := ChatKey(en.Secret)
		cs := e.st.Chats[key]
		if cs == nil || cs.Deleted != "" || cs.Creating || cs.Cursor == 0 && !cs.Following {
			continue
		}
		if s := e.conns[proto.ServerKey(cs.Server)]; s == nil || !s.subscribed[e.boxKeys(key).ID] {
			continue // not read up to its head: what seems left out may be there
		}
		if en.Kind == proto.EntryDirect {
			if en.Left || e.queuedFor(key, PurposeHello) || e.hasHello(key, en.Me, true) {
				continue
			}
			if err := e.queueMessage(key, proto.HelloJSON(randomID(), e.nowMS(), en.Me, b.Name), proto.TypeHello, PurposeHello); err == nil {
				progress = true
			}
			continue
		}
		if en.Kind != proto.EntryGroup || e.queuedFor(key, PurposeHello) || e.queuedFor(key, PurposeLeave) {
			continue
		}
		view := e.GroupView(key)
		member := view.IsMember(en.Me)
		renamed := e.nameCheck[key] && member && !en.Left && view.Members[ijson.B64(en.Me)].Name != proto.CutTitle(b.Name, maxTitle) && e.ContinuedBy(key) == ""
		if !renamed && len(e.acct().Pending) == 0 {
			delete(e.nameCheck, key)
		}
		if member == !en.Left && !renamed {
			delete(e.healReread, key)
			continue
		}
		if !e.healReread[key] {
			// Read the account box again before acting on the entry: the
			// blob changes before the hello or leave is written.
			e.healReread[key] = true
			if !reread {
				reread = true
				if s, err := e.conn(e.acct().Server); err == nil {
					s.subscribed[e.accountKeys().ID] = false
					e.syncBox(s, "")
				}
			}
			progress = true
			continue
		}
		if renamed && !e.accountRead() {
			continue // the blob here may be outdated, and the name in it the old one
		}
		delete(e.healReread, key)
		if en.Left {
			if err := e.queueMessage(key, proto.LeaveJSON(randomID(), e.nowMS(), en.Me), proto.TypeLeave, PurposeLeave); err == nil {
				progress = true
			}
		} else {
			if err := e.queueMessage(key, proto.HelloJSON(randomID(), e.nowMS(), en.Me, b.Name), proto.TypeHello, PurposeHello); err == nil {
				progress = true
			}
		}
	}
	return progress
}
