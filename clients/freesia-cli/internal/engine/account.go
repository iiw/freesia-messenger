package engine

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"unicode/utf16"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// HasAccount reports whether the home holds an account.
func (e *Engine) HasAccount() bool { return e.st.Account != nil }

// Stopped returns why this device stopped using the account box, or
// "" while it uses it.
func (e *Engine) Stopped() string { return e.acct().Stopped }

// KeyDead reports whether the account key in this home is known to open
// nothing any more. A server that refused the account box may only have
// been unwell (sync --retry), so its refusal does not count.
func (e *Engine) KeyDead() bool {
	s := e.Stopped()
	return s != "" && s != stoppedRefused
}

// PendingChanges returns how many blob changes are not stored yet.
func (e *Engine) PendingChanges() int { return len(e.acct().Pending) }

// AccountKey returns the account key text.
func (e *Engine) AccountKey() []byte {
	k := proto.Key{Kind: proto.KindAccount, Server: e.acct().Server, Secret: e.acct().Master}
	return k.Encode()
}

// CreateAccount creates a new account on a server (section "Creating an
// Account"). The state must hold no account, or one that was never read
// from a server: its creation or sign-in failed.
func (e *Engine) CreateAccount(server, invite, name string) error {
	if e.SignedIn() {
		return errors.New("this home already holds an account")
	}
	if _, err := proto.ParseAddress(server); err != nil {
		return fmt.Errorf("%w: %s", err, server)
	}
	norm, ok := proto.NormalizeInvite(invite)
	if !ok {
		return errors.New("the invite code is not 20 characters of the Crockford base32 alphabet")
	}
	if err := checkTitle(name, maxTitle); err != nil {
		return err
	}
	if a := e.st.Account; a != nil && a.Creating && proto.SameServer(a.Server, server) {
		// the same creation again: the server may have stored the first try
		if b := e.firstBlob(); b.Name == name && b.Invite == proto.DisplayInvite(norm) {
			return e.finishCreate()
		}
	}
	e.st.Account = &Account{Master: fcrypto.Random(64), Server: server}
	b := proto.NewBlob(name, proto.DisplayInvite(norm))
	rec := fcrypto.Seal(e.accountKeys(), fcrypto.Pad(b.Encode()))
	a := e.acct()
	a.PendingRec = rec
	a.Creating = true
	if err := e.Save(); err != nil {
		return err
	}
	return e.finishCreate()
}

// SignedIn reports whether the home holds an account whose blob was read.
// Without one, an earlier create or signin failed (a typo in the address,
// the code or the key), and another may take its place.
func (e *Engine) SignedIn() bool {
	return e.st.Account != nil && (e.st.Account.BlobText != "" || len(e.st.Chats) > 0)
}

// firstBlob reads the blob of an account being created.
func (e *Engine) firstBlob() *proto.Blob {
	if text, err := openText(e.accountKeys(), e.acct().PendingRec); err == nil {
		if b, err := proto.ParseBlob(text); err == nil {
			return b
		}
	}
	return proto.NewBlob("", "")
}

// finishCreate writes the first blob with invite and expect 0. A
// conflict means an earlier attempt stored it.
func (e *Engine) finishCreate() error {
	a := e.acct()
	b := e.firstBlob()
	s, err := e.dial(a.Server)
	if err != nil {
		return err
	}
	e.conns[proto.ServerKey(a.Server)] = s
	k := e.accountKeys()
	zero := uint64(0)
	ctx, cancel := e.ctx()
	ok, err := s.conn.Put(ctx, wire.PutReq{Box: k.ID, Token: k.Token, Expect: &zero, Invite: b.Invite, Record: a.PendingRec})
	cancel()
	e.markAccepted(s)
	switch {
	case err == nil:
		a.Creating = false
		if err := e.ownAck(s, "", ok, a.PendingRec); err != nil {
			return err
		}
		a.PendingRec = nil
	case wire.Code(err) == "conflict":
		a.Creating = false
		a.PendingRec = nil
		s.subscribed = map[[32]byte]bool{}
		if err := e.syncBox(s, ""); err != nil {
			return err
		}
	case errors.Is(err, wire.ErrNotAccepted):
		e.dropConn(s)
		return ErrRefused
	case wire.Code(err) == "invite", wire.Code(err) == "limit":
		return errors.New(refused(wire.Code(err), "the invite code"))
	default:
		return err
	}
	return e.Save()
}

