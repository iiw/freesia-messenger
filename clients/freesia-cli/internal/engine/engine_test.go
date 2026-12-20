package engine

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

const (
	testServer = "wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR"
	testInvite = "K7M2Q-9XWTR-4HD8N-PB3VF"
)

type client struct {
	*Engine
	t        testing.TB
	mu       sync.Mutex
	warnings []string
}

func (c *client) warned(sub string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, w := range c.warnings {
		if strings.Contains(w, sub) {
			return true
		}
	}
	return false
}

func open(t testing.TB, srv *fakeserver.Server, home string) *client {
	t.Helper()
	st, err := LoadState(home)
	if err != nil {
		t.Fatal(err)
	}
	c := &client{t: t}
	c.Engine = New(st, srv)
	c.retryDelay = time.Millisecond
	c.Warn = func(m string) {
		c.mu.Lock()
		c.warnings = append(c.warnings, m)
		c.mu.Unlock()
		t.Logf("warn: %s", m)
	}
	return c
}

func newClient(t testing.TB, srv *fakeserver.Server, name string) *client {
	t.Helper()
	c := open(t, srv, t.TempDir())
	if err := c.CreateAccount(testServer, testInvite, name); err != nil {
		t.Fatalf("create %s: %v", name, err)
	}
	return c
}

func must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// connect makes a direct chat between two clients and returns its key
// on each side.
func connect(t testing.TB, a, b *client, titleAtA, titleAtB string) (string, string) {
	t.Helper()
	key, err := a.NewContact(titleAtA, proto.ViaScan, "")
	must(t, err)
	kb, err := b.AddContact(key, titleAtB, proto.ViaScan, ReplaceAsk)
	must(t, err)
	must(t, a.Sync())
	pk, err := proto.ParseKey(key)
	must(t, err)
	return ChatKey(pk.Secret), kb
}

func texts(c *client, key string) []string {
	msgs, _ := c.Messages(key)
	var out []string
	for _, m := range msgs {
		if m.Msg.Type == proto.TypeText {
			out = append(out, m.Author+": "+m.Msg.Body)
		}
	}
	return out
}

func TestDirectChat(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "")
	if got := bob.Title(kb); got != "Alice" {
		t.Errorf("Bob's title for the chat: %q", got)
	}
	must(t, alice.SendText(ka, "hello Bob"))
	must(t, bob.Sync())
	must(t, bob.SendText(kb, "hi Alice"))
	must(t, alice.Sync())
	want := []string{"Alice (you): hello Bob", "Bob: hi Alice"}
	if got := texts(alice, ka); strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("Alice sees %q", got)
	}
	if got := texts(bob, kb); len(got) != 2 || got[0] != "Alice: hello Bob" {
		t.Errorf("Bob sees %q", got)
	}
	if bob.unread(kb) != 1 {
		t.Errorf("unread for Bob: %d", bob.unread(kb))
	}
	// The key is not shown again once the other side joined.
	if _, err := alice.ChatKeyText(ka, ""); err == nil {
		t.Error("key shown after the other side's hello")
	}
}

func TestLostOKIsNotResent(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	srv.DropOK = 1
	before := srv.Puts
	alice.SendText(ka, "once") // the ok is lost
	must(t, alice.Sync())      // reconnects, finds its own record
	if srv.Puts != before+1 {
		t.Errorf("record stored %d times", srv.Puts-before)
	}
	if len(alice.acct().Outbox) != 0 {
		t.Errorf("outbox not empty: %d", len(alice.acct().Outbox))
	}
	must(t, bob.Sync())
	if got := texts(bob, kb); len(got) != 1 {
		t.Errorf("Bob sees %q", got)
	}
}

func TestDuplicateByID(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.SendText(ka, "x"))
	// The same message sealed again (another nonce) is a duplicate.
	cs := alice.st.Chats[ka]
	last := cs.Records[len(cs.Records)-1]
	k := fcrypto.BoxKeys(cs.Secret)
	srv.Inject(k.ID, fcrypto.Seal(k, fcrypto.Pad([]byte(last.Text))))
	must(t, bob.Sync())
	if got := texts(bob, kb); len(got) != 1 {
		t.Errorf("duplicate shown: %q", got)
	}
}

