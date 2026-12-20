package engine

// What happens when a server, or a box on it, refuses this client for a
// while or for good, and what stays of a chat that is gone.

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// hellosOf counts the hellos of me in a chat.
func hellosOf(c *client, key string, me []byte) int {
	n := 0
	for _, r := range bySeq(c.st.Chats[key].Records) {
		m, err := proto.ParseMessage([]byte(r.Text))
		if err != nil {
			if g, gerr := proto.ParseGroupRecord([]byte(r.Text)); gerr == nil {
				m = g.Msg
			} else {
				continue
			}
		}
		if m.Type == proto.TypeHello && string(m.From) == string(me) {
			n++
		}
	}
	return n
}

// A connection lost while a new device signs in leaves chats unread: no
// second hello goes into them.
func TestNoHelloForUnreadChats(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	var keys []string
	for i := 0; i < 4; i++ {
		ka, _ := connect(t, alice, bob, "Bob", "Alice")
		keys = append(keys, ka)
	}
	g, err := alice.CreateGroup("G")
	must(t, err)
	must(t, alice.InviteToGroup(g, keys[0]))
	must(t, bob.Sync())
	gb, err := bob.AcceptInvitation(ChatKey(alice.st.Chats[g].Secret)[:8], "")
	must(t, err)
	bob2 := open(t, srv, t.TempDir())
	bob2.retryDelay = time.Millisecond
	srv.GetsBeforeDrop = 3 // the third get of the sign-in loses the connection
	if err := bob2.SignIn(bob.AccountKey()); err != nil {
		t.Logf("signin: %v", err)
	}
	time.Sleep(1200 * time.Millisecond) // the reconnection delay
	must(t, bob2.Sync())
	must(t, alice.Sync())
	for _, k := range append(keys, gb) {
		me := bob.entry(k).Me
		if n := hellosOf(alice, k, me); n != 1 {
			t.Errorf("chat %s: Bob's hello is there %d times", k[:6], n)
		}
	}
}

// The files box was deleted and created again: its sequence numbers
// start over, and the only copy of an older file stays.
func TestDropLocalAfterBoxRecreated(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	sendFile(t, alice, ka, "a.txt", "aaa")
	must(t, bob.Sync())
	path, err := bob.GetFile(kb, fileMsg(t, bob, kb, "a.txt"))
	must(t, err)
	// the files box is deleted (an interrupted deletion of the chat); the
	// next file makes Alice create it again
	srv.DeleteBox(filesKeys(alice.st.Chats[ka].Secret).ID)
	time.Sleep(5 * time.Millisecond)
	sendFile(t, alice, ka, "b.txt", "bbb")
	must(t, bob.Sync())
	d, kept, err := bob.DropLocalFiles(kb)
	must(t, err)
	t.Logf("dropped %+v kept %d", d, kept)
	if _, err := os.Stat(path); err != nil {
		_, gerr := bob.GetFile(kb, fileMsg(t, bob, kb, "a.txt"))
		t.Errorf("the only copy of a.txt was removed; downloading it again: %v", gerr)
	}
}

// The same for a group the blob does not list, an offer not answered yet.
func TestDropLocalOfUnlistedGroup(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	bob2 := open(t, srv, t.TempDir())
	must(t, bob2.SignIn(bob.AccountKey())) // does not see the group
	bob2.dropAll()
	g, err := alice.CreateGroup("G")
	must(t, err)
	must(t, alice.InviteToGroup(g, ka))
	must(t, bob.Sync())
	gb, err := bob.AcceptInvitation(ChatKey(alice.st.Chats[g].Secret)[:8], "")
	must(t, err)
	must(t, alice.Sync())
	sendFile(t, alice, g, "photo.jpg", "the photo")
	must(t, bob.Sync())
	path, err := bob.GetFile(gb, fileMsg(t, bob, gb, "photo.jpg"))
	must(t, err)
	must(t, alice.FreeFiles(g)) // now only Bob's device has it
	// the account box is lost; bob2 restores from its older copy
	srv.DeleteBox(oldBoxID(bob))
	must(t, bob2.Sync())
	var nk []byte
	must(t, bob2.ChangeKey(RekeyOptions{Reason: RekeyRestore, NoOtherKey: true, SaveKey: savedKey(&nk)}))
	must(t, bob.Sync())
	must(t, bob.SignIn(nk))
	t.Logf("offer %q; local %+v", bob.OfferLines(), bob.LocalFiles(""))
	d, kept, err := bob.DropLocalFiles(gb)
	t.Logf("dropped %+v kept %d err %v", d, kept, err)
	if _, err := os.Stat(path); err != nil {
		t.Errorf("the only copy of the photo was removed")
	}
	_ = kb
}

