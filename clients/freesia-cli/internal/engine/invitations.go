package engine

import (
	"bytes"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

// This file handles invitations to groups (section "Invitations") and
// recreates groups (section "Recreating a Group"): a new group continues
// an old one without some members, or after its secret leaked, and the
// invitation is forwarded to members who are not contacts of its
// creator.

// InviteToGroup writes an invite message for a group to a direct chat.
func (e *Engine) InviteToGroup(group, contact string) error {
	g := e.entry(group)
	if g == nil || g.Kind != proto.EntryGroup {
		return errNotGroup
	}
	if cs := e.st.Chats[group]; cs != nil && cs.Deleted != "" {
		return errors.New("the group was deleted on the server: nobody can join it any more")
	}
	if err := e.writable(contact); err != nil {
		return err
	}
	c := e.entry(contact)
	if c.Kind != proto.EntryDirect {
		return errors.New("invitations go to direct chats")
	}
	// a replaced chat is no longer a contact: its key may have leaked
	// (section "Replacing a Direct Chat")
	if r := fcrypto.Replaces(c.Secret); replacedSet(e.Blob())[string(r[:])] {
		return Advise("this chat was replaced", "Invite through the chat that replaced it.")
	}
	inv := &proto.InviteMsg{Secret: g.Secret, Server: g.Server, Title: e.GroupView(group).Name}
	msg := proto.InviteJSON(randomID(), e.nowMS(), c.Me, inv)
	id := e.newID()
	if err := e.queueMessageAs(id, contact, msg, proto.TypeInvite, PurposeMsg); err != nil {
		return err
	}
	return e.sentOrQueued(id, e.Sync())
}

// Invitation is a group invitation received in a direct chat.
type Invitation struct {
	ID       string // short id of the group
	From     string // the contact who sent it
	Chat     string
	Seq      uint64 // of the invite message in the direct chat
	Title    string
	Server   string
	Secret   []byte
	Replaces []byte
	Exclude  [][]byte
	Status   string // "new", "member", "left"
}

// Invitations lists the invitations received in direct chats that are
// not hidden, except those the user declined.
func (e *Engine) Invitations() []Invitation {
	b := e.Blob()
	if b == nil {
		return nil
	}
	declined := map[string]bool{}
	for _, d := range e.acct().Declined {
		declined[d] = true
	}
	var out []Invitation
	for _, en := range b.Entries() {
		if en.Kind != proto.EntryDirect || en.Left {
			continue
		}
		key := ChatKey(en.Secret)
		msgs, _ := e.directView(key)
		for _, m := range msgs {
			if m.Own || m.Msg.Type != proto.TypeInvite || m.Msg.Invite == nil || declined[declineID(key, m.Seq)] {
				continue
			}
			// written by a third participant, who knows the chat's key: not
			// the contact's invitation (read shows it with its warning)
			if m.WarnCode == WarnThirdParticipant {
				continue
			}
			inv := *m.Msg.Invite
			gk := ChatKey(inv.Secret)
			if bytes.Equal(inv.Replaces, boxID(inv.Secret)) {
				inv.Replaces, inv.Exclude = nil, nil // a group does not continue itself
			}
			st := "new"
			if cur := b.Find(inv.Secret); cur != nil {
				if cur.Usable && !proto.SameServer(cur.Server, inv.Server) {
					continue // names another server than the group the user knows
				}
				st = "member"
				if cur.Left {
					st = "left"
				}
			}
			out = append(out, Invitation{ID: gk[:8], From: en.Title, Chat: key, Seq: m.Seq, Title: inv.Title,
				Server: inv.Server, Secret: inv.Secret, Replaces: inv.Replaces, Exclude: inv.Exclude, Status: st})
		}
	}
	return out
}

// boxID returns the identifier of the messages box of a chat.
func boxID(secret []byte) []byte {
	id := fcrypto.BoxKeys(secret).ID
	return id[:]
}

// declineID names an invitation in Account.Declined.
func declineID(chat string, seq uint64) string { return chat + ":" + strconv.FormatUint(seq, 10) }

// DeclineInvitation declines every listed invitation to the group with
// an id (or the start of the group's id) that the user has not joined,
// from whichever contact it came, as the PWA's declineInvitation does
// for a group's entry. Declining is kept on this device only and tells
// nobody: the invitations are no longer listed and cannot be accepted. A
// new invitation to the same group is listed again. It returns the
// number of invitations declined and the group's title.
func (e *Engine) DeclineInvitation(id string) (int, string, error) {
	var found []Invitation
	member := false
	for _, inv := range e.invitationsWith(id) {
		if inv.Status == "member" {
			member = true
			continue
		}
		found = append(found, inv)
	}
	groups := map[string]bool{}
	for _, inv := range found {
		groups[ChatKey(inv.Secret)] = true
	}
	if len(groups) > 1 {
		return 0, "", Advise(fmt.Sprintf("%q starts the ids of %d groups", id, len(groups)), "Give more of the id (see group invitations).")
	}
	if len(found) == 0 {
		if member {
			return 0, "", Advise("you are a member of this group", "group leave GROUP leaves it.")
		}
		return 0, "", fmt.Errorf("no invitation %q (see group invitations)", id)
	}
	a := e.acct()
	for _, inv := range found {
		a.Declined = addUnique(a.Declined, declineID(inv.Chat, inv.Seq))
	}
	return len(found), found[len(found)-1].Title, e.Save()
}

// AcceptInvitation joins the group of an invitation; from, unless it is
// "", names the contact whose invitation is meant.
func (e *Engine) AcceptInvitation(id, from string) (string, error) {
	seen, _ := e.findInvitation(id, from)
	if err := e.Sync(); err != nil {
		return "", err
	}
	found, err := e.findInvitation(id, from)
	if err != nil {
		return "", err
	}
	if seen != nil && !seen.same(found) {
		// the user means the one they saw; this one may close a group of theirs
		return "", Advise("another invitation to this group, with different terms, arrived just now", "See group invitations, then accept the group again.")
	}
	a := e.acct()
	if found.Replaces != nil { // saved together with the entry
		a.Continues = append(a.Continues, &Continuation{New: ChatKey(found.Secret), Old: ijson.B64(found.Replaces), Title: found.Title})
	}
	key, err := e.joinGroup(found.Secret, found.Server, found.Title)
	if err != nil {
		if found.Replaces != nil && len(a.Pending) == 0 { // else the entry is still to come
			a.Continues = slices.DeleteFunc(a.Continues, func(c *Continuation) bool { return c.New == ChatKey(found.Secret) })
		}
		return "", err
	}
	e.continueGroups() // what the last round of the sync left
	return key, e.Save()
}

// same reports whether two invitations ask for the same: to join the same
// group at the same server, in place of the same group.
func (i *Invitation) same(o *Invitation) bool {
	return bytes.Equal(i.Secret, o.Secret) && proto.SameServer(i.Server, o.Server) && bytes.Equal(i.Replaces, o.Replaces)
}

// continueGroups closes each group that a group of the blob continues, and
// invites the members of one this device recreated (section "Recreating a
// Group"). It reports whether it did something.
func (e *Engine) continueGroups() bool {
	a := e.acct()
	if len(a.Continues) == 0 || e.Blob() == nil {
		return false
	}
	progress := false
	var keep []*Continuation
	for _, c := range a.Continues {
		ne := e.entry(c.New)
		if ne == nil || ne.Left {
			// waits for the entry, unless nothing would add it any more
			if e.createOf(c.New) != nil || len(a.Pending) > 0 {
				keep = append(keep, c)
			}
			continue
		}
		if e.st.Damaged[c.Old] != "" {
			// the old group is closed once its file is repaired: until
			// then nothing can be written to it either (State.Damaged);
			// waiting is no progress, or every sync would go round again
			later := *c
			if len(c.Invite) > 0 {
				if c.Mine {
					e.recreated[c.New] = e.inviteAll(c, ne)
				}
				later.Invite = nil // invited once
				progress = true
			}
			keep = append(keep, &later)
			continue
		}
		progress = true
		// only a group: the sender of an invitation names the chat, and a
		// closed one is read only
		if cs := e.st.Chats[c.Old]; cs != nil && c.Old != c.New && e.isGroup(c.Old) && (c.Mine || cs.Closed == "") {
			cs.Closed = "continued by the group " + Quoted(c.Title)
			if c.Mine {
				cs.Closed += " (recreated by you)"
			}
			e.st.MarkChat(c.Old)
			if !c.Mine {
				e.warnf("your group %s is %s and is read only on this device now", Quoted(e.Title(c.Old)), cs.Closed)
			}
		}
		if c.Mine {
			e.recreated[c.New] = e.inviteAll(c, ne)
		}
	}
	a.Continues = keep
	if progress {
		e.saveOrWarn()
	}
	return progress
}

// inviteAll queues the invitations to a group this device recreated.
func (e *Engine) inviteAll(c *Continuation, ne *proto.ChatEntry) *RecreateResult {
	res := &RecreateResult{Group: c.New}
	old, err := ijson.DecodeB64(c.Old, 32)
	if err != nil {
		return res
	}
	inv := &proto.InviteMsg{Secret: ne.Secret, Server: ne.Server, Title: e.GroupView(c.New).Name, Replaces: old, Exclude: c.Exclude}
	for _, k := range c.Invite {
		if err := e.writable(k); err != nil {
			res.Skipped = append(res.Skipped, Quoted(e.chatTitle(k))+": "+err.Error())
			continue
		}
		ce := e.entry(k)
		if ce.Kind != proto.EntryDirect {
			continue
		}
		id := e.newID()
		if err := e.queueMessageAs(id, k, proto.InviteJSON(randomID(), e.nowMS(), ce.Me, inv), proto.TypeInvite, PurposeMsg); err != nil {
			res.Skipped = append(res.Skipped, Quoted(e.chatTitle(k))+": "+err.Error())
			continue
		}
		res.Invited = append(res.Invited, Invited{Title: e.chatTitle(k), id: id})
	}
	return res
}

// ContinuedBy tells by which group a group is continued (section
// "Recreating a Group"), or "". Such a group is read only: it may have
// been made anew without someone who still reads it. An earlier version
// could mark a direct chat too.
func (e *Engine) ContinuedBy(key string) string {
	if cs := e.st.Chats[key]; cs != nil && e.isGroup(key) {
		return cs.Closed
	}
	return ""
}

// Invited is a contact an invitation was written to.
type Invited struct {
	Title   string
	Waiting bool   // not sent yet: it waits for the next sync
	id      uint64 // of the queued record
}

// settle tells, after a sync, what became of the invitations of list:
// those sent or waiting, and the others with the reason.
func (e *Engine) settle(list []Invited) (sent []Invited, failed []string) {
	for _, i := range list {
		if why, ok := e.lost[i.id]; ok {
			failed = append(failed, Quoted(i.Title)+": "+why)
			continue
		}
		i.Waiting = e.stillQueued(i.id)
		sent = append(sent, i)
	}
	return sent, failed
}

// RecreateResult tells what RecreateGroup did.
type RecreateResult struct {
	Group   string // key of the new group
	Invited []Invited
	Skipped []string // remaining members not invited, and why
}

// resolveMember finds a member of a group by the start of its id (as
// printed by group members, at least 4 characters), its name, or the
// title of a contact bound to it.
func (e *Engine) resolveMember(v *GroupView, ref string) (string, error) {
	titles := e.contactTitles()
	var found []string
	for _, f := range v.Order {
		m := v.Members[f]
		match := len(ref) >= 4 && strings.HasPrefix(f, ref) || m.HasHello && isNamed(m.Name, ref)
		for _, k := range m.Bound {
			if isNamed(titles[k], ref) {
				match = true
			}
		}
		if match {
			found = append(found, f)
		}
	}
	switch len(found) {
	case 0:
		return "", fmt.Errorf("no member %s in this group (see group members)", Quoted(ref))
	case 1:
		return found[0], nil
	}
	return "", Advise(Quoted(ref)+" names several members", "Use the id printed by group members.")
}

// memberLabel names a member the way the user knows it.
func (e *Engine) memberLabel(v *GroupView, f string) string {
	m := v.Members[f]
	if m == nil {
		return "unknown member [id " + f[:8] + "]"
	}
	if m.Own {
		return "you [id " + f[:8] + "]"
	}
	name := "unknown member"
	if m.HasHello {
		name = Quoted(m.Name)
	}
	titles := e.contactTitles()
	var ts []string
	for _, k := range m.Bound {
		if titles[k] != "" {
			ts = append(ts, ShowName(titles[k]))
		}
	}
	if len(ts) > 0 {
		name += " (your contact " + strings.Join(ts, ", ") + ")"
	}
	return name + " [id " + f[:8] + "]"
}

// RecreateGroup creates a group that continues the group old without
// the excluded members (refs as resolveMember takes them), and invites
// every remaining member who is a contact through their direct chat,
// with replaces and exclude set. With into, that group of the user
// continues old instead of a new one: for a creation that did not
// finish at once. The new secret is never written to the old group.
func (e *Engine) RecreateGroup(old string, exclude []string, title, into string) (*RecreateResult, error) {
	en := e.entry(old)
	if en == nil || en.Kind != proto.EntryGroup {
		return nil, errNotGroup
	}
	if en.Left {
		return nil, errors.New("you left this group")
	}
	if err := checkOptionalText(title); err != nil {
		return nil, err
	}
	if err := e.Sync(); err != nil {
		return nil, err
	}
	v := e.GroupView(old)
	if !v.IsMember(en.Me) {
		return nil, Advise("you are not a member of this group yet (your hello is not stored)", "Run sync.")
	}
	excluded := map[string]bool{}
	var froms [][]byte
	for _, ref := range exclude {
		f, err := e.resolveMember(v, ref)
		if err != nil {
			return nil, err
		}
		if v.Members[f].Own {
			return nil, errors.New("you cannot exclude yourself")
		}
		if !excluded[f] {
			excluded[f] = true
			froms = append(froms, v.Members[f].From)
		}
	}
	// Contacts bound to an excluded member are not invited.
	banned := map[string]bool{}
	for f := range excluded {
		for _, c := range v.Members[f].Bound {
			banned[c] = true
		}
	}
	res := &RecreateResult{}
	var targets []string
	seen := map[string]bool{}
	for _, f := range v.Order {
		m := v.Members[f]
		if !m.IsMember || m.Own || excluded[f] {
			continue
		}
		if m.Contested || len(m.Bound) == 0 {
			res.Skipped = append(res.Skipped, e.memberLabel(v, f)+": not your contact (gets the invitation forwarded by a member who is)")
			continue
		}
		for _, c := range m.Bound {
			if !banned[c] && !seen[c] {
				seen[c] = true
				targets = append(targets, c)
			}
		}
	}
	cont := &Continuation{Old: old, Mine: true, Exclude: froms, Invite: targets}
	if into != "" {
		ne := e.entry(into)
		if ne == nil || ne.Kind != proto.EntryGroup || into == old {
			return nil, errors.New("--into must name another group of yours")
		}
		cont.New, cont.Title = into, e.GroupView(into).Name
		e.acct().Continues = append(slices.DeleteFunc(e.acct().Continues, func(c *Continuation) bool { return c.New == into }), cont)
	} else {
		if title == "" {
			// another client may have allowed a longer title
			title = proto.CutTitle(v.Name, maxGroupTitle)
		}
		cont.Title = title
		if ng, err := e.createGroup(title, cont); err != nil {
			if ng != "" {
				return nil, withAdvice(err, fmt.Sprintf("It continues on the next sync, which then closes the old group and sends the invitations; cancel %s drops it.", ng[:6]))
			}
			return nil, err
		}
	}
	e.continueGroups()
	if done := e.recreated[cont.New]; done != nil {
		res.Group, res.Invited = cont.New, done.Invited
		res.Skipped = append(res.Skipped, done.Skipped...)
	}
	// The group exists: a sync that fails leaves invitations waiting.
	if err := e.Sync(); err != nil {
		e.warnErr(err)
	}
	var failed []string
	res.Invited, failed = e.settle(res.Invited)
	res.Skipped = append(res.Skipped, failed...)
	return res, nil
}

func checkOptionalText(t string) error {
	if t == "" {
		return nil
	}
	return checkText(t)
}

// findInvitation returns the invitation with an id (or the start of the
// group's id), the last one if several contacts sent it; with from, a chat
// as Resolve takes it, the last one of that contact. Whoever knows a
// group's key can send an invitation that names another server, and a group
// joined there can never be joined at the right one; or one that names
// another group of the user to continue, which accepting it closes. Without
// from, the invitations must agree on both.
func (e *Engine) findInvitation(id, from string) (*Invitation, error) {
	chat := ""
	if from != "" {
		var err error
		if chat, err = e.Resolve(from); err != nil {
			return nil, err
		}
	}
	var found *Invitation
	var servers, terms bool // what they differ in
	var which []string
	for _, inv := range e.invitationsWith(id) {
		if chat != "" && inv.Chat != chat {
			continue
		}
		if found != nil && !inv.same(found) {
			if bytes.Equal(inv.Replaces, found.Replaces) {
				servers = true
			} else {
				terms = true
			}
		}
		found = &inv
		what := fmt.Sprintf("%s from %s at %s", Quoted(inv.Title), Quoted(inv.From), inv.Server)
		if old, belongs, _ := e.InvitationContext(&inv); belongs {
			what += ", which closes your group " + Quoted(old)
		}
		which = addUnique(which, what)
	}
	if found == nil {
		return nil, fmt.Errorf("no invitation %q (see group invitations)", id)
	}
	if terms && chat == "" {
		return nil, Advise(fmt.Sprintf("the invitations %q differ: %s", id, strings.Join(which, "; ")),
			"See group invitations, then name the contact whose invitation is right: group accept ID --from CONTACT.")
	}
	if servers && chat == "" {
		return nil, Advise(fmt.Sprintf("the invitations %q differ: %s", id, strings.Join(which, "; ")),
			"Only one of these servers has the group. Ask the members which one, then name the contact whose invitation is right: group accept ID --from CONTACT.")
	}
	return found, nil
}

// invitationsWith lists the invitations with an id, or the start of a
// group's id.
func (e *Engine) invitationsWith(id string) []Invitation {
	var out []Invitation
	for _, inv := range e.Invitations() {
		if inv.ID == id || len(id) >= 4 && strings.HasPrefix(ChatKey(inv.Secret), id) {
			out = append(out, inv)
		}
	}
	return out
}

// InvitationContext describes what an invitation that continues a group
// refers to: the old group's title, whether the user belongs to it, and
// the excluded members under the names the user knows them by.
func (e *Engine) InvitationContext(inv *Invitation) (oldTitle string, belongs bool, excluded []string) {
	if inv.Replaces == nil {
		return "", false, nil
	}
	old := ijson.B64(inv.Replaces)
	if e.st.Chats[old] == nil || e.entry(old) == nil {
		for _, x := range inv.Exclude {
			excluded = append(excluded, "unknown member [id "+ijson.B64(x)[:8]+"]")
		}
		return "", false, excluded
	}
	v := e.GroupView(old)
	for _, x := range inv.Exclude {
		excluded = append(excluded, e.memberLabel(v, ijson.B64(x)))
	}
	return v.Name, true, excluded
}

// ForwardTargets lists the contacts to whom the user may forward an
// invitation that continues a group: contacts who are confirmed members
// of the old group, except those whose valid tags appeared on messages
// of an excluded sender and those who joined the new group already.
func (e *Engine) ForwardTargets(id string) (*Invitation, []Contact, error) {
	inv, err := e.findInvitation(id, "")
	for _, i := range e.invitationsWith(id) {
		// the one accepted, whatever others say about the group since
		if i.Replaces != nil && i.Status == "member" && e.ContinuedBy(ijson.B64(i.Replaces)) != "" {
			inv, err = &i, nil
		}
	}
	if err != nil {
		return nil, nil, err
	}
	if inv.Replaces == nil {
		return inv, nil, Advise("this invitation does not continue a group", "Invite contacts with group invite.")
	}
	old := ijson.B64(inv.Replaces)
	if e.st.Chats[old] == nil || e.entry(old) == nil {
		return inv, nil, errors.New("you do not belong to the group this invitation continues")
	}
	nk := ChatKey(inv.Secret)
	if ne := e.entry(nk); ne == nil || ne.Left {
		return inv, nil, errors.New("join the new group first (group accept)")
	}
	vOld, vNew := e.GroupView(old), e.GroupView(nk)
	bad := map[string]bool{}
	for _, x := range inv.Exclude {
		for c := range vOld.TaggedBy[ijson.B64(x)] {
			bad[c] = true
		}
	}
	var out []Contact
	for _, c := range e.contacts() {
		if !vOld.Confirmed[c.Key] || bad[c.Key] || vNew.Confirmed[c.Key] || c.Key == inv.Chat {
			continue
		}
		if e.writable(c.Key) != nil {
			continue
		}
		out = append(out, c)
	}
	return inv, out, nil
}

// ForwardInvitation writes an invitation that continues a group,
// unchanged, to the contacts ForwardTargets offers, or to those of them
// that to names (chat refs). It returns those it was sent to or waits
// for, and an error that names the others.
func (e *Engine) ForwardInvitation(id string, to []string) ([]Invited, error) {
	if err := e.Sync(); err != nil {
		return nil, err
	}
	inv, targets, err := e.ForwardTargets(id)
	if err != nil {
		return nil, err
	}
	if len(to) > 0 {
		var pick []Contact
		for _, ref := range to {
			key, err := e.Resolve(ref)
			if err != nil {
				return nil, err
			}
			found := false
			for _, c := range targets {
				if c.Key == key {
					pick = append(pick, c)
					found = true
				}
			}
			if !found {
				return nil, fmt.Errorf("%s is not among the contacts this invitation may be forwarded to", ref)
			}
		}
		targets = pick
	}
	if len(targets) == 0 {
		return nil, errors.New("there is nobody to forward this invitation to")
	}
	msg := &proto.InviteMsg{Secret: inv.Secret, Server: inv.Server, Title: inv.Title, Replaces: inv.Replaces, Exclude: inv.Exclude}
	var sent []Invited
	for _, c := range targets {
		ce := e.entry(c.Key)
		id := e.newID()
		if err := e.queueMessageAs(id, c.Key, proto.InviteJSON(randomID(), e.nowMS(), ce.Me, msg), proto.TypeInvite, PurposeMsg); err != nil {
			return nil, err
		}
		sent = append(sent, Invited{Title: c.Title, id: id})
	}
	if err := e.Sync(); err != nil {
		e.warnErr(err)
	}
	sent, failed := e.settle(sent)
	if len(failed) > 0 {
		return sent, errors.New("not sent to " + strings.Join(failed, "; "))
	}
	return sent, nil
}