func TestThirdParticipantWarning(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	k := fcrypto.BoxKeys(alice.st.Chats[ka].Secret)
	srv.Inject(k.ID, fcrypto.Seal(k, fcrypto.Pad(proto.TextJSON(randomID(), 1, randomID(), "I read along"))))
	must(t, bob.Sync())
	_, warnings := bob.Messages(kb)
	if len(warnings) == 0 || !strings.Contains(warnings[0], "someone else knows") {
		t.Errorf("no third-participant warning: %v", warnings)
	}
}

// A known message type with a member of a newer version is shown as
// usual (section "Reader Rules").
func TestKnownTypeWithUnknownMember(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	k := fcrypto.BoxKeys(alice.st.Chats[ka].Secret)
	msg := proto.TextJSON(randomID(), 1, alice.myMe(ka), "with more")
	msg = append(msg[:len(msg)-1], `,"reactions":{"x":[1,2]},"format":"future"}`...)
	srv.Inject(k.ID, fcrypto.Seal(k, fcrypto.Pad(msg)))
	must(t, bob.Sync())
	if got := texts(bob, kb); !slices.Contains(got, "Alice: with more") {
		t.Errorf("texts %q", got)
	}
}

// An invitation written by a third participant of a direct chat is not
// offered as the contact's (section "Invitations").
func TestThirdParticipantInvitationIgnored(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	g, err := alice.CreateGroup("Real")
	must(t, err)
	must(t, alice.InviteToGroup(g, ka))
	k := fcrypto.BoxKeys(alice.st.Chats[ka].Secret)
	fake := &proto.InviteMsg{Secret: fcrypto.Random(32), Server: testServer, Title: "Fake"}
	srv.Inject(k.ID, fcrypto.Seal(k, fcrypto.Pad(proto.InviteJSON(randomID(), 1, randomID(), fake))))
	must(t, bob.Sync())
	var titles []string
	for _, inv := range bob.Invitations() {
		titles = append(titles, inv.Title)
	}
	if !slices.Equal(titles, []string{"Real"}) {
		t.Errorf("invitations %v", titles)
	}
	if _, kb2 := bob.Messages(kb); len(kb2) == 0 {
		t.Error("no third-participant warning")
	}
}

// TestBlobChangeAfterReconnect checks that a change made while the
// account connection is lost is applied to the blob another device stored
// meanwhile: the chat that device added stays.
func TestBlobChangeAfterReconnect(t *testing.T) {
	srv := fakeserver.New(testInvite)
	a1 := newClient(t, srv, "Alice")
	a2 := open(t, srv, t.TempDir())
	must(t, a2.SignIn(a1.AccountKey()))
	_, err := a2.NewContact("Precious", proto.ViaText, "")
	must(t, err)
	secret := a2.Blob().Chats[0].Secret
	a2.Close()
	for _, s := range a1.conns {
		s.conn.Close()
	}
	must(t, a1.change(Change{Op: OpName, Text: "Alice2"}))
	a3 := open(t, srv, t.TempDir())
	must(t, a3.SignIn(a1.AccountKey()))
	for name, c := range map[string]*client{"the changing device": a1, "a new device": a3} {
		if b := c.Blob(); b.Name != "Alice2" || b.Find(secret) == nil {
			t.Errorf("%s: name %q, the other device's chat present: %v", name, b.Name, b.Find(secret) != nil)
		}
	}
}

func TestSecondDeviceAndBlobConflict(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	carol := newClient(t, srv, "Carol")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.SendText(ka, "history"))

	// A second device of Alice signs in and sees the chat and history.
	alice2 := open(t, srv, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	if got := texts(alice2, ka); len(got) != 1 || got[0] != "Alice (you): history" {
		t.Fatalf("second device history: %q", got)
	}
	// Both devices change the blob without seeing each other's change.
	must(t, alice2.SetName("Alice2"))
	kc, err := carol.NewContact("Alice", proto.ViaText, "")
	must(t, err)
	// alice (device 1) has an old blob: its put conflicts and reapplies.
	_, err = alice.AddContact(kc, "Carol", proto.ViaText, ReplaceAsk)
	must(t, err)
	must(t, alice2.Sync())
	b1, b2 := alice.Blob(), alice2.Blob()
	if b1.Name != "Alice2" || b2.Name != "Alice2" {
		t.Errorf("name lost: %q %q", b1.Name, b2.Name)
	}
	if len(b2.Entries()) != 2 || len(b1.Entries()) != 2 {
		t.Errorf("entries: %d %d", len(b1.Entries()), len(b2.Entries()))
	}
	if b1.Rev != b2.Rev {
		t.Errorf("revs differ: %d %d", b1.Rev, b2.Rev)
	}
	// Older blob versions were deleted.
	ak := fcrypto.BoxKeys(alice.acct().Master)
	if n := len(srv.Records(ak.ID)); n != 1 {
		t.Errorf("account box holds %d records", n)
	}
}