// Freeing the files during an unfinished upload: its parts are sent again.
func TestFreeFilesDuringUpload(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	path, _ := patternFile(t, "big.bin", 3*proto.PartSize+5, 1)
	partsTo(srv, filesKeys(alice.st.Chats[ka].Secret).ID, func(n int) string {
		if n > 2 {
			return "limit"
		}
		return ""
	})
	t.Logf("send: %v", alice.SendFile(ka, path)) // the quota is used up
	must(t, alice.FreeFiles(ka))                 // the user frees space for it
	srv.RefusePut = nil
	alice.Close()
	alice = open(t, srv, alice.st.Home) // the next command
	must(t, alice.Sync())
	if len(alice.acct().Uploads) != 0 {
		t.Fatal("not finished")
	}
	must(t, bob.Sync())
	if _, err := bob.GetFile(kb, fileMsg(t, bob, kb, "big.bin")); err != nil {
		t.Errorf("the file was sent, and Bob gets: %v", err)
	}
}

// The files of a chat deleted on the server stay within reach of attach,
// file get and export.
func TestFilesOfDeletedChat(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	sendFile(t, alice, ka, "old.txt", "old file")
	must(t, bob.Sync())
	_, err := bob.GetFile(kb, fileMsg(t, bob, kb, "old.txt"))
	must(t, err)
	keyText, err := alice.NewContact("Bob", "text", ka)
	must(t, err)
	nk, err := bob.AddContact(keyText, "", "text", ReplaceAccept)
	must(t, err)
	must(t, alice.Delete(ka)) // as contact replace advises once Bob joined
	must(t, bob.Sync())
	n, err := bob.AttachChatHistory(nk, kb)
	must(t, err)
	_, h, err := bob.Archive(nk)
	must(t, err)
	for i, it := range h.Messages {
		if it.File != nil && bob.ImportedFile(n, i, it.File.Size) == "" {
			t.Errorf("the attached archive (imported %d; the history was kept as %d) does not hold %s", n, bob.st.Chats[kb].Archived, it.File.Name)
		}
	}
	if _, err := bob.GetFile(kb, fileMsg(t, bob, kb, "old.txt")); err != nil {
		t.Errorf("file get: %v", err)
	}
	var sb strings.Builder
	k, err := bob.ExportChatZip(kb, &sb)
	if k != 1 || err != nil {
		t.Errorf("export --files of the deleted chat: %d files, %v", k, err)
	}
}

// What a server refused for now is sent by the next sync, not an hour later.
func TestHeldMessageNextSync(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	srv.RefusePut = func([32]byte) string { return "limit" }
	must(t, alice.SendText(ka, "held"))
	srv.RefusePut = nil
	alice.Close()
	alice = open(t, srv, alice.st.Home) // the next command: a new connection
	must(t, alice.SyncRetry())
	if alice.Queued(ka) {
		t.Errorf("still queued after the next sync; warnings %q", alice.warnings)
	}
}

// A new invite code goes to the creations the old one could not pay for.
func TestCreationUsesNewInvite(t *testing.T) {
	srv := fakeserver.New(testInvite, codeA)
	alice := newClient(t, srv, "Alice")
	srv.SetBoxLimit(testInvite, 1)
	_, err := alice.NewContact("Bob", proto.ViaText, "")
	t.Logf("new contact: %v", err)
	_, err = alice.SetInvite(codeA)
	must(t, err)
	for i := 1; i <= 3; i++ {
		h := time.Duration(i) * 61 * time.Minute
		alice.now = func() time.Time { return time.Now().Add(h) }
		must(t, alice.Sync())
	}
	for _, ci := range alice.ChatList() {
		if ci.Creating {
			t.Errorf("%q is still being created (%s) with the old code after 3 hours", ci.Title, ci.Held)
		}
	}
}