// SignIn starts using an existing account from its key text (section
// "Signing In").
func (e *Engine) SignIn(keyText []byte) error {
	k, err := proto.ParseKey(bytes.TrimSpace(keyText))
	if err != nil {
		return err
	}
	if k.Kind != proto.KindAccount {
		return errors.New("this is not an account key")
	}
	if e.SignedIn() {
		return e.signInAgain(k)
	}
	e.st.Account = &Account{Master: k.Secret, Server: k.Server}
	if err := e.Save(); err != nil {
		return err
	}
	if err := e.Sync(); err != nil {
		return err
	}
	if e.Blob() == nil {
		return errors.New("the account box holds no blob")
	}
	return nil
}

// --- Blob changes ---

// applyChange applies one change to a blob. It reports whether the blob
// changed.
func applyChange(b *proto.Blob, c Change) bool {
	switch c.Op {
	case OpName:
		if b.Name == c.Text {
			return false
		}
		b.Name = c.Text
		return true
	case OpInvite:
		if b.Invite == c.Text {
			return false
		}
		b.Invite = c.Text
		return true
	case OpAdd, OpReadd:
		e, err := proto.ParseEntry([]byte(c.Text))
		if err != nil || e.Secret == nil {
			return false
		}
		if cur := b.Find(e.Secret); cur != nil {
			if c.Op == OpAdd && cur.Usable && cur.Left {
				cur.Left = false
				return true
			}
			return false
		}
		b.Chats = append(b.Chats, e)
		return true
	case OpEntry:
		// Replace the entry with this secret by the given one, or add it.
		e, err := proto.ParseEntry([]byte(c.Text))
		if err != nil || e.Secret == nil {
			return false
		}
		for i, cur := range b.Chats {
			if cur.Secret != nil && bytes.Equal(cur.Secret, e.Secret) {
				if cur.Value().String() == e.Value().String() {
					return false
				}
				b.Chats[i] = e
				return true
			}
		}
		b.Chats = append(b.Chats, e)
		return true
	case OpRaw:
		// An entry without a usable secret: added once, as it is.
		e, err := proto.ParseEntry([]byte(c.Text))
		if err != nil {
			return false
		}
		for _, cur := range b.Chats {
			if cur.Value().String() == e.Value().String() {
				return false
			}
		}
		b.Chats = append(b.Chats, e)
		return true
	case OpSet:
		cur := b.Find(c.Secret)
		if cur == nil || !cur.Usable {
			return false
		}
		changed := false
		if c.Left != nil && cur.Left != *c.Left {
			cur.Left = *c.Left
			changed = true
		}
		if c.Via != "" && cur.Kind == proto.EntryDirect && cur.Via != c.Via {
			cur.Via = c.Via
			changed = true
		}
		if c.Title != "" && cur.Kind == proto.EntryDirect && cur.Title != c.Title {
			cur.Title = c.Title
			changed = true
		}
		return changed
	}
	return false
}

// blobDiff lists, as changes, what changed between two blobs of the old
// box: added or changed entries, name and invite.
func blobDiff(from, to *proto.Blob) []Change {
	var out []Change
	if to.Name != from.Name {
		out = append(out, Change{Op: OpName, Text: to.Name})
	}
	if to.Invite != from.Invite {
		out = append(out, Change{Op: OpInvite, Text: to.Invite})
	}
	seen := map[string]bool{}
	for _, en := range to.Chats {
		text := en.Value().String()
		if en.Secret == nil {
			known := false
			for _, o := range from.Chats {
				if o.Secret == nil && o.Value().String() == text {
					known = true
				}
			}
			if !known {
				out = append(out, Change{Op: OpRaw, Text: text})
			}
			continue
		}
		if seen[string(en.Secret)] {
			continue
		}
		seen[string(en.Secret)] = true
		old := from.Find(en.Secret)
		switch {
		case old == nil:
			out = append(out, Change{Op: OpReadd, Text: text})
		case old.Value().String() == text:
		case old.Usable && en.Usable && sameButLeftVia(old, en):
			c := Change{Op: OpSet, Secret: en.Secret}
			if old.Left != en.Left {
				c.Left = new(en.Left)
			}
			if old.Via != en.Via {
				c.Via = en.Via
			}
			out = append(out, c)
		default:
			out = append(out, Change{Op: OpEntry, Text: text})
		}
	}
	return out
}

// sameButLeftVia reports whether two entries differ in left and via
// only, so that the change is applied member by member.
func sameButLeftVia(a, b *proto.ChatEntry) bool {
	c := a.Clone()
	c.Left = b.Left
	c.Via = b.Via
	return c.Value().String() == b.Value().String()
}