func TestHideAndRejoin(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	me := bob.entry(kb).Me
	must(t, bob.Hide(kb))
	if !bob.entry(kb).Left || bob.st.Chats[kb].Following {
		t.Fatal("not hidden")
	}
	key, err := alice.ChatKeyText(ka, "")
	if err == nil {
		t.Fatal("key shown again")
	}
	// Bob adds the same key again: same entry, same me, left removed.
	en := alice.entry(ka)
	key = (&proto.Key{Kind: proto.KindChat, Server: en.Server, Secret: en.Secret}).Encode()
	_, err = bob.AddContact(key, "", proto.ViaText, ReplaceAsk)
	must(t, err)
	if e := bob.entry(kb); e.Left || !bytes.Equal(e.Me, me) {
		t.Errorf("rejoin: left=%v sameMe=%v", e.Left, bytes.Equal(e.Me, me))
	}
}

func TestRenameContact(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	alice2 := open(t, srv, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))

	must(t, alice.RenameContact(ka, "  Bobby  "))
	if got := alice.Title(ka); got != "Bobby" {
		t.Errorf("title after renaming: %q", got)
	}
	// The title is the user's own: it reaches the user's other devices,
	// never the other person.
	must(t, alice2.Sync())
	if got := alice2.Title(ka); got != "Bobby" {
		t.Errorf("second device: %q", got)
	}
	must(t, bob.Sync())
	if got := bob.Title(kb); got != "Alice" {
		t.Errorf("Bob's title changed: %q", got)
	}
	if err := alice.RenameContact(ka, " "); err == nil {
		t.Error("an empty title was accepted")
	}
	// at most 64 UTF-16 code units, as in the PWA: an emoji counts two
	must(t, alice.RenameContact(ka, strings.Repeat("b", 62)+"🌼"))
	if err := alice.RenameContact(ka, strings.Repeat("b", 63)+"🌼"); err == nil {
		t.Error("a title of 65 code units was accepted")
	}
	if _, err := alice.CreateGroup(strings.Repeat("g", 101)); err == nil {
		t.Error("a group title of 101 characters was accepted")
	}
	if err := alice.SetName(strings.Repeat("n", 65)); err == nil {
		t.Error("a name of 65 characters was accepted")
	}
	g, err := alice.CreateGroup("Garden")
	must(t, err)
	if err := alice.RenameContact(g, "Club"); err == nil {
		t.Error("a group was renamed as a contact")
	}
	// A hidden chat can be renamed too.
	must(t, alice.Hide(ka))
	must(t, alice.RenameContact(ka, "Bob"))
	if en := alice.entry(ka); en.Title != "Bob" || !en.Left {
		t.Errorf("hidden chat: title %q, left %v", en.Title, en.Left)
	}
}

func TestDeleteChat(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.SendText(ka, "bye"))
	must(t, bob.Delete(kb))
	k := fcrypto.BoxKeys(alice.st.Chats[ka].Secret)
	if srv.Exists(k.ID) || srv.Exists(filesKeys(alice.st.Chats[ka].Secret).ID) {
		t.Fatal("boxes remain")
	}
	must(t, alice.Sync())
	if alice.st.Chats[ka].Deleted == "" {
		t.Error("Alice did not notice the deletion")
	}
	if len(texts(alice, ka)) != 1 {
		t.Error("history lost")
	}
	if err := alice.SendText(ka, "x"); err == nil {
		t.Error("sent to a deleted chat")
	}
}