// An offer not answered before the key changes again stays.
func TestOfferSurvivesSecondKeyChange(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	carol := newClient(t, srv, "Carol")
	connect(t, alice, bob, "Bob", "Alice")
	alice2 := open(t, srv, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	alice2.dropAll()
	kc, err := carol.NewContact("Alice", proto.ViaText, "")
	must(t, err)
	ck, err := alice.AddContact(kc, "Carol", proto.ViaText, ReplaceAsk)
	must(t, err)
	alice.dropAll()
	srv.DeleteBox(oldBoxID(alice))
	must(t, alice2.Sync())
	var k1, k2 []byte
	must(t, alice2.ChangeKey(RekeyOptions{Reason: RekeyRestore, NoOtherKey: true, SaveKey: savedKey(&k1)}))
	must(t, alice.Sync())
	must(t, alice.SignIn(k1))
	t.Logf("first offer: %q", alice.OfferLines())
	must(t, alice2.ChangeKey(RekeyOptions{Reason: RekeyLeak, SaveKey: savedKey(&k2)}))
	must(t, alice.Sync())
	must(t, alice.SignIn(k2))
	if len(alice.OfferLines()) != 1 {
		_, rerr := alice.Resolve(ck[:6])
		t.Errorf("the chat with Carol is no longer offered (%q), and: %v", alice.OfferLines(), rerr)
	}
}

// The account was restored without a group, the user did not carry it
// over and joins it again: what they wrote there before stays theirs.
func TestGroupJoinedAgainAfterRestore(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, bob := newClient(t, srv, "Alice"), newClient(t, srv, "Bob")
	connect(t, alice, bob, "Bob", "Alice")
	bob2 := open(t, srv, t.TempDir())
	must(t, bob2.SignIn(bob.AccountKey())) // does not see the group
	bob2.dropAll()
	g, err := alice.CreateGroup("G")
	must(t, err)
	key, err := alice.GroupKeyText(g)
	must(t, err)
	_, err = bob.JoinGroupKey(key)
	must(t, err)
	must(t, bob.SendText(g, "mine"))
	srv.DeleteBox(oldBoxID(bob))
	must(t, bob2.Sync())
	var nk []byte
	must(t, bob2.ChangeKey(RekeyOptions{Reason: RekeyRestore, NoOtherKey: true, SaveKey: savedKey(&nk)}))
	must(t, bob.Sync())
	must(t, bob.SignIn(nk))
	must(t, bob.DiscardOffer())
	_, err = bob.JoinGroupKey(key)
	must(t, err)
	must(t, bob.SendText(g, "mine too"))
	msgs, _ := bob.Messages(g)
	var own int
	for _, m := range msgs {
		if m.Warning != "" {
			t.Errorf("message %d: %s", m.Seq, m.Warning)
		}
		if m.Own && m.Msg.Type == proto.TypeText {
			own++
		}
	}
	must(t, alice.Sync())
	members := 0
	for _, m := range alice.GroupView(g).Members {
		if m.IsMember {
			members++
		}
	}
	if own != 2 || members != 2 {
		t.Errorf("%d own messages, %d members", own, members)
	}
}

// Keys of chats that no longer exist are not given out.
func TestKeysOfDeletedChats(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	_, err := alice.NewContact("Eve", proto.ViaText, "")
	must(t, err)
	k2 := alice.ChatList()[1].Key
	must(t, alice.Delete(k2))
	if text, err := alice.ChatKeyText(k2, ""); err == nil {
		t.Errorf("contact key prints the key of a deleted chat (%d bytes)", len(text))
	}
	g, err := alice.CreateGroup("G")
	must(t, err)
	must(t, alice.Delete(g))
	if _, err := alice.GroupKeyText(g); err == nil {
		t.Error("group key prints the key of a deleted group")
	}
	if err := alice.InviteToGroup(g, ka); err == nil {
		t.Error("group invite sent an invitation to a deleted group")
	}
}

// A command that writes for a refused server says so.
func TestRefusedServerIsNamed(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := open(t, srv, t.TempDir())
	must(t, bob.CreateAccount(farServer, testInvite, "Bob"))
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	bob.Close()
	must(t, alice.Delete(ka))
	bob = open(t, srv, bob.st.Home)
	must(t, bob.Sync())
	bob.Close()
	bob = open(t, srv, bob.st.Home)
	err := bob.SendText(kb, "are you there?")
	if err == nil && len(bob.warnings) == 0 {
		t.Errorf("send: no error and no warning; queued %v (the command prints: it waits for the next sync (see the warnings))", bob.Queued(kb))
	}
}

// farServer is another server's address.
const farServer = "wss://example.net/cNzjtF0QzwQ3n6k7Yb2xVq8WdR"

// A new device of Bob, whose account is elsewhere, reads the chats on
// Alice's server although one of them was deleted, whichever it is.
func TestNewDeviceWithADeletedChat(t *testing.T) {
	for dead := range 3 {
		srv := fakeserver.New(testInvite)
		alice := newClient(t, srv, "Alice")
		bob := open(t, srv, t.TempDir())
		must(t, bob.CreateAccount(farServer, testInvite, "Bob"))
		var keys []string
		for range 3 {
			ka, _ := connect(t, alice, bob, "Bob", "Alice")
			must(t, alice.SendText(ka, "hello"))
			keys = append(keys, ka)
		}
		slices.Sort(keys)
		must(t, alice.Delete(keys[dead]))
		bob2 := open(t, srv, t.TempDir())
		bob2.retryDelay = time.Millisecond
		must(t, bob2.SignIn(bob.AccountKey()))
		for i, k := range keys {
			msgs, _ := bob2.Messages(k)
			if (len(msgs) == 0) != (i == dead) {
				t.Errorf("chat %d of 3 deleted: chat %d has %d messages; warnings %q", dead+1, i+1, len(msgs), bob2.warnings)
			}
		}
	}
}

// A new key works although the only other chat on its server was deleted
// meanwhile.
func TestJoinAfterTheOnlyChatWasDeleted(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := open(t, srv, t.TempDir())
	must(t, bob.CreateAccount(farServer, testInvite, "Bob"))
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, bob.Close())
	must(t, alice.Delete(ka))
	keyA, err := alice.NewContact("Bob", proto.ViaText, "")
	must(t, err)
	bob = open(t, srv, bob.st.Home)
	nk, err := bob.AddContact(keyA, "", proto.ViaText, ReplaceAsk)
	must(t, err)
	must(t, bob.SendText(nk, "here again"))
	if bob.Queued(nk) || bob.Refused(testServer) {
		t.Errorf("queued %v, refused %v", bob.Queued(nk), bob.Refused(testServer))
	}
	must(t, bob.Sync())
	if bob.st.Chats[kb].Deleted == "" {
		t.Error("the deleted chat still counts as a chat of the server")
	}
}

