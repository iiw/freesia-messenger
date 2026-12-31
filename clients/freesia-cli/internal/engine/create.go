package engine

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// This file creates and joins chats and groups (sections "Creating a
// Direct Chat", "Replacing a Direct Chat", "Creating a Group" and
// "Invitations").

// errNoBlob is returned when the account box holds no blob yet.
var errNoBlob = Advise("no current blob", "Run sync.")

// NewContact creates a direct chat (section "Creating a Direct Chat")
// and returns its key text once both boxes exist and the entry is in
// the blob. replaces, if not empty, names the chat the new one replaces
// (section "Replacing a Direct Chat").
func (e *Engine) NewContact(title, via, replaces string) ([]byte, error) {
	if err := checkVia(via); err != nil {
		return nil, err
	}
	c := &Create{Kind: proto.EntryDirect, Title: title, Via: via}
	if replaces != "" {
		en := e.entry(replaces)
		if en == nil || en.Kind != proto.EntryDirect {
			return nil, errors.New("only a direct chat can be replaced")
		}
		r := fcrypto.Replaces(en.Secret)
		c.Replaces = r[:]
	}
	key, err := e.createChat(c, nil)
	if err != nil {
		return nil, err
	}
	return e.chatKeyText(key), nil
}

// CreateGroup creates a group (section "Creating a Group"). When the
// creation does not finish at once, the key of the group is returned
// with the error.
func (e *Engine) CreateGroup(title string) (string, error) {
	return e.createGroup(title, nil)
}

// createGroup is CreateGroup; cont, unless it is nil, tells which group the
// new one continues.
func (e *Engine) createGroup(title string, cont *Continuation) (string, error) {
	return e.createChat(&Create{Kind: proto.EntryGroup, Title: title, Self: fcrypto.Random(32), Owner: fcrypto.Random(32)}, cont)
}

// createChat generates the secret and me of a chat or group, queues its
// first records and waits for the entry to be in the blob.
func (e *Engine) createChat(c *Create, cont *Continuation) (string, error) {
	limit := maxTitle
	if c.Kind == proto.EntryGroup {
		limit = maxGroupTitle
	}
	if err := checkTitle(c.Title, limit); err != nil {
		return "", err
	}
	if err := e.Sync(); err != nil {
		return "", err
	}
	b := e.Blob()
	if b == nil {
		return "", errNoBlob
	}
	c.ID, c.Secret, c.Server, c.Me, c.Created = e.newID(), fcrypto.Random(32), e.acct().Server, fcrypto.Random(16), e.nowMS()
	if !e.blobTakes(Change{Op: OpAdd, Text: c.entry().Value().String()}) {
		return "", errBlobFull // before any box is made
	}
	if cont != nil { // saved together with the creation
		cont.New = ChatKey(c.Secret)
		e.acct().Continues = append(e.acct().Continues, cont)
	}
	key, err := e.startCreate(c, b)
	if err != nil {
		return "", err
	}
	if err := e.Sync(); err != nil {
		return "", err
	}
	if e.entry(key) == nil {
		if c.Kind == proto.EntryGroup {
			return key, Advise("the group is not created yet", fmt.Sprintf("See the warnings above. It continues on the next sync; cancel %s drops it.", key[:6]))
		}
		return key, Advise("the chat is not created yet", fmt.Sprintf("See the warnings above. It continues on the next sync, and its key is printed by the contact key command; cancel %s drops it.", key[:6]))
	}
	return key, nil
}

// startCreate stores a creation and queues its first records.
func (e *Engine) startCreate(c *Create, b *proto.Blob) (string, error) {
	key := ChatKey(c.Secret)
	e.st.Chats[key] = &ChatState{Secret: c.Secret, Server: c.Server, Creating: true, Records: []StoredRecord{}, LastUsed: e.now().UnixMilli()}
	e.st.MarkChat(key)
	e.acct().Creates = append(e.acct().Creates, c)
	owner := ownerToken(c.Owner)
	hello, err := e.sealMessage(key, proto.HelloJSON(randomID(), e.nowMS(), c.Me, b.Name), proto.TypeHello)
	if err != nil {
		return "", err
	}
	e.enqueue(&OutItem{Server: c.Server, Chat: key, Purpose: PurposeHello, Record: hello, Invite: b.Invite, Owner: owner, CreateID: c.ID})
	ph := fcrypto.Seal(filesKeys(c.Secret), nil)
	e.enqueue(&OutItem{Server: c.Server, Chat: key, Files: true, Purpose: PurposePlaceholder, Record: ph, Invite: b.Invite, Owner: owner, CreateID: c.ID})
	if c.Kind == proto.EntryGroup {
		meta, err := e.sealMessage(key, proto.MetaJSON(randomID(), e.nowMS(), c.Me, c.Title), proto.TypeMeta)
		if err != nil {
			return "", err
		}
		e.enqueue(&OutItem{Server: c.Server, Chat: key, Purpose: PurposeMeta, Record: meta, CreateID: c.ID})
	}
	return key, e.Save()
}