// A deletion interrupted after the files box is gone is finished by the
// next sync, also after the device restarts (section "Deleting a Chat").
func TestDeleteChatInterrupted(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.SendText(ka, "bye"))
	k := fcrypto.BoxKeys(bob.st.Chats[kb].Secret)
	srv.RefuseDel = &k.ID
	if err := bob.Delete(kb); err == nil {
		t.Fatal("the refused deletion succeeded")
	}
	if !srv.Exists(k.ID) || srv.Exists(filesKeys(bob.st.Chats[kb].Secret).ID) {
		t.Fatal("expected only the files box gone")
	}
	bob.Close()
	bob = open(t, srv, bob.st.Home) // the device restarts
	must(t, bob.Sync())             // still refused: kept for later
	if !srv.Exists(k.ID) || !bob.st.Chats[kb].Deleting {
		t.Fatal("the deletion was given up")
	}
	srv.RefuseDel = nil
	must(t, bob.Sync())
	if srv.Exists(k.ID) || bob.st.Chats[kb].Deleted == "" || bob.st.Chats[kb].Deleting {
		t.Fatalf("not finished: %+v", bob.st.Chats[kb])
	}
	if len(texts(bob, kb)) != 1 {
		t.Error("history lost")
	}
	must(t, alice.Sync())
	if alice.st.Chats[ka].Deleted == "" {
		t.Error("Alice did not notice the deletion")
	}
}

func TestGenerationChange(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	k := fcrypto.BoxKeys(alice.st.Chats[ka].Secret)
	// Someone deletes and creates the box again before Bob looks.
	srv.DeleteBox(k.ID)
	c, _ := srv.Dial(context.Background(), testServer, make(chan struct{}, 1))
	_, err := c.Put(context.Background(), putReq(k, testInvite, fcrypto.Seal(k, fcrypto.Pad(proto.TextJSON(randomID(), 1, randomID(), "fake")))))
	must(t, err)
	bob.dropAll()
	must(t, bob.Sync())
	if bob.st.Chats[kb].Deleted == "" {
		t.Error("generation change not taken for a deletion")
	}
	if len(texts(bob, kb)) != 0 {
		t.Error("records of the new box processed")
	}
}

func (e *Engine) dropAll() {
	for _, s := range e.conns {
		e.dropConn(s)
	}
}

func TestGapFill(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.SendText(ka, "one"))
	must(t, alice.SendText(ka, "two"))
	must(t, alice.SendText(ka, "three"))
	// Bob gets the third record through his subscription first.
	bob.HandleEvents()
	cs := bob.st.Chats[kb]
	cs.Cursor = 2 // as if "one" (3) and "two" (4) had not arrived
	cs.Records = cs.Records[:2]
	k := fcrypto.BoxKeys(cs.Secret)
	recs := srv.Records(k.ID)
	s, err := bob.conn(testServer)
	must(t, err)
	must(t, bob.deliver(s, kb, wireRec(k.ID, 5, recs[4])))
	if cs.Cursor != 5 {
		t.Errorf("cursor %d", cs.Cursor)
	}
	if got := texts(bob, kb); strings.Join(got, "|") != "Alice: one|Alice: two|Alice: three" {
		t.Errorf("after gap fill: %q", got)
	}
	// A gap whose records were deleted: they are skipped.
	must(t, alice.SendText(ka, "four"))
	must(t, alice.SendText(ka, "five"))
	srv.DeleteRecords(k.ID, 6)
	recs = srv.Records(k.ID)
	bob.HandleEvents()
	cs.Cursor = 5
	cs.Records = cs.Records[:5]
	must(t, bob.deliver(s, kb, wireRec(k.ID, 7, recs[len(recs)-1])))
	if cs.Cursor != 7 || cs.MinMissing != 6 {
		t.Errorf("cursor %d, min missing %d", cs.Cursor, cs.MinMissing)
	}
	if got := texts(bob, kb); len(got) != 4 || got[3] != "Alice: five" {
		t.Errorf("after deleted gap: %q", got)
	}
	// The kept record itself is deleted before the gap is read: the client
	// received it, so it is kept (the records before it were deleted).
	must(t, alice.SendText(ka, "six"))
	must(t, alice.SendText(ka, "seven"))
	recs = srv.Records(k.ID)
	kept := recs[len(recs)-1] // "seven", seq 9
	bob.HandleEvents()
	cs.Cursor = 7
	cs.Records = cs.Records[:6]
	srv.DeleteRecords(k.ID, 9)
	must(t, bob.deliver(s, kb, wireRec(k.ID, 9, kept)))
	if cs.Cursor != 9 || cs.MinMissing != 6 {
		t.Errorf("cursor %d, min missing %d", cs.Cursor, cs.MinMissing)
	}
	if got := texts(bob, kb); len(got) != 5 || got[4] != "Alice: seven" {
		t.Errorf("after the kept record was deleted: %q", got)
	}
}