// watchedDialer counts the connections to one address and can take that
// address, or the whole network, down.
type watchedDialer struct {
	wire.Dialer
	server string
	dials  int
	down   bool
	drops  int                    // connections to lose before hi
	lose   func(wire.DelReq) bool // lose the answer to this del
}

// losingConn loses its connection instead of answering some del.
type losingConn struct {
	wire.Conn
	lose func(wire.DelReq) bool
}

func (c *losingConn) Del(ctx context.Context, r wire.DelReq) error {
	err := c.Conn.Del(ctx, r)
	if c.lose(r) {
		c.Close()
		return wire.ErrLost
	}
	return err
}

func (d *watchedDialer) Dial(ctx context.Context, server string, wake chan<- struct{}) (wire.Conn, error) {
	if d.down {
		return nil, errors.New("network is unreachable")
	}
	c, err := d.Dialer.Dial(ctx, server, wake)
	if err != nil || server != d.server {
		return c, err
	}
	d.dials++
	if d.drops > 0 {
		d.drops--
		c.Close()
	}
	if d.lose != nil {
		return &losingConn{c, d.lose}, nil
	}
	return c, nil
}

// A new device that finds only deleted chats on a server tries them once,
// not with every command, and still takes a new key there.
func TestDeadServerIsRemembered(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := open(t, srv, t.TempDir())
	must(t, bob.CreateAccount(farServer, testInvite, "Bob"))
	for range 3 {
		ka, _ := connect(t, alice, bob, "Bob", "Alice")
		must(t, alice.Delete(ka))
	}
	bob2 := open(t, srv, t.TempDir())
	bob2.retryDelay = time.Millisecond
	d := &watchedDialer{Dialer: bob2.dialer, server: testServer}
	bob2.dialer = d
	must(t, bob2.SignIn(bob.AccountKey()))
	if d.dials != 3 || !bob2.Refused(testServer) {
		t.Errorf("signing in: %d connections, refused %v", d.dials, bob2.Refused(testServer))
	}
	must(t, bob2.Close())
	again := open(t, srv, bob2.st.Home)
	d.dials = 0
	again.dialer = d
	must(t, again.Sync())
	if d.dials != 0 {
		t.Errorf("the next command connected %d times", d.dials)
	}
	key, err := alice.NewContact("Bob", proto.ViaText, "")
	must(t, err)
	again.retryDelay = time.Millisecond
	k, err := again.AddContact(key, "Alice", proto.ViaText, ReplaceAsk)
	must(t, err)
	must(t, again.SendText(k, "here"))
	if again.Queued(k) || again.Refused(testServer) {
		t.Errorf("queued %v, refused %v", again.Queued(k), again.Refused(testServer))
	}
}

