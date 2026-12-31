package engine

import (
	"bytes"
	"errors"
	"slices"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

// This file is the other devices' side of a change of the master secret
// (section "Changing the Master Secret"): a device that stopped using
// the account box signs in to the account that continues it, and keeps
// what it could not store as an offer the user may carry over.

// continues reports whether a blob continues another one: it holds an
// entry with the secret and me of an entry of the other. any is false
// when the old blob has no usable entry to compare.
func continues(old, nb *proto.Blob) (cont, any bool) {
	for _, en := range old.Entries() {
		any = true
		if cur := nb.Find(en.Secret); cur != nil && cur.Usable && bytes.Equal(cur.Me, en.Me) {
			return true, true
		}
	}
	return false, any
}

// signInAgain signs a device that stopped using its account in to the
// account the user names: the account that continues the old one, after
// a change of the master secret on another device. The history stays;
// the blob changes this device kept and the entries the new blob lacks
// are offered to the user (Offer).
func (e *Engine) signInAgain(k *proto.Key) error {
	old := e.acct()
	if old.Stopped == "" {
		return errors.New("this home already holds an account")
	}
	if kc := old.Rekey; kc != nil && !kc.OtherKey && !kc.Cancelled {
		return errors.New("this device has an unfinished master secret change: finish it (account change-key) or drop it (account change-key --cancel) first")
	}
	if bytes.Equal(k.Secret, old.Master) {
		return errors.New("this is the key of the account box this device stopped using")
	}
	oldBlob := e.Blob()
	na := &Account{Master: k.Secret, Server: k.Server, NextID: old.NextID, Accepted: old.Accepted,
		Creates: old.Creates, Uploads: old.Uploads, Outbox: old.Outbox, Declined: old.Declined}
	e.st.Account = na
	fail := func(err error) error {
		e.st.Account = old
		return err
	}
	s, err := e.conn(na.Server)
	if err == nil && !s.subscribed[e.accountKeys().ID] {
		err = e.syncBox(s, "")
	}
	if err != nil {
		return fail(err)
	}
	nb := e.Blob()
	if na.Stopped != "" {
		return fail(errors.New("this account box cannot be used: " + na.Stopped))
	}
	if nb == nil {
		return fail(errors.New("the account box of this key holds no blob"))
	}
	cont := false
	if oldBlob != nil {
		var any bool
		cont, any = continues(oldBlob, nb)
		if any && !cont {
			return fail(Advise("this key opens an account that continues none of the chats of this home", "It may be another person's account: sign in to it with a new --home."))
		}
	}
	if cont {
		of := &Offer{Changes: old.Pending}
		seen := map[string]bool{}
		if was := old.Offer; was != nil { // not answered before the key changed again
			of.Changes = append(slices.Clone(was.Changes), old.Pending...)
			for _, t := range was.Entries {
				en, err := proto.ParseEntry([]byte(t))
				if err == nil && en.Secret != nil && (seen[string(en.Secret)] || nb.Find(en.Secret) != nil) {
					continue
				}
				if err == nil && en.Secret != nil {
					seen[string(en.Secret)] = true
				}
				of.Entries = append(of.Entries, t)
			}
		}
		for _, en := range oldBlob.Chats {
			if en.Secret == nil || seen[string(en.Secret)] {
				continue
			}
			seen[string(en.Secret)] = true
			if nb.Find(en.Secret) == nil {
				of.Entries = append(of.Entries, en.Value().String())
			}
		}
		if len(of.Changes)+len(of.Entries) > 0 {
			na.Offer = of
		}
	}
	if na.Offer == nil {
		e.dropOrphanCreates()
	}
	// Chats the new blob does not list are not followed.
	for key, cs := range e.st.Chats {
		if cs.Following && nb.Find(cs.Secret) == nil {
			cs.Following = false
			e.st.MarkChat(key)
		}
	}
	if err := e.Save(); err != nil {
		return err
	}
	if err := e.Sync(); err != nil {
		return err
	}
	if na.Offer != nil {
		e.warnf("this device kept changes, or chats, that the account's blob lacks; see them with account carry-over and add them with account carry-over --yes (or drop them with --discard)")
	}
	return nil
}

// dropOrphanCreates forgets chat creations whose entry change was not
// carried over to the account.
func (e *Engine) dropOrphanCreates() {
	b := e.Blob()
	var keep []*Create
	for _, c := range e.acct().Creates {
		if c.EntryDone && (b == nil || b.Find(c.Secret) == nil) {
			e.warnf("the chat %s created on this device was not added to the account", Quoted(c.Title))
			continue
		}
		keep = append(keep, c)
	}
	e.acct().Creates = keep
}

// OfferLines describes the offer for the user, or returns nil.
func (e *Engine) OfferLines() []string {
	of := e.acct().Offer
	if of == nil {
		return nil
	}
	var lines []string
	titles := map[string]string{}
	if b := e.Blob(); b != nil {
		for _, en := range b.Entries() {
			titles[string(en.Secret)] = en.Title
		}
	}
	describe := func(text string) string {
		en, err := proto.ParseEntry([]byte(text))
		if err != nil || !en.Usable {
			return "an entry this client cannot use (kept as it is)"
		}
		titles[string(en.Secret)] = en.Title
		kind := "the direct chat"
		if en.Kind == proto.EntryGroup {
			kind = "the group"
		}
		s := kind + " " + Quoted(en.Title)
		if en.Left {
			s += " (marked left)"
		}
		return s
	}
	for _, t := range of.Entries {
		lines = append(lines, "add "+describe(t)+", which the new blob lacks")
	}
	for _, c := range of.Changes {
		switch c.Op {
		case OpName:
			lines = append(lines, "change your name to "+Quoted(c.Text))
		case OpInvite:
			lines = append(lines, "set the invite code to "+Quoted(c.Text))
		case OpAdd, OpReadd, OpEntry, OpRaw:
			lines = append(lines, "add "+describe(c.Text))
		case OpSet:
			t := titles[string(c.Secret)]
			if t == "" {
				t = "a chat"
			}
			if c.Left != nil {
				if *c.Left {
					lines = append(lines, "mark "+Quoted(t)+" left or hidden")
				} else {
					lines = append(lines, "show "+Quoted(t)+" again (not left)")
				}
			}
			if c.Via != "" {
				lines = append(lines, "record that the key of "+Quoted(t)+" was given as "+c.Via)
			}
			if c.Title != "" {
				lines = append(lines, "rename "+Quoted(t)+" to "+Quoted(c.Title))
			}
		}
	}
	return lines
}

// AcceptOffer adds the offer to the blob of the account.
func (e *Engine) AcceptOffer() error {
	a := e.acct()
	of := a.Offer
	if of == nil {
		return errors.New("there is nothing to carry over")
	}
	var changes []Change
	for _, t := range of.Entries {
		changes = append(changes, Change{Op: OpReadd, Text: t})
	}
	// Behind the changes of a blob whose answer was lost: they leave the
	// list as its first ones once that blob is seen. Before the newer ones.
	at := 0
	if a.PendingRec != nil {
		at = min(a.PendingRecN, len(a.Pending))
	}
	a.Pending = slices.Insert(a.Pending, at, append(changes, of.Changes...)...)
	a.Offer = nil
	if err := e.Save(); err != nil {
		return err
	}
	return e.Sync()
}

// DiscardOffer drops the offer.
func (e *Engine) DiscardOffer() error {
	a := e.acct()
	if a.Offer == nil {
		return errors.New("there is nothing to carry over")
	}
	a.Offer = nil
	e.dropOrphanCreates()
	return e.Save()
}