func TestFiles(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	data := make([]byte, 2_500_000)
	for i := range data {
		data[i] = byte(i * 7)
	}
	path := filepath.Join(t.TempDir(), "photo.bin")
	must(t, os.WriteFile(path, data, 0o600))
	// Someone else writes into the files box during the transfer.
	fk := filesKeys(alice.st.Chats[ka].Secret)
	srv.Inject(fk.ID, fcrypto.Seal(fk, proto.FilePart(make([]byte, 16), 0, []byte("noise"))))
	must(t, alice.SendFile(ka, path))
	must(t, bob.Sync())
	msgs, _ := bob.Messages(kb)
	vm, err := bob.FindFile(kb, fmt.Sprint(msgs[len(msgs)-1].Seq))
	must(t, err)
	if vm.Msg.File.Size != uint64(len(data)) || proto.Parts(vm.Msg.File.Size) != 3 {
		t.Fatalf("file message: %+v", vm.Msg.File)
	}
	local, err := bob.GetFile(kb, vm)
	must(t, err)
	got, _ := os.ReadFile(local)
	if !bytes.Equal(got, data) {
		t.Fatal("downloaded file differs")
	}
	// An empty file.
	empty := filepath.Join(t.TempDir(), "empty")
	must(t, os.WriteFile(empty, nil, 0o600))
	must(t, alice.SendFile(ka, empty))
	must(t, bob.Sync())
	msgs, _ = bob.Messages(kb)
	last := msgs[len(msgs)-1]
	if last.Msg.File == nil || last.Msg.File.Size != 0 || last.Msg.File.First != 0 {
		t.Fatal("empty file message")
	}
	if _, err := bob.GetFile(kb, last); err != nil {
		t.Fatalf("empty file: %v", err)
	}
	// Files box deleted: the files are gone, the creator can send again.
	must(t, alice.FreeFiles(ka))
	if _, err := bob.GetFile(kb, &ViewMsg{Msg: &proto.Message{ID: randomID(), File: vm.Msg.File}}); err == nil {
		t.Error("freed file downloaded")
	}
	srv.DeleteBox(fk.ID)
	must(t, bob.SendFile(kb, empty)) // empty files need no box
	small := filepath.Join(t.TempDir(), "small.txt")
	must(t, os.WriteFile(small, []byte("Freesia test file\n"), 0o600))
	err = bob.SendFile(kb, small) // Bob's account is on the same server: he may recreate it
	must(t, err)
	if !srv.Exists(fk.ID) {
		t.Error("files box not created again")
	}
}

// A #number that is also the start of a message id names the message
// with that seq, also when that message is not a file; an empty
// reference names none.
func TestFindFile(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	cs := alice.st.Chats[ka]
	me := alice.myMe(ka)
	idLike12, err := ijson.DecodeB64("12AAAAAAAAAAAAAAAAAAAA", 16)
	must(t, err)
	idLike14, err := ijson.DecodeB64("14AAAAAAAAAAAAAAAAAAAA", 16)
	must(t, err)
	fm := func(name string) *proto.FileMeta {
		return &proto.FileMeta{File: randomID(), Name: name, Size: 1, Hash: make([]byte, 32), First: 1, Last: 1, Skip: []uint64{}}
	}
	cs.Records = append(cs.Records,
		StoredRecord{Seq: 12, Text: string(proto.FileJSON(randomID(), 1, me, fm("twelve")))},
		StoredRecord{Seq: 13, Text: string(proto.FileJSON(idLike12, 1, me, fm("id 12")))},
		StoredRecord{Seq: 14, Text: string(proto.TextJSON(randomID(), 1, me, "text"))},
		StoredRecord{Seq: 15, Text: string(proto.FileJSON(idLike14, 1, me, fm("id 14")))})
	vm, err := alice.FindFile(ka, "12")
	must(t, err)
	if vm.Msg.File.Name != "twelve" {
		t.Errorf("12 found %q", vm.Msg.File.Name)
	}
	if vm, err := alice.FindFile(ka, "12AA"); err != nil || vm.Msg.File.Name != "id 12" {
		t.Errorf("12AA: %v", err)
	}
	if _, err := alice.FindFile(ka, "14"); err == nil {
		t.Error("14, a text message, found a file")
	}
	if _, err := alice.FindFile(ka, ""); err == nil {
		t.Error("an empty reference found a file")
	}
}