// A chat that another device adds is read, although its server refused the
// chats this device knew.
func TestChatAddedElsewhereOnARefusedServer(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := open(t, srv, t.TempDir())
	must(t, bob.CreateAccount(farServer, testInvite, "Bob"))
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.Delete(ka))
	bob2 := open(t, srv, t.TempDir())
	bob2.retryDelay = time.Millisecond
	must(t, bob2.SignIn(bob.AccountKey()))
	if !bob2.Refused(testServer) {
		t.Fatal("the server is not marked: nothing is tested")
	}
	ka, kb := connect(t, alice, bob, "Bob", "Alice again")
	must(t, alice.SendText(ka, "hello"))
	must(t, bob2.Sync())
	if got := texts(bob2, kb); len(got) != 1 {
		t.Errorf("the second device reads %q; refused %v", got, bob2.Refused(testServer))
	}
}

// One connection lost before hi, on a server with one chat, is no refusal.
func TestOneLostConnectionIsNoRefusal(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := open(t, srv, t.TempDir())
	must(t, bob.CreateAccount(farServer, testInvite, "Bob"))
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.SendText(ka, "hello"))
	bob2 := open(t, srv, t.TempDir())
	bob2.retryDelay = time.Millisecond
	bob2.dialer = &watchedDialer{Dialer: bob2.dialer, server: testServer, drops: 1}
	must(t, bob2.SignIn(bob.AccountKey()))
	if got := texts(bob2, kb); len(got) != 1 || bob2.Refused(testServer) {
		t.Errorf("the new device reads %q; refused %v", got, bob2.Refused(testServer))
	}
}

// A key entered with a mistake does not mark its server, whether the
// server accepted this device before or not.
func TestWrongKeyIsNotRemembered(t *testing.T) {
	for _, before := range []bool{false, true} {
		srv := fakeserver.New(testInvite)
		alice := newClient(t, srv, "Alice")
		bob := open(t, srv, t.TempDir())
		must(t, bob.CreateAccount(farServer, testInvite, "Bob"))
		if before {
			ka, _ := connect(t, alice, bob, "Bob", "Alice")
			must(t, alice.Delete(ka))
			must(t, bob.Sync())
			must(t, bob.Close())
			bob = open(t, srv, bob.st.Home)
		}
		bob.retryDelay = time.Millisecond
		wrong := (&proto.Key{Kind: proto.KindChat, Server: testServer, Secret: make([]byte, 32)}).Encode()
		if _, err := bob.AddContact(wrong, "", proto.ViaText, ReplaceAsk); !errors.Is(err, ErrRefused) {
			t.Errorf("used before %v: a wrong key: %v", before, err)
		}
		if bob.Refused(testServer) {
			t.Errorf("used before %v: the server of a wrong key is not contacted any more", before)
		}
	}
}