// entry is the blob entry of the chat being created.
func (c *Create) entry() *proto.ChatEntry {
	return &proto.ChatEntry{
		Usable: true, Secret: c.Secret, Server: c.Server, Me: c.Me, Title: c.Title,
		Kind: c.Kind, Via: c.Via, Created: c.Created, Gen: c.Gen, Owner: c.Owner, Self: c.Self,
		Replaces: c.Replaces,
	}
}

// resumeCreates continues chats and groups being created: once every
// box exists, the entry goes to the blob.
func (e *Engine) resumeCreates() bool {
	progress := false
	b := e.Blob()
	var keep []*Create
	for _, c := range e.acct().Creates {
		key := ChatKey(c.Secret)
		if c.EntryDone && b != nil && b.Find(c.Secret) != nil {
			if cs := e.st.Chats[key]; cs != nil {
				cs.Creating = false
				cs.Following = true
				e.st.MarkChat(key)
			}
			progress = true
			continue
		}
		keep = append(keep, c)
		if c.EntryDone {
			continue
		}
		if c.HelloSeq > 0 && c.FilesDone && (c.Kind == proto.EntryDirect || c.MetaDone) {
			c.EntryDone = true
			e.acct().Pending = append(e.acct().Pending, Change{Op: OpAdd, Text: c.entry().Value().String()})
			progress = true
		}
	}
	e.acct().Creates = keep
	return progress
}

// CancelCreate drops a chat or group whose creation has not finished,
// for example because the server refused it for quota (section
// "Creating a Direct Chat"): its queued records are dropped and the
// boxes it created are deleted.
func (e *Engine) CancelCreate(key string) error {
	c := e.createOf(key)
	if c == nil {
		return errors.New("this chat is not being created")
	}
	if b := e.Blob(); c.EntryDone || b != nil && b.Find(c.Secret) != nil {
		return Advise("the chat is created already", "Delete it instead (delete CHAT --yes).")
	}
	// Drop the queue first, so that nothing creates the boxes again.
	e.dropOutbox(func(it *OutItem) bool { return it.Chat == key })
	if err := e.Save(); err != nil {
		return err
	}
	s, err := e.conn(c.Server)
	if err != nil {
		return fmt.Errorf("the creation is dropped from the queue, but the boxes it may have created could not be deleted: %w", err)
	}
	for _, k := range []fcrypto.Keys{filesKeys(c.Secret), fcrypto.BoxKeys(c.Secret)} {
		ctx, cancel := e.ctx()
		err := s.conn.Del(ctx, wire.DelReq{Box: k.ID, Token: k.Token, Owner: ownerToken(c.Owner)})
		cancel()
		switch {
		case err == nil, wire.Code(err) == "notfound":
		case errors.Is(err, wire.ErrNotAccepted) && s.conn.Hi() == nil:
			// The first request named a box that does not exist.
			e.dropConn(s)
			if s, err = e.conn(c.Server); err != nil {
				return err
			}
		default:
			return fmt.Errorf("deleting a box of the creation: %w", err)
		}
	}
	var keep []*Create
	for _, x := range e.acct().Creates {
		if x != c {
			keep = append(keep, x)
		}
	}
	e.acct().Creates = keep
	if cs := e.st.Chats[key]; cs != nil && cs.Log != "" {
		os.Remove(filepath.Join(e.st.Home, "chats", cs.Log))
	}
	delete(e.st.Chats, key)
	os.Remove(filepath.Join(e.st.Home, "chats", key+".json"))
	return e.Save()
}

func (e *Engine) chatKeyText(key string) []byte {
	en := e.entry(key)
	if en == nil {
		return nil
	}
	k := proto.Key{Kind: proto.KindChat, Server: en.Server, Secret: en.Secret, Replaces: en.Replaces}
	if en.Kind == proto.EntryGroup {
		k = proto.Key{Kind: proto.KindGroup, Server: en.Server, Secret: en.Secret, Title: e.GroupView(key).Name}
	}
	return k.Encode()
}