func TestSanitizeName(t *testing.T) {
	cases := map[string]string{
		"../../etc/passwd": "_._.._etc_passwd",
		".zshenv":          "_zshenv",
		"..hidden":         "_.hidden",
		"\u200e.npmrc":     "_npmrc",
		" .profile":        "_profile",
		"a\u202Etxt.exe":   "atxt.exe",
		"CON":              "_CON",
		"con.txt":          "_con.txt",
		"name. ":           "name",
		"..":               "file",
		"":                 "file",
		"C:\\x\\y":         "C__x_y",
		"ok.jpg":           "ok.jpg",
		"tab\there\x00":    "tabhere",
	}
	for in, want := range cases {
		if got := SanitizeName(in); got != want {
			t.Errorf("SanitizeName(%q) = %q, want %q", in, got, want)
		}
	}
}

func putReq(k fcrypto.Keys, invite string, rec []byte) wire.PutReq {
	return wire.PutReq{Box: k.ID, Token: k.Token, Invite: invite, Record: rec}
}

func wireRec(id [32]byte, seq uint64, data []byte) wire.Rec {
	return wire.Rec{Box: id, Seq: seq, TS: 1, Record: data}
}

// deletingDialer deletes a box before every put to it that does not
// create it, as a participant who keeps deleting the files box would.
type deletingDialer struct {
	*fakeserver.Server
	box  [32]byte
	puts int
}

type deletingConn struct {
	wire.Conn
	d *deletingDialer
}

func (d *deletingDialer) Dial(ctx context.Context, server string, wake chan<- struct{}) (wire.Conn, error) {
	c, err := d.Server.Dial(ctx, server, wake)
	return &deletingConn{c, d}, err
}

func (c *deletingConn) Put(ctx context.Context, r wire.PutReq) (*wire.Frame, error) {
	if r.Box == c.d.box {
		c.d.puts++
		if r.Invite == "" {
			c.d.DeleteBox(r.Box)
		}
	}
	return c.Conn.Put(ctx, r)
}

// A files box that is missing at every part makes the upload stop after
// a few restarts instead of looping.
func TestUploadRestartsAreCounted(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	fk := filesKeys(alice.st.Chats[ka].Secret)
	d := &deletingDialer{Server: srv, box: fk.ID}
	alice.dropAll()
	alice.dialer = d
	path := filepath.Join(t.TempDir(), "f.txt")
	must(t, os.WriteFile(path, []byte("data"), 0o600))
	done := make(chan error, 1)
	go func() { done <- alice.SendFile(ka, path) }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("the file was sent")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the upload keeps restarting")
	}
	if !alice.warned("keeps changing") {
		t.Error("no warning about the files box")
	}
	if d.puts > 40 {
		t.Errorf("%d puts to the files box", d.puts)
	}
}

// A save that fails during sync is reported, not dropped.
func TestFailedSaveIsReported(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	must(t, os.Mkdir(filepath.Join(alice.st.Home, "account.json.tmp"), 0o700))
	if err := alice.Sync(); err == nil {
		t.Error("sync succeeded although the state was not saved")
	}
	if !alice.warned("could not be saved") {
		t.Error("the failed save was not reported")
	}
}

