package engine

// What a command tells the user is what happened: a message that will not
// be sent is an error, one that waits is not, and a failed create or
// signin leaves the home usable.

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// offDialer reaches no server while off is set.
type offDialer struct {
	*fakeserver.Server
	off bool
}

func (d *offDialer) Dial(ctx context.Context, server string, wake chan<- struct{}) (wire.Conn, error) {
	if d.off {
		return nil, errors.New("no route to host")
	}
	return d.Server.Dial(ctx, server, wake)
}

func TestSendToAChatDeletedMeanwhileFails(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	kc, kd := connect(t, alice, bob, "Bob 2", "Alice 2")
	alice.dropAll()
	must(t, bob.Delete(kb))
	if err := alice.SendText(ka, "anyone?"); err == nil || !strings.Contains(err.Error(), "deleted") {
		t.Errorf("a message to a deleted chat: %v", err)
	}
	alice.dropAll()
	must(t, bob.Delete(kd))
	path, _ := patternFile(t, "a.bin", 10, 1)
	if err := alice.SendFile(kc, path); err == nil {
		t.Error("a file to a deleted chat was sent")
	}
	if alice.Queued(ka) || alice.Queued(kc) || len(alice.acct().Uploads) > 0 {
		t.Error("something is still queued")
	}
}

// A recreated group names the contact as not
// invited. Without a connection an invitation waits.
func TestInvitationsTellWhatHappened(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	carol := newClient(t, srv, "Carol")
	ab, ba := connect(t, alice, bob, "Bob", "Alice")
	ac, _ := connect(t, alice, carol, "Carol", "Alice")
	group, err := alice.CreateGroup("Team")
	must(t, err)
	for _, c := range []string{ab, ac} {
		must(t, alice.InviteToGroup(group, c))
	}
	for _, e := range []*client{bob, carol} {
		must(t, e.Sync())
		_, err := e.AcceptInvitation(e.Invitations()[0].ID, "")
		must(t, err)
	}
	must(t, alice.Sync())
	alice.dropAll()
	must(t, bob.Delete(ba))

	res, err := alice.RecreateGroup(group, nil, "", "")
	must(t, err)
	if len(res.Invited) != 1 || res.Invited[0].Title != "Carol" || res.Invited[0].Waiting {
		t.Errorf("invited %+v", res.Invited)
	}
	if len(res.Skipped) != 1 || !strings.Contains(res.Skipped[0], "Bob") || !strings.Contains(res.Skipped[0], "deleted") {
		t.Errorf("not invited: %q", res.Skipped)
	}

	other, err := alice.CreateGroup("Other")
	must(t, err)
	alice.dropAll()
	alice.dialer = &offDialer{Server: srv, off: true}
	must(t, alice.InviteToGroup(other, ac))
	if !alice.Queued(ac) {
		t.Error("an invitation made without a connection does not wait")
	}
	if err := alice.RenameGroup(other, "Else"); err != nil || !alice.Queued(other) {
		t.Errorf("renaming without a connection: %v", err)
	}
}

func TestInviteToADeletedChatFails(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	group, err := alice.CreateGroup("Team")
	must(t, err)
	alice.dropAll()
	must(t, bob.Delete(kb))
	if err := alice.InviteToGroup(group, ka); err == nil || !strings.Contains(err.Error(), "deleted") {
		t.Errorf("an invitation through a deleted chat: %v", err)
	}
}

func TestSendRefusedByTheServerFails(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	path, _ := patternFile(t, "a.bin", 10, 1)
	messages := fcrypto.BoxKeys(alice.st.Chats[ka].Secret).ID
	for _, box := range [][32]byte{messages, filesKeys(alice.st.Chats[ka].Secret).ID} {
		srv.RefusePut = func(id [32]byte) string {
			if id == box {
				return "toolarge"
			}
			return ""
		}
		if err := alice.SendFile(ka, path); err == nil || !strings.Contains(err.Error(), "toolarge") {
			t.Errorf("a refused file: %v", err)
		}
		if box == messages {
			if err := alice.SendText(ka, "x"); err == nil || !strings.Contains(err.Error(), "toolarge") {
				t.Errorf("a refused message: %v", err)
			}
		}
	}
}

// moreConn says after every get that more follows, and sends nothing.
type moreConn struct{ wire.Conn }

func (c moreConn) Get(ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
	_, f, err := c.Conn.Get(ctx, r)
	if f != nil {
		f.More = true
	}
	return nil, f, err
}