// Neither an unfinished deletion nor hiding a chat contacts a server that
// refuses every chat.
func TestRefusedServerIsLeftAlone(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := open(t, srv, t.TempDir())
	must(t, bob.CreateAccount(farServer, testInvite, "Bob"))
	var kas, kbs []string
	for range 3 {
		ka, kb := connect(t, alice, bob, "Bob", "Alice")
		kas, kbs = append(kas, ka), append(kbs, kb)
	}
	bob.dropAll()
	d := &watchedDialer{Dialer: bob.dialer, server: testServer, lose: func(wire.DelReq) bool { return true }}
	bob.dialer = d
	if err := bob.Delete(kbs[0]); err == nil || !bob.st.Chats[kbs[0]].Deleting {
		t.Fatalf("the deletion was not interrupted: %v", err)
	}
	must(t, bob.Close())
	for _, k := range kas {
		srv.DeleteBox(fcrypto.BoxKeys(alice.st.Chats[k].Secret).ID)
	}
	for i, act := range []func(c *client) error{
		func(c *client) error { return c.Sync() },
		func(c *client) error { return c.Sync() },
		func(c *client) error { return c.Hide(kbs[1]) },
	} {
		bob = open(t, srv, bob.st.Home)
		bob.retryDelay = time.Millisecond
		d.dials, d.lose = 0, nil
		bob.dialer = d
		must(t, act(bob))
		if !bob.Refused(testServer) || (d.dials > 0) != (i == 0) {
			t.Errorf("command %d: %d connections, refused %v", i, d.dials, bob.Refused(testServer))
		}
		if !slices.ContainsFunc(bob.warnings, func(w string) bool { return strings.Contains(w, "is not finished") }) {
			t.Errorf("command %d does not say that the deletion waits: %q", i, bob.warnings)
		}
		must(t, bob.Close())
	}
}

// A deletion that could not be recorded has not begun.
func TestDeleteOnAFullDisk(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, os.Mkdir(filepath.Join(alice.st.Home, "chats", ka+".json.tmp"), 0o700))
	if err := alice.Delete(ka); err == nil || strings.Contains(err.Error(), "interrupted") || alice.st.Chats[ka].Deleting {
		t.Errorf("delete: %v, begun %v", err, alice.st.Chats[ka].Deleting)
	}
	must(t, bob.Sync())
	if bob.st.Chats[kb].Deleted != "" {
		t.Error("the chat was deleted")
	}
}

// A deletion that could not start is not carried out by a later command.
func TestDeleteOfflineIsNotRecorded(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	alice.dropAll()
	d := &watchedDialer{Dialer: alice.dialer, down: true}
	alice.dialer = d
	if err := alice.Delete(ka); err == nil {
		t.Fatal("deleted with no network")
	}
	must(t, alice.Close())
	again := open(t, srv, alice.st.Home)
	must(t, again.SendText(ka, "let us keep this chat"))
	must(t, bob.Sync())
	if got := texts(bob, kb); len(got) != 1 || bob.st.Chats[kb].Deleted != "" {
		t.Errorf("Bob reads %q, deleted %q", got, bob.st.Chats[kb].Deleted)
	}
	must(t, again.Delete(ka))
	must(t, bob.Sync())
	if bob.st.Chats[kb].Deleted == "" {
		t.Error("a deletion with a network did nothing")
	}
}