// ChatKeyText returns the key of a chat, refusing a direct chat whose
// other side has written its hello already. via is how the user gives
// the key this time: a creator that gives the key of a direct chat as
// text changes its via to text (section "Blob"); "" leaves it as it is.
func (e *Engine) ChatKeyText(key, via string) ([]byte, error) {
	if via != "" {
		if err := checkVia(via); err != nil {
			return nil, err
		}
	}
	en := e.entry(key)
	if en == nil {
		return nil, errors.New("the chat is not in the blob yet")
	}
	if cs := e.st.Chats[key]; cs != nil && cs.Deleted != "" {
		return nil, errors.New("the chat was deleted on the server: its key opens nothing any more")
	}
	if en.Kind == proto.EntryDirect && e.Joined(key) {
		return nil, errors.New("the other side has joined this chat, so its key is not shown again")
	}
	if via == proto.ViaText && en.Kind == proto.EntryDirect && en.Via != proto.ViaText {
		if err := e.change(Change{Op: OpSet, Secret: en.Secret, Via: proto.ViaText}); err != nil {
			e.warnf("the chat records the key as given in person until the account box takes the change (it is retried on the next sync): %v", err)
		}
	}
	return e.chatKeyText(key), nil
}

// GroupKeyText returns the key of a group, to show in person.
func (e *Engine) GroupKeyText(key string) ([]byte, error) {
	if !e.isGroup(key) {
		return nil, errNotGroup
	}
	return e.ChatKeyText(key, "")
}

// checkVia refuses a way of giving a key other than scan or text.
func checkVia(via string) error {
	if via != proto.ViaScan && via != proto.ViaText {
		return errors.New("via must be scan or text")
	}
	return nil
}

// Replace modes for AddContact.
const (
	ReplaceAsk = iota
	ReplaceAccept
	ReplaceIgnore
)

// ErrReplaceDecision is returned when a key replaces a chat and the user
// has not decided.
type ErrReplaceDecision struct{ Title string }

func (e *ErrReplaceDecision) Error() string {
	return fmt.Sprintf("this key replaces your direct chat %s; run again with --replace to accept, or --no-replace to add it as a new chat", Quoted(e.Title))
}

// AddContact joins a direct chat from its key text (the steps of B in
// section "Creating a Direct Chat"); a key with replaces is taken as
// section "Replacing a Direct Chat" says. An empty title takes the name
// from the other side's hello.
func (e *Engine) AddContact(keyText []byte, title, via string, mode int) (string, error) {
	k, err := proto.ParseKey(bytes.TrimSpace(keyText))
	if err != nil {
		return "", err
	}
	if k.Kind != proto.KindChat {
		return "", fmt.Errorf("this is a key of kind %s, not a chat key", k.Kind)
	}
	if err := checkVia(via); err != nil {
		return "", err
	}
	if err := checkTitle(title, maxTitle); err != nil {
		return "", err
	}
	if err := e.Sync(); err != nil {
		return "", err
	}
	// replaces names a direct chat of the blob?
	var repl []byte
	if b := e.Blob(); b != nil && k.Replaces != nil && b.Find(k.Secret) == nil {
		for _, en := range b.Entries() {
			r := fcrypto.Replaces(en.Secret)
			if en.Kind == proto.EntryDirect && bytes.Equal(r[:], k.Replaces) {
				switch mode {
				case ReplaceAsk:
					return "", &ErrReplaceDecision{Title: en.Title}
				case ReplaceAccept:
					repl = k.Replaces
				}
			}
		}
	}
	return e.joinChat(k.Secret, k.Server, proto.EntryDirect, func(key string, gen uint64) *proto.ChatEntry {
		if title == "" {
			title = proto.CutTitle(e.otherName(key), maxTitle)
			if title == "" {
				title = "contact"
			}
		}
		return &proto.ChatEntry{Usable: true, Secret: k.Secret, Server: k.Server, Me: fcrypto.Random(16), Title: title,
			Kind: proto.EntryDirect, Via: via, Created: e.nowMS(), Gen: gen, Replaces: repl}
	})
}

// JoinGroupKey joins a group from its key text.
func (e *Engine) JoinGroupKey(keyText []byte) (string, error) {
	k, err := proto.ParseKey(bytes.TrimSpace(keyText))
	if err != nil {
		return "", err
	}
	if k.Kind != proto.KindGroup {
		return "", fmt.Errorf("this is a key of kind %s, not a group key", k.Kind)
	}
	if err := e.Sync(); err != nil {
		return "", err
	}
	return e.joinGroup(k.Secret, k.Server, k.Title)
}

// joinGroup joins a group (section "Invitations"): read the messages
// box, add the entry, then write a hello tagged for every contact.
func (e *Engine) joinGroup(secret []byte, server, title string) (string, error) {
	title = proto.CutTitle(title, maxGroupTitle)
	return e.joinChat(secret, server, proto.EntryGroup, func(_ string, gen uint64) *proto.ChatEntry {
		return &proto.ChatEntry{Usable: true, Secret: secret, Server: server, Me: fcrypto.Random(16), Title: title,
			Kind: proto.EntryGroup, Created: e.nowMS(), Gen: gen, Self: fcrypto.Random(32)}
	})
}