type moreDialer struct{ *fakeserver.Server }

func (d moreDialer) Dial(ctx context.Context, server string, wake chan<- struct{}) (wire.Conn, error) {
	c, err := d.Server.Dial(ctx, server, wake)
	return moreConn{c}, err
}

func TestServerThatPromisesMoreForever(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	alice.Close()
	alice = open(t, srv, alice.st.Home)
	alice.dialer = moreDialer{srv}
	done := make(chan error, 1)
	go func() { done <- alice.Sync() }()
	select {
	case err := <-done:
		if !errors.Is(err, errEmptyAnswer) {
			t.Errorf("sync: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the sync never ends")
	}
}

func TestSignOutLeavesNoCopyOfTheState(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	home := alice.st.Home
	must(t, os.WriteFile(filepath.Join(home, "account.json.tmp"), []byte("a save cut short"), 0o600))
	must(t, alice.SignOut())
	for _, f := range []string{"account.json", "account.json.tmp"} {
		if _, err := os.Stat(filepath.Join(home, f)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s: %v", f, err)
		}
	}
}

// With the account's server out of reach the message waits: that is no
// error, since the user would send it again.
func TestSendOfflineIsQueuedOnce(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	alice.Close()
	alice = open(t, srv, alice.st.Home)
	d := &offDialer{Server: srv, off: true}
	alice.dialer = d
	if err := alice.SendText(ka, "later"); err != nil {
		t.Fatalf("a queued message is reported as an error: %v", err)
	}
	if !alice.Queued(ka) || !alice.warned("no route to host") {
		t.Error("the user is not told that the message waits")
	}
	// the queue is on disk at once, before anything is sent
	if st, err := LoadState(alice.st.Home); err != nil || len(st.Account.Outbox) != 1 {
		t.Errorf("the queued message is not on disk: %v", err)
	}
	path, _ := patternFile(t, "a.bin", 10, 1)
	if err := alice.SendFile(ka, path); err == nil || !strings.Contains(Explain(err), "do not send it again") {
		t.Errorf("a file that waits: %v", err)
	}
	alice.Close()
	alice = open(t, srv, alice.st.Home)
	must(t, alice.Sync())
	must(t, bob.Sync())
	if got := texts(bob, kb); !slices.Equal(got, []string{"Alice: later"}) {
		t.Errorf("Bob sees %q", got)
	}
	received(t, bob, kb, "a.bin")
}

// A file edited while its upload waits is not sent with the hash it had.
func TestFileEditedWhileQueued(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	path := filepath.Join(t.TempDir(), "note.txt")
	must(t, os.WriteFile(path, []byte("first"), 0o600))
	fb := filesKeys(alice.st.Chats[ka].Secret).ID
	srv.RefusePut = func(id [32]byte) string {
		if id == fb {
			return "limit"
		}
		return ""
	}
	if err := alice.SendFile(ka, path); err == nil {
		t.Fatal("sent without room")
	}
	srv.RefusePut = nil
	must(t, os.WriteFile(path, []byte("other"), 0o600))
	alice.Close()
	alice = open(t, srv, alice.st.Home) // the next command
	must(t, alice.Sync())
	if !alice.warned("the file changed") || len(alice.acct().Uploads) > 0 {
		t.Error("the edited file is not reported")
	}
	must(t, bob.Sync())
	msgs, _ := bob.Messages(kb)
	for _, m := range msgs {
		if m.Msg.File != nil {
			t.Error("a file that nobody can download was announced")
		}
	}
}

// Listen prints what was not read before, and marks nothing as read that
// it did not print.
func TestListenPrintsUnreadMessages(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.SendText(ka, "read"))
	must(t, bob.Sync())
	bob.MarkRead(kb)
	must(t, alice.SendText(ka, "unread"))
	must(t, bob.SendText(kb, "my own")) // syncs: "unread" is on the device now
	bob.Close()
	bob = open(t, srv, bob.st.Home)
	must(t, alice.SendText(ka, "while away"))
	var got []string
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	must(t, bob.Listen(ctx, func(_ string, m *ViewMsg) error {
		if m.Msg.Type != proto.TypeText {
			return nil
		}
		got = append(got, m.Msg.Body)
		switch m.Msg.Body {
		case "while away":
			must(t, alice.SendText(ka, "live"))
		case "live":
			cancel()
		}
		return nil
	}, func(string, string) {}))
	if !slices.Equal(got, []string{"unread", "while away", "live"}) {
		t.Errorf("printed %q", got)
	}
	if cs := bob.st.Chats[kb]; cs.ReadUpTo != cs.Cursor {
		t.Error("what was printed is not read")
	}
	// what could not be printed stays unread, and ends the listening
	must(t, alice.SendText(ka, "to a full disk"))
	full := errors.New("no space")
	if err := bob.Listen(ctx, func(string, *ViewMsg) error { return full }, func(string, string) {}); !errors.Is(err, full) {
		t.Errorf("listen ended with %v", err)
	}
	if bob.unread(kb) != 1 {
		t.Errorf("%d unread after a failed print", bob.unread(kb))
	}
}

