package engine

import (
	"errors"
	"fmt"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// This file changes the master secret (section "Changing the Master
// Secret"): after a leak, to move the account to a new invite code, and
// to create a new account box from this device's copy of the blob. The
// old master secret stays in Account.Master, and the old box is
// followed as before, until step 5 deletes it; the new secret and every
// record written in the steps are kept in Account.Rekey until then.

// Reasons for a change of the master secret.
const (
	RekeyLeak    = "leak"    // the master secret leaked
	RekeyMove    = "move"    // the invite code of the account box is disabled
	RekeyRestore = "restore" // the old box is gone and no device has a newer key
)

// rekeyMaxTries is how many conflicts step 4 takes before it goes on to
// step 5 without a closing blob.
const rekeyMaxTries = 5

// RekeyOptions controls ChangeKey.
type RekeyOptions struct {
	Reason string // when starting: RekeyLeak, RekeyMove or RekeyRestore
	Invite string // the code for the new box; "" keeps the blob's
	// SaveKey makes the user save the new account key (step 3). Without
	// it, the change stops before step 3 with ErrSaveNewKey.
	SaveKey func(key []byte) error
	// NoOtherKey is the user's answer that no other device has made a
	// new account key.
	NoOtherKey bool
}

// ErrAskOtherKey is returned when the old account box is found gone
// before this device closed it: the user must say whether another device
// made a new key.
var ErrAskOtherKey = Advise("the old account box was deleted or created again before this device closed it",
	"If another device of yours has made a new account key, cancel this change (account change-key --cancel) and sign in with that key; otherwise run the command again with --no-other-key.")

// ErrSaveNewKey is returned when the new box exists but the user has not
// saved the new account key yet.
var ErrSaveNewKey = Advise("the new account box exists, but the new account key is not saved yet",
	"Run account change-key with --key-out FILE or --show-key.")

// errNewBoxAdvice is the advice when the new account box cannot be
// created.
const errNewBoxAdvice = "Nothing changed, and your other devices keep using the old box: run again with another --invite, or drop the change with account change-key --cancel."

// ErrOtherDeviceChanged is returned when another device closed the old
// box first.
var ErrOtherDeviceChanged = Advise("another device changed the master secret first",
	"This device forgot its own new key and deleted its new box. Sign in with the current account key (signin, key text on stdin).")

func (e *Engine) newAccountKeys() fcrypto.Keys { return fcrypto.BoxKeys(e.acct().Rekey.Master) }

// NewAccountKey returns the key text of the new account while a change
// is in progress, or nil.
func (e *Engine) NewAccountKey() []byte {
	a := e.acct()
	if a == nil || a.Rekey == nil || a.Rekey.Cancelled {
		return nil
	}
	k := proto.Key{Kind: proto.KindAccount, Server: a.Server, Secret: a.Rekey.Master}
	return k.Encode()
}

// Rekey returns the master secret change in progress, or nil.
func (e *Engine) Rekey() *KeyChange {
	if e.acct() == nil {
		return nil
	}
	return e.acct().Rekey
}

// ChangeKey starts or continues a change of the master secret. It
// returns nil once the change is finished and the device uses the new
// account box.
func (e *Engine) ChangeKey(o RekeyOptions) error {
	if e.st.Account == nil {
		return ErrNoAccount
	}
	a := e.acct()
	if a.Creating {
		return Advise("the account is not created yet", "Run sync.")
	}
	if a.Rekey != nil && a.Rekey.Cancelled {
		if err := e.abandonRekey(); err != nil {
			return err
		}
	}
	if a.Rekey != nil {
		a.Rekey.CancelAsk = false // the user goes on with it after all
	}
	if a.Rekey == nil {
		if err := e.startRekey(o); err != nil {
			return err
		}
	} else if o.Invite != "" {
		inv, err := displayInvite(o.Invite)
		if err != nil {
			return err
		}
		kc := a.Rekey
		if inv != kc.Invite {
			if kc.Step > 2 {
				return Advise(fmt.Sprintf("the new account box exists already, created with the code %s", kc.Invite), "Continue without --invite.")
			}
			// Nothing is stored yet: the record of step 2 is made again
			// with the new code.
			kc.Invite = inv
			kc.FirstRec = nil
		}
	}
	if o.NoOtherKey {
		a.Rekey.NoOtherKey = true
	}
	if err := e.Save(); err != nil {
		return err
	}
	if err := e.runRekey(o.SaveKey); err != nil {
		return err
	}
	return e.Sync()
}

func displayInvite(code string) (string, error) {
	norm, ok := proto.NormalizeInvite(code)
	if !ok {
		return "", errors.New("the invite code is not 20 characters of the Crockford base32 alphabet")
	}
	return proto.DisplayInvite(norm), nil
}

// startRekey makes step 1: a new master secret, kept until the change is
// finished.
func (e *Engine) startRekey(o RekeyOptions) error {
	a := e.acct()
	switch o.Reason {
	case RekeyLeak, RekeyMove:
		if a.Stopped != "" {
			return withAdvice(fmt.Errorf("%w: %s", ErrAccountStopped, a.Stopped), "Sign in with the current account key (signin), or, if no device of yours has one, create a new account box with account restore.")
		}
		if o.Reason == RekeyMove && o.Invite == "" {
			return errors.New("moving the account needs a new invite code from the server's operator (--invite CODE)")
		}
		if err := e.Sync(); err != nil {
			return err
		}
		if a.Stopped != "" {
			return fmt.Errorf("%w: %s", ErrAccountStopped, a.Stopped)
		}
	case RekeyRestore:
		if a.Stopped == "" {
			return Advise("this device still uses the account box", "account restore is for an account box that is gone; after a leak, use account change-key.")
		}
		if !o.NoOtherKey {
			return Advise("account restore needs --no-other-key", "Has another device of yours made a new account key already? If so, sign in with it (signin). Otherwise run account restore again with --no-other-key, so that your devices do not end up in two new accounts.")
		}
	default:
		return fmt.Errorf("unknown reason %q", o.Reason)
	}
	b := e.Blob()
	if b == nil {
		return errors.New("this device holds no copy of the blob")
	}
	invite := b.Invite
	if o.Invite != "" {
		inv, err := displayInvite(o.Invite)
		if err != nil {
			return err
		}
		invite = inv
	} else if o.Reason == RekeyLeak {
		e.warnf("the account's invite code leaked with the master secret: if the operator gave you a new code, use it (--invite CODE); the old one is used now")
	}
	a.Rekey = &KeyChange{Master: fcrypto.Random(64), Invite: invite, Reason: o.Reason, Step: 2, NoOtherKey: o.NoOtherKey}
	return e.Save()
}

// runRekey runs the steps that are left.
func (e *Engine) runRekey(saveKey func([]byte) error) error {
	a := e.acct()
	for range 50 {
		kc := a.Rekey
		if kc == nil {
			return nil
		}
		if kc.Cancelled || kc.CancelAsk {
			err := e.abandonRekey()
			if !errors.Is(err, errRekeyClosed) {
				return err
			}
			// it can only be finished
			kc.CancelAsk = false
			e.warnf("the key change can no longer be dropped: the old account box is closed. It is finished now: use the new account key")
			continue
		}
		if kc.OtherKey {
			if err := e.abandonRekey(); err != nil {
				return err
			}
			return ErrOtherDeviceChanged
		}
		if a.Stopped != "" && kc.Step < 5 && !kc.NoOtherKey && kc.Reason != RekeyRestore {
			return ErrAskOtherKey
		}
		var err error
		switch kc.Step {
		case 2:
			err = e.rekeyCreate()
		case 3:
			if saveKey == nil {
				return ErrSaveNewKey
			}
			if err := saveKey(e.NewAccountKey()); err != nil {
				return fmt.Errorf("the new account key was not saved: %w", err)
			}
			kc.Step = 4
			err = e.Save()
		case 4:
			err = e.rekeyClose()
		case 5:
			err = e.rekeyDelete()
		default:
			return fmt.Errorf("unknown step %d of the master secret change", kc.Step)
		}
		if err != nil {
			e.saveOrWarn()
			return err
		}
	}
	return Advise("the master secret change makes no progress", "Try again later.")
}

// resumeRekey continues an interrupted change during sync: steps 4 and
// 5 need nothing from the user.
func (e *Engine) resumeRekey() {
	kc := e.acct().Rekey
	if kc.Step < 4 && !kc.OtherKey && !kc.Cancelled {
		e.warnf("a change of the master secret is unfinished: continue it with account change-key (--key-out FILE | --show-key), or drop it with account change-key --cancel")
		return
	}
	if err := e.runRekey(nil); err != nil {
		e.warnf("master secret change: %v", err)
	}
}

// accountConn returns a connection to the account's server, also when
// the server no longer accepts the old account box: then a bare
// connection is opened, and the caller's request is its first.
func (e *Engine) accountConn() (*srv, error) {
	a := e.acct()
	sk := proto.ServerKey(a.Server)
	if s := e.conns[sk]; s != nil && s.conn.Alive() {
		return s, nil
	}
	s, err := e.conn(a.Server)
	if err == nil || errors.Is(err, errWaiting) {
		return s, err
	}
	if s, err = e.dial(a.Server); err != nil {
		return nil, err
	}
	e.conns[sk] = s
	return s, nil
}

var errNewBoxGone = Advise("the new account box no longer exists on the server", "Cancel this change (account change-key --cancel) and start again.")

// errNewBoxRefused is returned when the server accepts neither account
// box: both are gone, or it is only in trouble.
var errNewBoxRefused = Advise("the server does not accept the new account box",
	"It may only be in trouble: run sync --retry later. If that does not help, the box is gone: cancel this change (account change-key --cancel) and start again.")

// rekeyConn returns a connection to the account's server on which the
// server has sent hi. Once the new box exists, it is asked for first: the
// old box is neither closed nor deleted without it, and on a new
// connection the old one may be gone (section "Silent Server").
func (e *Engine) rekeyConn() (*srv, error) {
	s, err := e.accountConn()
	if err != nil {
		return nil, err
	}
	if kc := e.acct().Rekey; kc != nil && kc.Step > 2 {
		nk := e.newAccountKeys()
		_, _, err := e.get(s, wire.GetReq{Box: nk.ID, Token: nk.Token, Limit: 1})
		if err != nil {
			if wire.Code(err) == "" {
				e.dropConn(s)
			}
			if errors.Is(err, wire.ErrNotAccepted) {
				return nil, errNewBoxRefused
			}
			if wire.Code(err) == "notfound" {
				return nil, errNewBoxGone
			}
			return nil, err
		}
		e.markAccepted(s)
		if kc.Refused { // only in trouble, then: a later refusal is a first one again
			kc.Refused = false
			e.saveOrWarn()
		}
	}
	return s, nil
}

// rekeyCreate is step 2: the current blob, with the changes this device
// still keeps, goes to the new box with rev 1 and the code used.
func (e *Engine) rekeyCreate() error {
	a := e.acct()
	kc := a.Rekey
	nk := e.newAccountKeys()
	if kc.FirstRec == nil {
		b := e.Blob()
		if b == nil {
			return errors.New("this device holds no copy of the blob")
		}
		nb, _ := nextBlob(b, a.Pending)
		nb.Rev = 1
		nb.Invite = kc.Invite
		text := nb.Encode()
		rec, ok := sealPadded(nk, text)
		if !ok {
			return errors.New("the blob is longer than the largest record")
		}
		kc.FirstRec = rec
		kc.Carried = a.BlobText
		kc.NewBlob = string(text)
		if err := e.Save(); err != nil {
			return err
		}
	}
	s, err := e.rekeyConn()
	if err != nil {
		return err
	}
	zero := uint64(0)
	ctx, cancel := e.ctx()
	ok, err := s.conn.Put(ctx, wire.PutReq{Box: nk.ID, Token: nk.Token, Expect: &zero, Invite: kc.Invite, Record: kc.FirstRec})
	cancel()
	e.markAccepted(s)
	switch code := wire.Code(err); code {
	case "":
		if errors.Is(err, wire.ErrNotAccepted) {
			e.dropConn(s)
			return withAdvice(fmt.Errorf("the server did not accept the invite code %s for the new account box", kc.Invite), errNewBoxAdvice)
		}
		if err != nil {
			e.dropConn(s)
			return err
		}
		kc.NewGen = ok.Gen
	case "conflict":
		// Nobody else knows the new secret: an earlier attempt stored
		// the blob and its ok was lost.
		text, _, gen, err := e.readNewAccountBox(s)
		if err != nil {
			return err
		}
		kc.NewGen = gen
		if text != "" {
			kc.NewBlob = text
		}
	case "invite", "limit":
		return withAdvice(fmt.Errorf("the new account box was not created: %s", refused(code, "the invite code "+kc.Invite)), errNewBoxAdvice)
	default:
		return err
	}
	kc.Step = 3
	return e.Save()
}

// readNewAccountBox reads the whole new account box and returns the
// text of its current blob, its head and its generation.
func (e *Engine) readNewAccountBox(s *srv) (text string, head, gen uint64, err error) {
	nk := e.newAccountKeys()
	var after, bestRev, bestSeq uint64
	for {
		from := after
		recs, end, err := e.get(s, wire.GetReq{Box: nk.ID, Token: nk.Token, After: after})
		if err != nil {
			if wire.Code(err) == "" {
				e.dropConn(s)
			}
			if wire.Code(err) == "notfound" {
				return "", 0, 0, errNewBoxGone
			}
			return "", 0, 0, err
		}
		head, gen = end.Head, end.Gen
		for _, r := range recs {
			after = max(after, r.Seq)
			t, err := openText(nk, r.Record)
			if err != nil {
				continue
			}
			b, err := proto.ParseBlob(t)
			if err != nil {
				continue
			}
			if text == "" || b.Rev > bestRev || b.Rev == bestRev && r.Seq > bestSeq {
				text, bestRev, bestSeq = string(t), b.Rev, r.Seq
			}
		}
		if !end.More {
			return text, head, gen, nil
		}
		if after == from {
			return "", 0, 0, errEmptyAnswer
		}
	}
}

// updateNewBox applies changes to the blob of the new box, as section
// "Updating the Blob" does for the account box.
func (e *Engine) updateNewBox(s *srv, changes []Change) error {
	kc := e.acct().Rekey
	nk := e.newAccountKeys()
	for range 20 {
		text, head, gen, err := e.readNewAccountBox(s)
		if err != nil {
			return err
		}
		if kc.NewGen != 0 && gen != kc.NewGen {
			return Advise("the new account box was deleted and created again by someone", "Cancel this change (account change-key --cancel) and start again.")
		}
		cur, err := proto.ParseBlob([]byte(text))
		if err != nil {
			return errors.New("the new account box holds no blob")
		}
		kc.NewBlob = text
		nb, changed := nextBlob(cur, changes)
		if !changed {
			return e.Save()
		}
		out := nb.Encode()
		rec, fits := sealPadded(nk, out)
		if !fits {
			return errors.New("the change would make the blob longer than the largest record")
		}
		expect := head
		ctx, cancel := e.ctx()
		ok, err := s.conn.Put(ctx, wire.PutReq{Box: nk.ID, Token: nk.Token, Expect: &expect, Record: rec})
		cancel()
		switch wire.Code(err) {
		case "":
			if err != nil {
				e.dropConn(s)
				return err
			}
			kc.NewBlob = string(out)
			e.trimOldBlobs(s, nk, ok.Seq)
			return e.Save()
		case "conflict":
			continue
		default:
			return err
		}
	}
	return Advise("the new account box keeps changing", "Try again later.")
}

// notCarried returns what changed in the old box since the blob last
// carried over.
func (e *Engine) notCarried() []Change {
	a := e.acct()
	to := e.Blob()
	if to == nil || a.BlobText == a.Rekey.Carried {
		return nil
	}
	from, err := proto.ParseBlob([]byte(a.Rekey.Carried))
	if err != nil {
		from = proto.NewBlob(to.Name, to.Invite)
	}
	return blobDiff(from, to)
}

// carryOver applies to the new box what changed in the old box since
// the blob last carried over.
func (e *Engine) carryOver(s *srv) error {
	a := e.acct()
	kc := a.Rekey
	if changes := e.notCarried(); len(changes) > 0 {
		if err := e.updateNewBox(s, changes); err != nil {
			return err
		}
	}
	kc.Carried = a.BlobText
	return e.Save()
}

// rekeyClose is step 4: the current blob with rev one more and moved
// goes to the old box with expect set to its head.
func (e *Engine) rekeyClose() error {
	a := e.acct()
	kc := a.Rekey
	if a.Stopped != "" {
		// The old box is gone or was created again: there is nothing to
		// close (runRekey has the user's answer by now).
		kc.Step = 5
		return e.Save()
	}
	s, err := e.rekeyConn()
	if err != nil {
		return err
	}
	ok := e.accountKeys()
	for {
		// Read the newer records: the own closing blob of an attempt
		// whose ok was lost, another device's, or changes to carry over.
		if err := e.syncBox(s, ""); err != nil {
			return err
		}
		if kc.Closed {
			kc.Step = 5
			return e.Save()
		}
		if kc.OtherKey || a.Stopped != "" {
			return e.Save()
		}
		if err := e.carryOver(s); err != nil {
			return err
		}
		if kc.Tries >= rekeyMaxTries {
			e.warnf("closing the old account box keeps failing (someone keeps writing to it); it is deleted without a closing blob, and devices that find it deleted stop using it")
			kc.Step = 5
			return e.Save()
		}
		cur := e.Blob()
		if cur == nil {
			return errNoBlob
		}
		nb, _ := nextBlob(cur, nil)
		nb.Moved = true
		rec, fits := sealPadded(ok, nb.Encode())
		if !fits || nb.Rev >= ijson.MaxInt {
			kc.Step = 5
			return e.Save()
		}
		kc.CloseRecs = append(kc.CloseRecs, rec)
		if err := e.Save(); err != nil {
			return err
		}
		expect := a.Cursor
		ctx, cancel := e.ctx()
		_, err := s.conn.Put(ctx, wire.PutReq{Box: ok.ID, Token: ok.Token, Expect: &expect, Record: rec})
		cancel()
		switch code := wire.Code(err); code {
		case "":
			if err != nil {
				e.dropConn(s)
				return err
			}
			kc.Closed = true
			kc.Step = 5
			return e.Save()
		case "conflict":
			kc.Tries++
		case "notfound":
			// The old box is gone: another device may have finished a
			// change of its own. runRekey asks the user.
			e.stopAccount("the account box no longer exists")
			return e.Save()
		case "invite", "limit":
			e.warnf("the old account box cannot be closed: %s; it is deleted without a closing blob, and devices that find it deleted stop using it", refused(code, "its invite code"))
			kc.Step = 5
			return e.Save()
		default:
			return err
		}
	}
}

// rekeyDelete is step 5: the old box is deleted; notfound means that it
// is gone already. Then the device uses the new box.
func (e *Engine) rekeyDelete() error {
	s, err := e.rekeyConn()
	if err != nil {
		return err
	}
	ok := e.accountKeys()
	ctx, cancel := e.ctx()
	err = s.conn.Del(ctx, wire.DelReq{Box: ok.ID, Token: ok.Token})
	cancel()
	switch wire.Code(err) {
	case "", "notfound":
		if wire.Code(err) == "" && err != nil {
			e.dropConn(s)
			return err
		}
	default:
		return err
	}
	return e.finishRekey(s)
}

// finishRekey switches the device to the new account box.
func (e *Engine) finishRekey(s *srv) error {
	a := e.acct()
	kc := a.Rekey
	oldID := e.accountKeys().ID
	if s != nil {
		delete(s.subscribed, oldID)
		delete(s.aside, oldID)
	}
	// the old box may have gone before step 4 could carry its changes over
	a.Pending = append(e.notCarried(), a.Pending...)
	if kc.Reason != RekeyMove {
		a.LeakAt = e.nowMS()
	}
	a.Master = kc.Master
	a.Gen = kc.NewGen
	a.Cursor = 0
	a.HighRev = 0
	a.LostMark = 0
	a.BlobText = kc.NewBlob
	a.PendingRec = nil
	a.PendingRecN = 0
	a.Stopped = ""
	a.LeakWarned = false
	a.Rekey = nil
	return e.Save()
}

// CancelKeyChange drops a change that has not closed the old box yet:
// the new box is deleted and the new secret forgotten. Once that is
// decided, no later sync goes on with the change, also if the deletion
// fails or its answer is lost: it is only tried again.
func (e *Engine) CancelKeyChange() error {
	a := e.acct()
	if a == nil || a.Rekey == nil {
		return errors.New("no master secret change is in progress")
	}
	if a.Rekey.Closed || a.Rekey.Step >= 5 {
		kc := a.Rekey
		_, err := e.rekeyConn()
		again := kc.Refused
		kc.Refused = errors.Is(err, errNewBoxRefused)
		switch {
		case err == nil:
			e.saveOrWarn()
			return errRekeyClosed
		case kc.Refused && !again:
			// the new box may be the only one left of the account
			e.saveOrWarn()
			return withAdvice(err, "It may only be in trouble, and the change is kept: run sync --retry later. If the server stays like this, run account change-key --cancel again: this device then forgets the new key, and the key you saved is the only way to the new box.")
		case !kc.Refused && !errors.Is(err, errNewBoxGone):
			e.saveOrWarn()
			return err
		}
		// nothing to go on to: account restore makes a box again, unless
		// the old one is still open
		closed := a.Rekey.Closed
		a.Rekey = nil
		if closed {
			e.stopAccount("the account box was closed (its master secret was changed), and the new one is gone")
		}
		return e.Save()
	}
	return e.abandonRekey()
}

var errRekeyClosed = Advise("the old account box is closed already", "The change can only be finished: run account change-key.")

// errCancelled tells that a change is dropped, with its new box still to
// be deleted.
func errCancelled(err error) error {
	return withAdvice(fmt.Errorf("deleting the new account box: %w", err),
		"The change is dropped and the account stays as it was. The next sync deletes the new box.")
}

// oldBoxOpen returns nil once the server has shown that the closing blob
// of step 4, whose answer may have been lost, is not stored. Until then
// the new box may be the only one left of the account.
func (e *Engine) oldBoxOpen() error {
	a := e.acct()
	kc := a.Rekey
	stopped := a.Stopped != ""
	kc.CancelAsk = true // if the server cannot be asked now, the next sync does it
	if err := e.Save(); err != nil {
		return err
	}
	s, err := e.accountConn()
	if err == nil && a.Rekey == kc && a.Stopped == "" {
		// accountConn may return a connection that has not read the box
		err = e.syncBox(s, "")
	}
	switch {
	case a.Rekey != kc || kc.Closed:
		return errRekeyClosed
	case kc.OtherKey:
		return nil // closed by another device
	case a.Stopped != "" && !stopped:
		// Gone or refused just now: the user must say what that means, and
		// may then drop the change all the same.
		kc.CancelAsk = false
		e.saveOrWarn()
		return ErrAskOtherKey
	case err != nil && a.Stopped == "":
		return withAdvice(fmt.Errorf("the change cannot be dropped before the server was asked whether the old account box is closed: %w", err),
			"The next sync asks it, and drops the change if the old box is still open.")
	}
	return nil
}

// abandonRekey deletes the new box, if it may exist, and forgets the
// new secret.
func (e *Engine) abandonRekey() error {
	a := e.acct()
	kc := a.Rekey
	if kc.FirstRec != nil {
		again := kc.Cancelled
		if len(kc.CloseRecs) > 0 && !kc.Cancelled && !kc.OtherKey {
			if err := e.oldBoxOpen(); err != nil {
				return err
			}
		}
		// Saved first: if the new box is deleted and this device does not
		// learn it, going on would delete the old box as well.
		kc.Cancelled = true
		if err := e.Save(); err != nil {
			return err
		}
		s, err := e.accountConn()
		if a.Rekey != kc || kc.Closed {
			// its closing blob got through after all, later than the change
			// was dropped, while the new box may still be there
			kc.Cancelled = false
			e.saveOrWarn()
			return errRekeyClosed
		}
		if err == nil {
			nk := e.newAccountKeys()
			ctx, cancel := e.ctx()
			err = s.conn.Del(ctx, wire.DelReq{Box: nk.ID, Token: nk.Token})
			cancel()
			switch {
			case wire.Code(err) == "notfound":
				err = nil
			case errors.Is(err, wire.ErrNotAccepted):
				// The first request named a box that does not exist: never
				// created, or deleted by an attempt whose answer was lost.
				// A server in trouble looks the same: one more try tells.
				e.dropConn(s)
				if again || kc.Step == 2 {
					err = nil
				}
			}
		}
		if err != nil {
			return errCancelled(err)
		}
	}
	a.Rekey = nil
	return e.Save()
}

// --- After a leak ---

// LeakChecklist lists what the user does after the master secret leaked
// (section "Changing the Master Secret"): replace or hide every direct
// chat, deleted ones included, and recreate every group. Chats added
// after the last change of the master secret are left out.
func (e *Engine) LeakChecklist() []string {
	b := e.Blob()
	if b == nil {
		return nil
	}
	since := e.acct().LeakAt
	repl := replacedSet(b)
	index := map[string]int{}
	for _, ci := range e.ChatList() {
		index[ci.Key] = ci.Index
	}
	var lines []string
	for _, en := range b.Entries() {
		if since != 0 && en.Created > since {
			continue
		}
		key := ChatKey(en.Secret)
		if why := e.st.Damaged[key]; why != "" {
			lines = append(lines, fmt.Sprintf("chat %s: its file chats/%s.json could not be read (%s); repair it or restore it from a backup, then run this again", Quoted(en.Title), key, why))
			continue
		}
		cs := e.st.Chats[key]
		n := index[key]
		switch en.Kind {
		case proto.EntryDirect:
			r := fcrypto.Replaces(en.Secret)
			if en.Left || repl[string(r[:])] {
				continue
			}
			line := fmt.Sprintf("direct chat %d %s: replace it (contact replace %d) or hide it (hide %d)", n, Quoted(en.Title), n, n)
			if cs != nil && cs.Deleted != "" {
				line = fmt.Sprintf("direct chat %d %s (deleted): hide it (hide %d), or replace it (contact replace %d)", n, Quoted(en.Title), n, n)
			}
			lines = append(lines, line)
		case proto.EntryGroup:
			if en.Left || cs != nil && cs.Deleted != "" || e.ContinuedBy(key) != "" {
				continue
			}
			lines = append(lines, fmt.Sprintf("group %d %s: recreate it (group recreate %d)", n, Quoted(e.Title(key)), n))
		}
	}
	return lines
}
