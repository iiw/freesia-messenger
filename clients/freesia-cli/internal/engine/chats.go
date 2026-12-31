package engine

import (
	"bytes"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// ChatInfo describes a chat for listing.
type ChatInfo struct {
	Index    int
	Key      string
	Short    string
	Title    string
	Kind     string
	Via      string
	Left     bool
	Deleted  string
	Closed   string
	Creating bool
	Unread   int
	Replaced bool
	Held     string // a creation the server refused: HeldQuota or HeldInvite
	Archive  int    // the imported history attached as an archive; 0 if none
	Archived int    // a deleted chat: the imported history keeping it, -1 if nothing was kept, 0 not yet
}

// ChatList lists the chats of the blob in its order, then chats still
// being created.
func (e *Engine) ChatList() []ChatInfo {
	var out []ChatInfo
	b := e.Blob()
	if b != nil {
		repl := replacedSet(b)
		for _, en := range b.Entries() {
			if en.Kind != proto.EntryDirect && en.Kind != proto.EntryGroup {
				continue
			}
			key := ChatKey(en.Secret)
			if e.st.Damaged[key] != "" {
				continue // left out: see State.Damaged
			}
			r := fcrypto.Replaces(en.Secret)
			ci := ChatInfo{Key: key, Short: key[:6], Title: en.Title, Kind: en.Kind, Via: en.Via, Left: en.Left,
				Replaced: en.Kind == proto.EntryDirect && repl[string(r[:])]}
			if en.Kind == proto.EntryDirect && en.Via != proto.ViaScan {
				ci.Via = proto.ViaText // an unknown via is shown as text
			}
			if cs := e.st.Chats[key]; cs != nil {
				ci.Deleted = cs.Deleted
				ci.Closed = e.ContinuedBy(key)
				ci.Unread = e.unread(key)
				ci.Archive = cs.Archive
				ci.Archived = cs.Archived
				if en.Kind == proto.EntryGroup {
					ci.Title = e.GroupView(key).Name
				}
			}
			out = append(out, ci)
		}
	}
	for _, c := range e.acct().Creates {
		if b != nil && b.Find(c.Secret) != nil {
			continue
		}
		key := ChatKey(c.Secret)
		if e.st.Damaged[key] != "" {
			continue
		}
		ci := ChatInfo{Key: key, Short: key[:6], Title: c.Title, Kind: c.Kind, Via: c.Via, Creating: true}
		for _, it := range e.acct().Outbox {
			if it.CreateID == c.ID && it.Held != "" {
				ci.Held = it.Held
			}
		}
		out = append(out, ci)
	}
	for i := range out {
		out[i].Index = i + 1
	}
	return out
}

// Resolve finds a chat by its index in the list, a prefix of its id or
// its exact title. Others choose titles, every member that of a group, so a
// title never wins over an id: a word that means two chats is refused.
func (e *Engine) Resolve(arg string) (string, error) {
	list := e.ChatList()
	if n, err := strconv.Atoi(arg); err == nil && n >= 1 && n <= len(list) {
		return list[n-1].Key, nil
	}
	var found []string
	byID := false
	for _, c := range list {
		id := len(arg) >= 3 && strings.HasPrefix(c.Key, arg)
		if id || isNamed(c.Title, arg) {
			found = append(found, c.Key)
			byID = byID || id
		}
	}
	switch len(found) {
	case 0:
		return "", fmt.Errorf("no chat %s (see the chats command)", Quoted(arg))
	case 1:
		return found[0], nil
	}
	advice := "Use the number or id from the chats command."
	if byID {
		advice = "Use the number from the chats command."
	}
	return "", Advise(Quoted(arg)+" names several chats", advice)
}

// isNamed reports whether arg is a name or a title, as it is or as lists
// show it, with a space for a line break or a tab.
func isNamed(name, arg string) bool {
	return name == arg || strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ", "\t", " ").Replace(name) == arg
}

// KnownID reports whether arg is the id of a chat or an invitation in
// this home, or at least its first 4 characters.
func (e *Engine) KnownID(arg string) bool {
	if len(arg) < 4 {
		return false
	}
	for key := range e.st.Chats {
		if strings.HasPrefix(key, arg) {
			return true
		}
	}
	return e.acct() != nil && len(e.invitationsWith(arg)) > 0
}

// errNotGroup is returned when a command for groups names a direct chat.
var errNotGroup = errors.New("not a group")

// Title returns the title of a chat.
func (e *Engine) Title(key string) string {
	if e.isGroup(key) {
		return e.GroupView(key).Name
	}
	return e.chatTitle(key)
}

// Chat returns the local state of a chat, or nil.
func (e *Engine) Chat(key string) *ChatState { return e.st.Chats[key] }

// Entry returns the blob entry of a chat, or nil.
func (e *Engine) Entry(key string) *proto.ChatEntry { return e.entry(key) }

// --- Messages ---

// Messages returns the messages of a chat as the user sees them, and
// warnings about the chat.
func (e *Engine) Messages(key string) ([]*ViewMsg, []string) {
	if e.isGroup(key) {
		v := e.GroupView(key)
		return v.Messages, v.Warnings
	}
	return e.directView(key)
}

func (e *Engine) directView(key string) ([]*ViewMsg, []string) {
	cs := e.st.Chats[key]
	if cs == nil {
		return nil, nil
	}
	me := e.myMe(key)
	myName := ""
	if b := e.Blob(); b != nil {
		myName = b.Name
	}
	seen := map[string]bool{}
	names := map[string]string{}
	var others []string
	var msgs []*ViewMsg
	origs := newOriginals()
	for _, r := range bySeq(cs.Records) {
		m, err := proto.ParseMessage([]byte(r.Text))
		if err != nil || seen[string(m.ID)] {
			continue
		}
		seen[string(m.ID)] = true
		f := ijson.B64(m.From)
		own := me != nil && bytes.Equal(m.From, me)
		if !own && !slices.Contains(others, f) {
			others = append(others, f)
		}
		vm := &ViewMsg{Seq: r.Seq, ServerTS: r.TS, Msg: m, Own: own, Confirmed: true}
		valid, shown := judgeType(m, false)
		vm.Shown = shown
		if valid && m.Type == proto.TypeHello {
			if prev, ok := names[f]; ok {
				vm.Event = "is now called " + Quoted(m.Name) + " (was " + Quoted(prev) + ")"
			} else {
				vm.Event = "joined as " + Quoted(m.Name)
			}
			names[f] = m.Name
		}
		if valid {
			origs.add(vm, true)
		}
		if vm.Shown {
			msgs = append(msgs, vm)
		}
	}
	for _, vm := range msgs {
		f := ijson.B64(vm.Msg.From)
		switch {
		case vm.Own:
			vm.Author = ShowName(myName) + " (you)"
			vm.Name = myName
		case names[f] != "":
			vm.Author = ShowName(names[f])
			vm.Name = names[f]
		default:
			vm.Author = "the other participant"
		}
		if !vm.Own && len(others) > 1 && f != others[0] {
			vm.Warning = "a third participant (" + f[:6] + ") wrote this"
			vm.WarnCode = WarnThirdParticipant
		}
	}
	origs.finish(func(from []byte) (name, author string, own bool) {
		f := ijson.B64(from)
		switch {
		case me != nil && bytes.Equal(from, me):
			return myName, ShowName(myName) + " (you)", true
		case names[f] != "":
			return names[f], ShowName(names[f]), false
		case slices.Contains(others, f):
			return "", "the other participant", false
		}
		return "", "an unknown participant " + shortFrom(from), false
	})
	var warnings []string
	if len(others) > 1 {
		warnings = append(warnings, fmt.Sprintf("WARNING: %d different participants besides you wrote in this direct chat: someone else knows its key", len(others)))
	}
	return msgs, warnings
}

// unread counts the messages of others after the read position. hello
// and leave (joins, name changes and leaves) never count, also when a
// warning makes them shown without an event: the draft does not make
// them messages to read.
func (e *Engine) unread(key string) int {
	cs := e.st.Chats[key]
	msgs, _ := e.Messages(key)
	n := 0
	for _, m := range msgs {
		// one not shown is among them for its warning: that is unread too
		if m.Own || m.Event != "" || m.Seq <= cs.ReadUpTo {
			continue
		}
		if m.Msg.Type == proto.TypeHello || m.Msg.Type == proto.TypeLeave {
			continue
		}
		n++
	}
	return n
}

// MarkRead marks every message of a chat as read.
func (e *Engine) MarkRead(key string) {
	cs := e.st.Chats[key]
	if cs != nil && cs.ReadUpTo != cs.Cursor {
		cs.ReadUpTo = cs.Cursor
		e.st.MarkChat(key)
	}
}

// checkMessage refuses a text that no message can carry.
func checkMessage(text string) error {
	if err := checkText(text); err != nil {
		return err
	}
	if utf8.RuneCountInString(text) > proto.MaxText {
		return fmt.Errorf("the message is too long: at most %d characters", proto.MaxText)
	}
	return nil
}

// SendText writes a text message. It returns nil once the message is
// stored or queued (see Queued), and an error if it will not be sent.
func (e *Engine) SendText(key, text string) error {
	if err := checkMessage(text); err != nil {
		return err
	}
	if e.isGroup(key) {
		// Catch up first: the tags go to the contacts confirmed as
		// members (section "Whom to Tag"), which the latest records show.
		if err := e.Sync(); err != nil {
			e.warnErr(err)
		}
	}
	return e.post(key, proto.TypeText, func(id []byte, ts uint64, me []byte) []byte {
		return proto.TextJSON(id, ts, me, text)
	})
}

// post writes a message to a chat, which is caught up with if it is a
// group: build makes its JSON text. It returns nil once the message is
// stored or queued, and an error if it will not be sent.
func (e *Engine) post(key, typ string, build func(id []byte, ts uint64, me []byte) []byte) error {
	if err := e.writable(key); err != nil {
		return err
	}
	id := e.newID()
	if err := e.queueMessageAs(id, key, build(randomID(), e.nowMS(), e.myMe(key)), typ, PurposeMsg); err != nil {
		return err
	}
	e.st.Chats[key].LastUsed = e.now().UnixMilli()
	if err := e.Save(); err != nil {
		e.removeOut(id)
		return err
	}
	return e.sentOrQueued(id, e.Sync())
}

// writable checks that the user can write to a chat.
func (e *Engine) writable(key string) error {
	cs := e.st.Chats[key]
	en := e.entry(key)
	if cs == nil || en == nil {
		return Advise("the chat is not in the blob yet", "Run sync.")
	}
	if cs.Deleted != "" {
		return errors.New("the chat was deleted: " + cs.Deleted)
	}
	if en.Left {
		return errors.New("you left or hid this chat")
	}
	if by := e.ContinuedBy(key); by != "" {
		return Advise("this group is "+by, "Use the group that continues it.")
	}
	if en.Kind == proto.EntryGroup && !e.GroupView(key).IsMember(en.Me) && !e.queuedFor(key, PurposeHello) {
		return Advise("your hello is not stored in this group yet", "Run sync.")
	}
	return nil
}

// Hide marks a direct chat left (section "Deleting a Chat").
func (e *Engine) Hide(key string) error {
	en := e.entry(key)
	if en == nil || en.Kind != proto.EntryDirect {
		return Advise("only a direct chat can be hidden", "Leave a group with group leave.")
	}
	// The entry changes before anything else is read: hiding the chat is
	// how the user gets rid of a contact whose server makes trouble.
	if err := e.reachAccount(); err != nil {
		return err
	}
	if err := e.change(Change{Op: OpSet, Secret: en.Secret, Left: new(true)}); err != nil {
		return err
	}
	return e.Sync()
}

// RenameContact changes the user's own title of a direct chat: the
// entry's title in the blob, which only the user's devices see. A group's
// name is not changed this way.
func (e *Engine) RenameContact(key, title string) error {
	title = strings.TrimSpace(title)
	if title == "" {
		return errors.New("the new title is empty")
	}
	if err := checkTitle(title, maxTitle); err != nil {
		return err
	}
	en := e.entry(key)
	if en == nil || en.Kind != proto.EntryDirect {
		return errors.New("only a direct chat can be renamed")
	}
	if !en.Usable {
		return errors.New("this chat entry cannot be used, so it is kept unchanged")
	}
	if err := e.Sync(); err != nil {
		return err
	}
	if err := e.change(Change{Op: OpSet, Secret: en.Secret, Title: title}); err != nil {
		return err
	}
	return e.Sync()
}

// RenameGroup renames a group: it writes a meta message (section
// "Members, Name and Leaving"), which renames the group for everyone
// when its author is a member. As in the PWA, a group that is left,
// deleted or continued by another group is not renamed.
func (e *Engine) RenameGroup(key, title string) error {
	title = strings.TrimSpace(title)
	if title == "" {
		return errors.New("the new title is empty")
	}
	if err := checkTitle(title, maxGroupTitle); err != nil {
		return err
	}
	en := e.entry(key)
	if en == nil || en.Kind != proto.EntryGroup {
		return Advise("only a group can be renamed this way", "Rename a contact with contact rename.")
	}
	// Catch up first, as for a text: the tags follow the latest records.
	if err := e.Sync(); err != nil {
		e.warnErr(err)
	}
	return e.post(key, proto.TypeMeta, func(id []byte, ts uint64, me []byte) []byte {
		return proto.MetaJSON(id, ts, me, title)
	})
}

// Delete deletes a chat's boxes on the server: the files box, then the
// messages box (section "Deleting a Chat"). Only the owner deletes a
// group (section "Deleting a Group").
func (e *Engine) Delete(key string) error {
	en := e.entry(key)
	cs := e.st.Chats[key]
	if en == nil || cs == nil {
		return errors.New("unknown chat")
	}
	if en.Kind == proto.EntryGroup && en.Owner == nil {
		return errors.New("only the owner of a group can delete it")
	}
	// the history kept below is what this device has: catch up first, so
	// that it holds everything written before the deletion; a server that
	// cannot be reached does not stop a chat that lives on another one
	syncErr := e.Sync()
	if cs.Deleted != "" && !cs.Deleting {
		return nil // the sync finished an earlier deletion of this chat
	}
	// nothing is marked before the server is there: the user, told that
	// the deletion failed, may go on writing in the chat
	if !cs.Deleting {
		if _, err := e.conn(cs.Server); err != nil {
			return Advise(fmt.Sprintf("the chat is not deleted: its server cannot be reached (%v)", err), "Run delete again later.")
		}
	}
	if syncErr != nil {
		e.warnf("catching up before the deletion failed (%v): the history kept is what this device has", syncErr)
	}
	err := e.deleteNow(key)
	if err != nil && cs.Deleting && wire.Code(err) == "" {
		return fmt.Errorf("the deletion was interrupted (%w); the next command that reaches the server finishes it", err)
	}
	return err
}

// deleteNow deletes the files box, then the messages box of chat key on
// the server, and keeps the chat's history. The chat is marked Deleting
// first, so that sync finishes a deletion interrupted between the two
// (section "Deleting a Chat").
func (e *Engine) deleteNow(key string) error {
	en := e.entry(key)
	cs := e.st.Chats[key]
	if !cs.Deleting {
		cs.Deleting = true
		e.st.MarkChat(key)
		if err := e.Save(); err != nil {
			if e.st.Unsaved(key) {
				cs.Deleting = false // not recorded, so nothing would finish it
			}
			return err
		}
	}
	if err := e.deleteFilesBox(key, en); err != nil {
		if wire.Code(err) == "denied" {
			e.warnf("someone else created the files box again and holds its owner token: the files remain on the server")
		} else {
			return err
		}
	}
	s, err := e.conn(cs.Server)
	if err != nil {
		return err
	}
	k := fcrypto.BoxKeys(cs.Secret)
	ctx, cancel := e.ctx()
	err = s.conn.Del(ctx, wire.DelReq{Box: k.ID, Token: k.Token, Owner: ownerToken(en.Owner)})
	cancel()
	if err != nil && wire.Code(err) != "notfound" {
		return err
	}
	if cs.Deleted == "" {
		cs.Deleted = "deleted by you"
		cs.Following = false
	}
	cs.Deleting = false
	// What still waits for the chat, such as a message held for quota, has
	// nowhere to go: it would keep this client connecting to the server.
	e.dropOutbox(func(it *OutItem) bool {
		if it.Chat == key {
			e.lose(it.ID, "the chat was deleted")
		}
		return it.Chat == key
	})
	e.st.MarkChat(key)
	if _, err := e.keepDeleted(key); err != nil {
		e.warnf("keeping the chat's history as an imported history failed (%v); it is tried again on the next sync", err)
	}
	return e.Save()
}

// LeaveGroup leaves a group: the entry is marked left first, then leave
// is written.
func (e *Engine) LeaveGroup(key string) error {
	en := e.entry(key)
	if en == nil || en.Kind != proto.EntryGroup {
		return errNotGroup
	}
	if err := e.reachAccount(); err != nil { // the entry first, as in Hide
		return err
	}
	if err := e.change(Change{Op: OpSet, Secret: en.Secret, Left: new(true)}); err != nil {
		return err
	}
	if e.st.Chats[key].Deleted == "" && e.GroupView(key).IsMember(en.Me) && !e.queuedFor(key, PurposeLeave) {
		if err := e.queueMessage(key, proto.LeaveJSON(randomID(), e.nowMS(), en.Me), proto.TypeLeave, PurposeLeave); err != nil {
			return err
		}
	}
	if en.Owner != nil {
		e.warnf("you still hold the owner secret: the group keeps using your quota; the delete command deletes it for everyone")
	}
	return e.Sync()
}

// leaveAfterHellos queues a leave after every hello that still waits for a
// group the user has left: of a join, or with a new name. The server may
// hold such a hello already, or store it later, and nothing would read
// the group again to find that it made the user a member.
func (e *Engine) leaveAfterHellos(key string) {
	cs := e.st.Chats[key]
	if cs == nil || cs.Deleted != "" {
		return
	}
	for from, purpose := range e.lastWaiting(key) {
		if purpose != PurposeHello {
			continue
		}
		if err := e.queueMessage(key, proto.LeaveJSON(randomID(), e.nowMS(), []byte(from)), proto.TypeLeave, PurposeLeave); err != nil {
			e.warnErr(err)
		}
	}
}

// lastWaiting tells, for each sender with a hello or a leave in the send
// queue for a group, which of the two waits last.
func (e *Engine) lastWaiting(key string) map[string]string {
	cs := e.st.Chats[key]
	last := map[string]string{}
	for _, it := range e.acct().Outbox {
		if it.Chat != key || it.Files || it.Purpose != PurposeHello && it.Purpose != PurposeLeave {
			continue
		}
		if from := senderOf(cs, it.Record); from != nil {
			last[string(from)] = it.Purpose
		}
	}
	return last
}

// senderOf returns the sender in a record of a group, or nil.
func senderOf(cs *ChatState, record []byte) []byte {
	text, err := openText(fcrypto.BoxKeys(cs.Secret), record)
	if err != nil {
		return nil
	}
	g, err := proto.ParseGroupRecord(text)
	if err != nil {
		return nil
	}
	return g.Msg.From
}

// createOf returns the unfinished creation of a chat, or nil.
func (e *Engine) createOf(key string) *Create {
	for _, c := range e.acct().Creates {
		if ChatKey(c.Secret) == key {
			return c
		}
	}
	return nil
}

func (e *Engine) myMe(key string) []byte {
	if en := e.entry(key); en != nil {
		return en.Me
	}
	if c := e.createOf(key); c != nil {
		return c.Me
	}
	return nil
}

// hasHello reports whether a chat holds a hello from me (own true), or
// from anyone else (own false).
func (e *Engine) hasHello(key string, me []byte, own bool) bool {
	for _, r := range e.st.Chats[key].Records {
		m, err := proto.ParseMessage([]byte(r.Text))
		if err == nil && m.Type == proto.TypeHello && bytes.Equal(m.From, me) == own {
			return true
		}
	}
	return false
}

// Joined reports whether anyone else has written a hello in a chat; the
// name in it may be empty.
func (e *Engine) Joined(key string) bool { return e.hasHello(key, e.myMe(key), false) }

func (e *Engine) isGroup(key string) bool {
	if en := e.entry(key); en != nil {
		return en.Kind == proto.EntryGroup
	}
	if c := e.createOf(key); c != nil {
		return c.Kind == proto.EntryGroup
	}
	return false
}

func (e *Engine) chatTitle(key string) string {
	if en := e.entry(key); en != nil {
		return en.Title
	}
	if c := e.createOf(key); c != nil {
		return c.Title
	}
	return key[:min(8, len(key))]
}