func TestFailedCreateOrSignInCanBeRepeated(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	const typo = "00000-00000-00000-00000"
	c := open(t, srv, t.TempDir())
	if err := c.CreateAccount(testServer, typo, "Carol"); err == nil {
		t.Fatal("created with an unknown code")
	}
	c.Close()
	c = open(t, srv, c.st.Home)
	must(t, c.CreateAccount(testServer, testInvite, "Carol"))
	if c.Blob().Name != "Carol" {
		t.Error("no account")
	}
	if err := c.CreateAccount(testServer, testInvite, "Carol"); err == nil {
		t.Error("an account in use was replaced")
	}

	wrong := proto.Key{Kind: proto.KindAccount, Server: testServer, Secret: fcrypto.Random(64)}
	c = open(t, srv, t.TempDir())
	if err := c.SignIn(wrong.Encode()); err == nil {
		t.Fatal("signed in to nothing")
	}
	c.Close()
	c = open(t, srv, c.st.Home)
	must(t, c.SignIn(alice.AccountKey()))
	if c.Blob().Name != "Alice" {
		t.Error("not Alice's account")
	}
}

// A create whose answer was lost is repeated as the same account.
func TestCreateRepeatedAfterALostAnswer(t *testing.T) {
	srv := fakeserver.New(testInvite)
	c := open(t, srv, t.TempDir())
	srv.DropOK = 1
	if err := c.CreateAccount(testServer, testInvite, "Carol"); err == nil {
		t.Fatal("the answer was not lost")
	}
	key := c.AccountKey()
	c.Close()
	c = open(t, srv, c.st.Home)
	must(t, c.CreateAccount(testServer, testInvite, "Carol"))
	if string(c.AccountKey()) != string(key) {
		t.Error("a second account was made")
	}
}

// Messages that arrived before the chat was deleted are kept, also when
// the answer to a message of one's own tells of the deletion.
func TestLastMessagesBeforeDeletion(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, bob := newClient(t, srv, "Alice"), newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	withHook(bob, srv, fcrypto.BoxKeys(bob.st.Chats[kb].Secret).ID, func() {
		must(t, alice.SendText(ka, "last words"))
		must(t, alice.Delete(ka))
	})
	if err := bob.SendText(kb, "too late"); err == nil {
		t.Fatal("sent to a deleted chat")
	}
	if got := texts(bob, kb); !slices.Equal(got, []string{"Alice: last words"}) {
		t.Errorf("Bob keeps %q", got)
	}
}

// listen says when a lost connection is back, once (review 12: only the
// loss was said, and the user could not tell that messages flowed again).
func TestListenSaysWhenItIsBack(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.SendText(ka, "before"))
	var mu sync.Mutex
	var said []string
	bob.Warn = func(w string) { mu.Lock(); said = append(said, w); mu.Unlock() }
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	must(t, bob.Listen(ctx, func(_ string, m *ViewMsg) error {
		switch m.Msg.Body {
		case "before":
			srv.Kill()
			go func() {
				time.Sleep(2 * time.Second)
				if err := alice.SendText(ka, "after"); err != nil {
					t.Error(err)
				}
			}()
		case "after":
			cancel()
		}
		return nil
	}, func(string, string) {}))
	mu.Lock()
	defer mu.Unlock()
	lostAt, backAt := -1, -1
	for i, w := range said {
		if strings.Contains(w, "lost; reconnecting") && lostAt < 0 {
			lostAt = i
		}
		if strings.Contains(w, "again") {
			if backAt >= 0 {
				t.Errorf("said twice that it is back: %q", said)
			}
			backAt = i
		}
	}
	if lostAt < 0 || backAt < lostAt {
		t.Errorf("said %q, want a loss, then once that it is back", said)
	}
}
