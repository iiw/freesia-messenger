package engine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// twoDialer reaches two servers; the other one sends events of the
// test's choice.
type twoDialer struct {
	own, other *fakeserver.Server
	events     []wire.Event
}

type otherConn struct {
	wire.Conn
	d *twoDialer
}

func (d *twoDialer) Dial(ctx context.Context, s string, w chan<- struct{}) (wire.Conn, error) {
	if s == otherServer {
		c, err := d.other.Dial(ctx, s, w)
		return &otherConn{c, d}, err
	}
	return d.own.Dial(ctx, s, w)
}

func (c *otherConn) TakeEvents() []wire.Event {
	ev := append(c.Conn.TakeEvents(), c.d.events...)
	c.d.events = nil
	return ev
}

// withOtherServer gives c a contact whose direct chat is on another server.
func withOtherServer(t *testing.T, c *client, own *fakeserver.Server) *twoDialer {
	d := &twoDialer{own: own, other: fakeserver.New(testInvite)}
	st, err := LoadState(t.TempDir())
	must(t, err)
	mallory := &client{t: t, Engine: New(st, d)}
	must(t, mallory.CreateAccount(otherServer, testInvite, "Mallory"))
	key, err := mallory.NewContact("Victim", proto.ViaScan, "")
	must(t, err)
	must(t, c.Close())
	c.dialer = d
	_, err = c.AddContact(key, "Mallory", proto.ViaScan, ReplaceAsk)
	must(t, err)
	return d
}

func TestOnlyTheChatsOwnServerSpeaksForIt(t *testing.T) {
	srv := fakeserver.New(testInvite)
	victim, bob := newClient(t, srv, "Victim"), newClient(t, srv, "Bob")
	connect(t, victim, bob, "Bob", "Victim")
	group, err := victim.CreateGroup("Team") // the owner: their client deletes the files box of a deleted group
	must(t, err)
	gk, err := victim.GroupKeyText(group)
	must(t, err)
	_, err = bob.JoinGroupKey(gk)
	must(t, err)
	p := filepath.Join(t.TempDir(), "a.txt")
	must(t, os.WriteFile(p, []byte("for everybody"), 0o600))
	must(t, victim.SendFile(group, p))
	d := withOtherServer(t, victim, srv)
	must(t, victim.Sync())
	cs := victim.st.Chats[group]
	box, files := fcrypto.BoxKeys(cs.Secret).ID, filesKeys(cs.Secret).ID

	d.events = []wire.Event{
		{Kind: "rec", Rec: wire.Rec{Box: box, Seq: cs.Cursor + 1, TS: 1, Record: []byte("junk")}},
		{Kind: "gone", Box: box},
		{Kind: "gone", Box: victim.accountKeys().ID},
	}
	cursor := cs.Cursor
	victim.HandleEvents()
	if d.events != nil {
		t.Fatal("the events were not delivered")
	}
	if cs.Deleted != "" || cs.Cursor != cursor || victim.st.Account.Stopped != "" {
		t.Errorf("another server's events: deleted %q, cursor %d (was %d), account stopped %q", cs.Deleted, cs.Cursor, cursor, victim.st.Account.Stopped)
	}
	if !srv.Exists(files) {
		t.Error("the owner's client deleted everybody's files")
	}
	must(t, bob.SendText(group, "meet at eight"))
	must(t, victim.Sync())
	if got := texts(victim, group); !strings.Contains(strings.Join(got, "|"), "meet at eight") {
		t.Errorf("a message was lost: %q", got)
	}
}

// killDialer copies the home at the moment the server has stored a file
// message: what a process killed then leaves.
type killDialer struct {
	srv        *fakeserver.Server
	home, snap string
}

type killConn struct {
	wire.Conn
	d *killDialer
}

func (d *killDialer) Dial(ctx context.Context, s string, w chan<- struct{}) (wire.Conn, error) {
	c, err := d.srv.Dial(ctx, s, w)
	return &killConn{c, d}, err
}

func (c *killConn) Put(ctx context.Context, r wire.PutReq) (*wire.Frame, error) {
	f, err := c.Conn.Put(ctx, r)
	if c.d.snap != "" && len(r.Record) > 400 { // the file message: its name is long, the file is not
		err = errors.Join(err, os.CopyFS(c.d.snap, os.DirFS(c.d.home)))
		c.d.snap = ""
	}
	return f, err
}