// Files stored after the backup a server was restored from are kept: the
// head is far above them, as if they were there.
func TestDropLocalAfterRestore(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	sendFile(t, alice, ka, "a.txt", "aaa")
	box := filesKeys(alice.st.Chats[ka].Secret).ID
	backup := srv.Head(box)
	sendFile(t, alice, ka, "b.txt", "bbb")
	must(t, bob.Sync())
	path, err := bob.GetFile(kb, fileMsg(t, bob, kb, "b.txt"))
	must(t, err)
	srv.RestoreBackup(box, backup)
	sendFile(t, alice, ka, "c.txt", "ccc")
	must(t, bob.Sync())
	fresh, err := bob.GetFile(kb, fileMsg(t, bob, kb, "c.txt"))
	must(t, err)
	_, _, err = bob.DropLocalFiles(kb)
	must(t, err)
	if _, err := os.Stat(path); err != nil {
		t.Error("the only copy of b.txt was removed")
	}
	if _, err := os.Stat(fresh); err == nil {
		t.Error("c.txt, stored after the restore, was not freed")
	}
}

// A history kept while account.json cannot be written stays the chat's
// own, whose number no other history takes.
func TestKeptHistoryOutlivesAFailedSave(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	carol := newClient(t, srv, "Carol")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	kc, _ := connect(t, carol, bob, "Bob", "Carol")
	must(t, alice.SendText(ka, "precious"))
	must(t, carol.SendText(kc, "hi"))
	must(t, bob.Sync())
	must(t, alice.Delete(ka))
	block := filepath.Join(bob.st.Home, "account.json.tmp")
	must(t, os.Mkdir(block, 0o700))
	if err := bob.Sync(); err == nil {
		t.Error("a failed save was not reported")
	}
	must(t, os.Remove(block))
	bob = open(t, srv, bob.st.Home) // ended without another save
	must(t, carol.Delete(kc))
	must(t, bob.Sync())
	n := bob.st.Chats[kb].Archived
	h, err := bob.ImportedHistory(n)
	must(t, err)
	if h.Title != "Alice" || !slices.ContainsFunc(h.Messages, func(it HistoryItem) bool { return it.Text == "precious" }) {
		t.Errorf("history %d is %q", n, h.Title)
	}
	if len(bob.Imported()) != 2 {
		t.Errorf("%d histories kept", len(bob.Imported()))
	}
}

// Nothing stays queued for a chat that is gone: a message held for quota
// would otherwise bring this client back to the server with every command.
func TestNothingStaysQueuedForADeletedChat(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := open(t, srv, t.TempDir())
	must(t, bob.CreateAccount(farServer, testInvite, "Bob"))
	_, kb := connect(t, alice, bob, "Bob", "Alice")
	srv.RefusePut = func([32]byte) string { return "limit" }
	must(t, bob.SendText(kb, "held"))
	if !bob.Queued(kb) {
		t.Fatal("the message is not held: nothing is tested")
	}
	must(t, bob.Delete(kb))
	if n, _, _ := bob.Unsent(); n != 0 {
		t.Errorf("after the deletion: %d records queued", n)
	}
	srv.RefusePut = nil
	must(t, bob.Close())
	bob = open(t, srv, bob.st.Home)
	d := &watchedDialer{Dialer: bob.dialer, server: testServer}
	bob.dialer = d
	must(t, bob.Sync())
	if n, _, _ := bob.Unsent(); n != 0 || d.dials != 0 {
		t.Errorf("the next command: %d records queued, %d connections", n, d.dials)
	}

	// the same for a record that an earlier version kept
	if err := bob.queueMessage(kb, []byte("{}"), proto.TypeText, PurposeMsg); err != nil {
		t.Fatal(err)
	}
	must(t, bob.Sync())
	if n, _, _ := bob.Unsent(); n != 0 {
		t.Errorf("kept by an earlier version: %d records queued", n)
	}
}

// Leaving a group that its owner deleted only marks it: there is nobody to
// tell, and its server may hold nothing else of this user.
func TestLeavingADeletedGroupConnectsNowhere(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := open(t, srv, t.TempDir())
	must(t, bob.CreateAccount(farServer, testInvite, "Bob"))
	g, err := alice.CreateGroup("G")
	must(t, err)
	gk, err := alice.GroupKeyText(g)
	must(t, err)
	_, err = bob.JoinGroupKey(gk)
	must(t, err)
	must(t, alice.Delete(g))
	must(t, bob.Sync())
	if bob.st.Chats[g].Deleted == "" {
		t.Fatal("the group is not deleted for its member")
	}
	must(t, bob.Close())
	bob = open(t, srv, bob.st.Home)
	d := &watchedDialer{Dialer: bob.dialer, server: testServer}
	bob.dialer = d
	must(t, bob.LeaveGroup(g))
	if n, _, _ := bob.Unsent(); n != 0 || d.dials != 0 || !bob.entry(g).Left {
		t.Errorf("%d records queued, %d connections, left %v", n, d.dials, bob.entry(g).Left)
	}
}