// nextBlob applies changes to a copy of a blob, with rev one more and
// without moved (section "Updating the Blob"). changed is false when no
// change alters the blob.
func nextBlob(cur *proto.Blob, changes []Change) (nb *proto.Blob, changed bool) {
	nb = cur.Clone()
	for _, c := range changes {
		if applyChange(nb, c) {
			changed = true
		}
	}
	nb.Rev = cur.Rev + 1
	nb.Moved = false
	return nb, changed
}

// trimOldBlobs deletes the versions of the blob older than the one
// stored at seq; a failure leaves them for the next update.
func (e *Engine) trimOldBlobs(s *srv, k fcrypto.Keys, seq uint64) {
	if seq > 1 {
		ctx, cancel := e.ctx()
		s.conn.Del(ctx, wire.DelReq{Box: k.ID, Token: k.Token, Upto: seq - 1})
		cancel()
	}
}

// change queues a blob change and stores it. A change that would make the
// blob too long is refused before it is queued: queued, it would stay in
// front of every later change, and none of them could be stored (review
// 16; an account of some thousands of chats).
func (e *Engine) change(c Change) error {
	if !e.blobTakes(c) {
		return errBlobFull
	}
	e.acct().Pending = append(e.acct().Pending, c)
	return e.updateBlob()
}

// blobTakes reports whether the blob, with the queued changes and c,
// still fits into one record.
func (e *Engine) blobTakes(c Change) bool {
	cur := e.Blob()
	if cur == nil {
		return true
	}
	nb, _ := nextBlob(cur, append(slices.Clip(e.acct().Pending), c))
	return blobFits(nb)
}

// errBlobFull: the blob would be longer than the largest record.
var errBlobFull = Advise("the change would make the account's list of chats longer than the largest record",
	"The account cannot take more chats or changes of this size.")

// blobFits reports whether the blob fits into one record.
func blobFits(b *proto.Blob) bool {
	return len(fcrypto.Pad(b.Encode()))+fcrypto.MinRecord <= fcrypto.MaxRecord
}

// ErrAccountCodeDisabled is returned when a put to the account box is
// refused with invite (section "Changing the Master Secret").
var ErrAccountCodeDisabled = Advise("the invite code of the account box is disabled",
	"The change stays queued. If another device of yours has made a new account key, sign in with it (signin); otherwise move the account to a new code: account move --invite NEW-CODE (--key-out FILE | --show-key).")

// ErrAccountStopped is returned when the account box can no longer be
// used.
var ErrAccountStopped = errors.New("this device no longer uses the account")

// updateBlob stores the pending changes (section "Updating the Blob").
func (e *Engine) updateBlob() error {
	a := e.acct()
	if kc := a.Rekey; kc != nil && (kc.Closed || kc.Step >= 5) {
		// The old box is closed or being deleted: no client writes after
		// the closing blob. The changes go to the new box once the
		// master secret change is finished.
		return nil
	}
	for attempt := 0; len(a.Pending) > 0; attempt++ {
		if a.Stopped != "" {
			return fmt.Errorf("%w: %s", ErrAccountStopped, a.Stopped)
		}
		if attempt > 20 {
			return Advise("the blob keeps changing", "Try again later.")
		}
		// The connection comes first: a new one reads the account box, and
		// the change is made to the blob that the cursor (expect) names.
		s, err := e.conn(a.Server)
		if err != nil {
			return err
		}
		if a.Stopped != "" {
			continue
		}
		cur := e.Blob()
		if cur == nil {
			return errNoBlob
		}
		nb, changed := nextBlob(cur, a.Pending)
		if !changed {
			a.Pending = nil
			return e.Save()
		}
		if nb.Rev >= ijson.MaxInt {
			return errors.New("the blob revision cannot grow further")
		}
		rec, fits := sealPadded(e.accountKeys(), nb.Encode())
		if !fits {
			return errBlobFull
		}
		a.PendingRec = rec
		a.PendingRecN = len(a.Pending)
		if err := e.Save(); err != nil {
			return err
		}
		k := e.accountKeys()
		expect := a.Cursor
		ctx, cancel := e.ctx()
		ok, err := s.conn.Put(ctx, wire.PutReq{Box: k.ID, Token: k.Token, Expect: &expect, Record: rec})
		cancel()
		switch wire.Code(err) {
		case "":
			if err != nil {
				e.dropConn(s)
				return err
			}
			if err := e.ownAck(s, "", ok, rec); err != nil {
				return err
			}
			if a.PendingRec != nil && bytes.Equal(a.PendingRec, rec) {
				// Not processed in order yet; it is stored all the same.
				e.ownBlobStored()
			}
			e.trimOldBlobs(s, k, ok.Seq)
		case "conflict":
			if err := e.syncBox(s, ""); err != nil {
				return err
			}
		case "notfound":
			e.stopAccount("the account box no longer exists")
		case "invite":
			return ErrAccountCodeDisabled
		case "limit":
			return errors.New(refused("limit", "the account's invite code") + "; the change stays queued")
		default:
			return err
		}
	}
	return e.Save()
}