func fileMessages(c *client, key string) int {
	msgs, _ := c.Messages(key)
	n := 0
	for _, m := range msgs {
		if m.Msg.Type == proto.TypeFile {
			n++
		}
	}
	return n
}

func TestFileSentOnceWhenKilledAtTheEnd(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, bob := newClient(t, srv, "Alice"), newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	p := filepath.Join(t.TempDir(), strings.Repeat("n", 200)+".txt")
	must(t, os.WriteFile(p, []byte("hello"), 0o600))
	snap := filepath.Join(t.TempDir(), "snap")
	d := &killDialer{srv: srv, home: alice.st.Home, snap: snap}
	must(t, alice.Close())
	alice.dialer = d
	must(t, alice.SendFile(ka, p))
	if d.snap != "" {
		t.Fatal("the moment after the file message was not met")
	}
	again := open(t, srv, snap)
	must(t, again.Sync())
	must(t, bob.Sync())
	if n := fileMessages(bob, kb); n != 1 {
		t.Errorf("the file arrived %d times", n)
	}
	if len(again.st.Account.Uploads) != 0 || len(again.st.Account.Outbox) != 0 {
		t.Error("something still waits to be sent")
	}
}

// When the state cannot be saved, the file message is not sent: the next
// command sends it, once.
func TestFileMessageWaitsWhenTheStateIsNotSaved(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes into every folder")
	}
	srv := fakeserver.New(testInvite)
	alice, bob := newClient(t, srv, "Alice"), newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	p := filepath.Join(t.TempDir(), "a.txt")
	must(t, os.WriteFile(p, []byte("hello"), 0o600))
	d := &fullDialer{srv: srv, home: alice.st.Home}
	must(t, alice.Close())
	alice.dialer = d
	d.armed = true
	err := alice.SendFile(ka, p)
	must(t, os.Chmod(alice.st.Home, 0o700))
	if err == nil {
		t.Error("the command reported success")
	}
	if n := len(alice.st.Account.Uploads); n != 1 {
		t.Fatalf("%d uploads wait", n)
	}
	must(t, bob.Sync())
	if n := fileMessages(bob, kb); n != 0 {
		t.Errorf("%d file messages were sent before the state was saved", n)
	}
	must(t, alice.Sync())
	must(t, bob.Sync())
	if n := fileMessages(bob, kb); n != 1 {
		t.Errorf("the file arrived %d times", n)
	}
}

// fullDialer makes the home read-only once a part of a file is stored.
type fullDialer struct {
	srv   *fakeserver.Server
	home  string
	armed bool
}

type fullConn struct {
	wire.Conn
	d *fullDialer
}

func (d *fullDialer) Dial(ctx context.Context, s string, w chan<- struct{}) (wire.Conn, error) {
	c, err := d.srv.Dial(ctx, s, w)
	return &fullConn{c, d}, err
}

func (c *fullConn) Put(ctx context.Context, r wire.PutReq) (*wire.Frame, error) {
	f, err := c.Conn.Put(ctx, r)
	if c.d.armed {
		c.d.armed = false
		err = errors.Join(err, os.Chmod(c.d.home, 0o500))
	}
	return f, err
}

// Thousands of members of one name cost neither memory nor the warning
// that counts.
func TestLookAlikesManyOfOneName(t *testing.T) {
	v := &GroupView{Members: map[string]*Member{}, Confirmed: map[string]bool{"c1": true, "c2": true}}
	titles := map[string]string{"c1": "Carol", "c2": "Dave"}
	for i := range 20000 {
		f := strconv.Itoa(i)
		v.Members[f] = &Member{Name: "carol", HasHello: true, IsMember: true, Bound: []string{"c2"}}
		v.Order = append(v.Order, f)
	}
	got := lookAlikes(v, titles)
	want := `names look alike: contact "Carol" and member "carol"`
	if len(got) != alikeShown+1 || !slices.Contains(got, want) || got[alikeShown] != `names look alike: more members like contact "Carol"` {
		t.Errorf("%d warnings: %q", len(got), got[:min(len(got), 8)])
	}
	delete(v.Confirmed, "c1") // one contact under 20000 ids: nothing to warn about, and not slow
	if got := lookAlikes(v, titles); len(got) != 0 {
		t.Errorf("%d warnings about one contact", len(got))
	}
}