// joinChat joins a chat or group whose boxes exist: it reads the
// messages box, adds the entry newEntry makes (or uses the entry the
// blob lists, shown again if marked left) and writes a hello.
func (e *Engine) joinChat(secret []byte, server, kind string, newEntry func(key string, gen uint64) *proto.ChatEntry) (string, error) {
	b := e.Blob()
	if b == nil {
		return "", errNoBlob
	}
	noun := "chat"
	if kind == proto.EntryGroup {
		noun = "group"
	}
	key := ChatKey(secret)
	cur := b.Find(secret)
	if cur != nil && (!cur.Usable || cur.Kind != kind || !proto.SameServer(cur.Server, server)) {
		return "", fmt.Errorf("the key is refused: this %s is already in your account with another kind or server", noun)
	}
	if cur == nil && len(server) > maxAddress {
		return "", errors.New("the key is refused: the address of its server is too long")
	}
	if why := e.st.Damaged[key]; why != "" {
		return "", Advise(fmt.Sprintf("this chat is already in your account, but its file chats/%s.json could not be read (%s)", key, why),
			"Repair the file or restore it from a backup.")
	}
	cs := e.st.Chats[key]
	fresh := cs == nil
	if fresh {
		cs = &ChatState{Secret: secret, Server: server, Records: []StoredRecord{}}
		if cur != nil {
			cs.Gen = cur.Gen
		}
		e.st.Chats[key] = cs
	}
	cs.LastUsed = e.now().UnixMilli()
	e.st.MarkChat(key)
	if err := e.readNewBox(key, fresh); err != nil {
		return "", err
	}
	if cur == nil {
		en := newEntry(key, cs.Gen)
		if cs.Me != nil && (kind != proto.EntryGroup || cs.Self != nil) {
			en.Me, en.Self = cs.Me, cs.Self
		}
		if err := e.change(Change{Op: OpAdd, Text: en.Value().String()}); err != nil {
			return "", err
		}
	} else if cur.Left {
		if err := e.change(Change{Op: OpSet, Secret: secret, Left: new(false)}); err != nil {
			return "", err
		}
	}
	en := e.entry(key)
	if en == nil {
		return "", fmt.Errorf("the %s was not added to the blob", noun)
	}
	cs.Following = true
	needHello := !e.hasHello(key, en.Me, true) && !e.queuedFor(key, PurposeHello)
	if kind == proto.EntryGroup {
		// the last of what waits decides whether the user is a member once
		// all is stored
		switch e.lastWaiting(key)[string(en.Me)] {
		case PurposeLeave:
			needHello = true
		case PurposeHello:
			needHello = false
		default:
			needHello = !e.GroupView(key).IsMember(en.Me)
		}
	}
	if needHello {
		if err := e.queueMessage(key, proto.HelloJSON(randomID(), e.nowMS(), en.Me, e.Blob().Name), proto.TypeHello, PurposeHello); err != nil {
			return "", err
		}
	}
	return key, e.Sync()
}

// readNewBox reads a messages box the device has not followed yet. It
// fails if the box does not exist; the local state of the chat is then
// dropped if fresh, that is made for this join.
func (e *Engine) readNewBox(key string, fresh bool) error {
	cs := e.st.Chats[key]
	// Its box opens the connection: this device's other boxes on the
	// server may be deleted.
	e.joining = key
	defer func() { e.joining = "" }()
	// The user waits for this one: no reconnection delay, which the sync
	// before may have started by giving a slow server too little time.
	delete(e.retryAt, proto.ServerKey(cs.Server))
	s, err := e.conn(cs.Server)
	if errors.Is(err, ErrNoLongerAccepted) {
		return ErrRefused
	}
	if err != nil {
		return err
	}
	err = e.syncBox(s, key)
	if errors.Is(err, wire.ErrNotAccepted) && !e.accepted(cs.Server) {
		return ErrRefused
	}
	if err != nil {
		return err
	}
	if cs.Deleted != "" {
		if fresh {
			delete(e.st.Chats, key)
		}
		return errors.New("this chat does not exist on its server (it was deleted or never created)")
	}
	return nil
}

// otherName returns the latest hello name of the other side.
func (e *Engine) otherName(key string) string {
	msgs, _ := e.directView(key)
	name := ""
	for _, m := range msgs {
		if !m.Own && m.Msg.Type == proto.TypeHello {
			name = m.Msg.Name
		}
	}
	return name
}

// ReplacedChat returns the key of the direct chat that chat key
// replaces (its entry's replaces), or "" when it replaces none this
// account lists.
func (e *Engine) ReplacedChat(key string) string {
	en := e.entry(key)
	b := e.Blob()
	if en == nil || b == nil || en.Replaces == nil {
		return ""
	}
	for _, o := range b.Entries() {
		r := fcrypto.Replaces(o.Secret)
		if o.Kind == proto.EntryDirect && bytes.Equal(r[:], en.Replaces) {
			return ChatKey(o.Secret)
		}
	}
	return ""
}