// A creator that gives the key of a direct chat as text records via
// text (section "Blob"); showing it again in person changes nothing.
func TestKeyGivenAsText(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	key, err := alice.NewContact("Bob", proto.ViaScan, "")
	must(t, err)
	pk, err := proto.ParseKey(key)
	must(t, err)
	ka := ChatKey(pk.Secret)
	if _, err := alice.ChatKeyText(ka, ""); err != nil || alice.Entry(ka).Via != proto.ViaScan {
		t.Fatalf("via after showing the key again: %v %q", err, alice.Entry(ka).Via)
	}
	if _, err := alice.ChatKeyText(ka, proto.ViaScan); err != nil || alice.Entry(ka).Via != proto.ViaScan {
		t.Fatalf("via after showing the key in person: %v %q", err, alice.Entry(ka).Via)
	}
	if _, err := alice.ChatKeyText(ka, "mail"); err == nil {
		t.Error("an unknown via was taken")
	}
	text, err := alice.ChatKeyText(ka, proto.ViaText)
	must(t, err)
	if !bytes.Equal(text, key) {
		t.Error("the key differs")
	}
	if via := alice.Entry(ka).Via; via != proto.ViaText {
		t.Errorf("via after giving the key as text: %q", via)
	}
	// Stored in the account box: another device sees it.
	other := open(t, srv, t.TempDir())
	must(t, other.SignIn(alice.AccountKey()))
	if via := other.Entry(ka).Via; via != proto.ViaText {
		t.Errorf("via on another device: %q", via)
	}
}

// After the connections are lost, the next sync reconnects, follows the
// boxes live again and sends what was queued meanwhile.
func TestReconnectAfterLostConnection(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	srv.Kill()
	for _, c := range []*client{alice, bob} {
		if closed := c.HandleEvents(); len(closed) != 1 || closed[0] != testServer {
			t.Fatalf("closed connections: %q", closed)
		}
		if len(c.conns) != 0 {
			t.Fatal("a lost connection is kept")
		}
	}
	// Queued while disconnected, sent by the sync that reconnects.
	must(t, alice.queueMessage(ka, proto.TextJSON(randomID(), alice.nowMS(), alice.myMe(ka), "after the loss"), proto.TypeText, PurposeMsg))
	must(t, bob.Sync())
	must(t, alice.Sync())
	if len(alice.acct().Outbox) != 0 {
		t.Error("the queued message was not sent")
	}
	// Bob's new connection follows the chat live: the record arrives as
	// an event.
	bob.HandleEvents()
	if got := texts(bob, kb); len(got) != 1 || got[0] != "Alice: after the loss" {
		t.Errorf("Bob sees %q", got)
	}
	must(t, alice.SendText(ka, "live"))
	bob.HandleEvents()
	if got := texts(bob, kb); len(got) != 2 || got[1] != "Alice: live" {
		t.Errorf("Bob sees %q after a live record", got)
	}
}

// A text longer than 32768 UTF-16 code units is refused, and a longer one
// from a contact is shown cut: the PWA keeps the same limit (review 17).
func TestTextLimit(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	if err := alice.SendText(ka, strings.Repeat("a", proto.MaxText+1)); err == nil || !strings.Contains(err.Error(), "too long") {
		t.Fatalf("a text one too long: %v", err)
	}
	// a character each, though two UTF-16 units
	if err := alice.SendText(ka, strings.Repeat("😀", proto.MaxText+1)); err == nil {
		t.Fatal("a text one emoji too long was sent")
	}
	must(t, alice.SendText(ka, strings.Repeat("😀", proto.MaxText)))
	// as another client would send it
	long := strings.Repeat("b", proto.MaxText-1) + "😀tail"
	must(t, bob.queueMessageAs(bob.newID(), kb, proto.TextJSON(randomID(), bob.nowMS(), bob.myMe(kb), long), proto.TypeText, PurposeMsg))
	must(t, bob.Sync())
	must(t, alice.Sync())
	got := texts(alice, ka)
	if len(got) != 2 || got[0] != "Alice (you): "+strings.Repeat("😀", proto.MaxText) || got[1] != "Bob: "+strings.Repeat("b", proto.MaxText-1)+"😀" {
		t.Fatalf("%d texts, lengths %v", len(got), func() (l []int) {
			for _, s := range got {
				l = append(l, len(s))
			}
			return
		}())
	}
}