// SetName changes the display name in the blob and tells the user's groups
// (selfHeal writes the hellos). In a direct chat only a new contact sees it.
func (e *Engine) SetName(name string) error {
	if err := checkTitle(name, maxTitle); err != nil {
		return err
	}
	if err := e.Sync(); err != nil {
		return err
	}
	if err := e.change(Change{Op: OpName, Text: name}); err != nil {
		return err
	}
	for key := range e.st.Chats {
		e.nameCheck[key] = true
	}
	return e.Sync()
}

// SetInvite changes the invite code the account creates its new chats
// and groups with (the blob's invite), for example to a new code from
// the operator. Boxes made already stay on the code that made them; the
// account box moves only with account move.
func (e *Engine) SetInvite(code string) (string, error) {
	shown, err := displayInvite(code)
	if err != nil {
		return "", err
	}
	if err := e.Sync(); err != nil {
		return "", err
	}
	if err := e.change(Change{Op: OpInvite, Text: shown}); err != nil {
		return "", err
	}
	// chats whose creation the old code could not pay for
	if e.retryHeld(func(it *OutItem) bool { return it.CreateID != 0 }) {
		return shown, e.Sync()
	}
	return shown, nil
}

// checkText refuses a string that cannot go into a JSON text unchanged.
func checkText(s string) error {
	if !ijson.ValidString(s) {
		return errors.New("the text is not valid UTF-8 or holds noncharacters")
	}
	return nil
}

// The longest display name and contact title, and the longest group
// title, in UTF-16 code units: the PWA's limits (MAX_TITLE and
// MAX_GROUP_TITLE in its js/chats.js), so a name typed here shows
// whole on the user's other devices.
const (
	maxTitle      = proto.MaxTitle
	maxGroupTitle = proto.MaxGroupTitle
)

// maxAddress is the longest address of a server this client adds a chat
// on, as in the PWA; no real one comes near. With the titles, which are
// cut, it keeps what others chose from filling the account blob (one
// record): a change that does not fit stays pending, and every later one
// would fail with it.
const maxAddress = 2048

// checkTitle is checkText with a length limit in UTF-16 code units.
func checkTitle(s string, limit int) error {
	if err := checkText(s); err != nil {
		return err
	}
	n := 0
	for _, r := range s {
		n += utf16.RuneLen(r)
	}
	if n > limit {
		return fmt.Errorf("the text is too long: at most %d characters", limit)
	}
	return nil
}

// Unsent counts what this device has not stored on a server yet: queued
// records (messages, file parts, invitations), file uploads and blob
// changes. Signing out loses them.
func (e *Engine) Unsent() (records, uploads, changes int) {
	a := e.acct()
	if a == nil {
		return 0, 0, 0
	}
	return len(a.Outbox), len(a.Uploads), len(a.Pending)
}

// SignOut erases this device's copy of the account (plan 5.4, "Sign out
// on this device"): the master secret, every chat's history, the
// downloaded files and the imported histories. Servers are not
// contacted, so the user's other devices keep working. The account file
// goes last: an interrupted sign-out leaves an account that the next
// sync fills again, never chats without an account.
func (e *Engine) SignOut() error {
	for k, s := range e.conns {
		s.conn.Close()
		delete(e.conns, k)
	}
	home := e.st.Home
	if err := removeOwn(home); err != nil {
		return err
	}
	// with the copy a save that was interrupted may have left: it holds
	// the master secret too
	for _, f := range []string{"account.json.tmp", "account.json"} {
		if err := os.Remove(filepath.Join(home, f)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	e.st.Account = nil
	e.st.Chats = map[string]*ChatState{}
	e.st.dirty = map[string]bool{}
	e.st.Damaged = map[string]string{}
	return makeHome(home) // the home it was, whatever else is left in it
}