// Names and titles that others chose are cut, and an address no server has
// is refused: what does not fit the account's one record would stop every
// later change of it.
func TestOthersCannotFillTheAccount(t *testing.T) {
	srv := fakeserver.New(testInvite)
	mallory := newClient(t, srv, "M")
	bob := newClient(t, srv, "Bob")
	must(t, mallory.change(Change{Op: OpName, Text: strings.Repeat("я", 400000)}))
	for range 2 {
		ka, kb := connect(t, mallory, bob, "Bob", "")
		if got := bob.Title(kb); got != strings.Repeat("я", maxTitle) {
			t.Errorf("the contact's title has %d bytes", len(got))
		}
		g, err := mallory.CreateGroup("G")
		must(t, err)
		en := mallory.entry(g)
		must(t, mallory.queueMessage(ka, proto.InviteJSON(randomID(), 1, mallory.myMe(ka),
			&proto.InviteMsg{Secret: en.Secret, Server: en.Server, Title: strings.Repeat("y", 600000)}), proto.TypeInvite, PurposeMsg))
		must(t, mallory.Sync())
		must(t, bob.Sync())
		_, err = bob.AcceptInvitation(g[:8], "")
		must(t, err)
		if got := bob.entry(g).Title; got != strings.Repeat("y", maxGroupTitle) {
			t.Errorf("the group's title has %d bytes", len(got))
		}
	}
	long := proto.Key{Kind: proto.KindChat, Server: "wss://example.org/" + strings.Repeat("a", 700000), Secret: fcrypto.Random(32)}
	if _, err := bob.AddContact(long.Encode(), "", proto.ViaText, ReplaceAsk); err == nil || !strings.Contains(err.Error(), "too long") {
		t.Errorf("an address of 700 kB: %v", err)
	}
	must(t, bob.SetName("Robert"))
	if bob.Blob().Name != "Robert" || bob.PendingChanges() != 0 {
		t.Errorf("the account is %q with %d changes waiting", bob.Blob().Name, bob.PendingChanges())
	}
}

// A refused file part waits as a refused message does: an hour, or until
// the next connection or command (draft, section "Sending a File").
func TestRefusedPartWaits(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, bob := newClient(t, srv, "Alice"), newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	box := filesKeys(alice.st.Chats[ka].Secret).ID
	puts, code := 0, "limit"
	partsTo(srv, box, func(n int) string { puts = n; return code })
	path, _ := patternFile(t, "a.bin", 10, 1)
	if err := alice.SendFile(ka, path); err == nil {
		t.Fatal("sent although refused")
	}
	if alice.warned("a.bin") {
		t.Error("what SendFile returns is also a warning")
	}
	ticks := func(want int, what string) {
		t.Helper()
		for range 5 { // listen does this every 5 s
			must(t, alice.Sync())
		}
		if puts != want {
			t.Errorf("%s: the part was sent %d times, want %d", what, puts, want)
		}
	}
	ticks(1, "within the hour")
	alice.now = func() time.Time { return time.Now().Add(61 * time.Minute) }
	ticks(2, "an hour later")
	if !alice.warned(`file "a.bin": `) {
		t.Error("the user is not told that the file still waits")
	}
	srv.Kill()
	time.Sleep(10 * time.Millisecond)
	ticks(3, "after a new connection")
	code = "invite"
	alice.Close()
	alice = open(t, srv, alice.st.Home)
	ticks(4, "the next command")
	code = ""
	alice.Close()
	alice = open(t, srv, alice.st.Home)
	must(t, alice.Sync())
	must(t, bob.Sync())
	received(t, bob, kb, "a.bin")
}
