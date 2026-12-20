package engine

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// twoServers is a dialer for two servers, one of which can be silent: it
// lets a connection wait, or takes it and never answers.
type twoServers struct {
	mine, other *fakeserver.Server
	silent      atomic.Int32  // 1: no connection, 2: no answer
	slow        time.Duration // how long other takes to connect
}

const otherServer = "wss://other.example/cNzjtF0QzwQ3n6k7Yb2xVq8WdR"

func (d *twoServers) Dial(ctx context.Context, server string, wake chan<- struct{}) (wire.Conn, error) {
	if server != otherServer {
		return d.mine.Dial(ctx, server, wake)
	}
	switch d.silent.Load() {
	case 1:
		<-ctx.Done()
		return nil, ctx.Err()
	case 2:
		c, err := d.other.Dial(ctx, server, wake)
		return muteConn{c}, err
	}
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(d.slow):
	}
	return d.other.Dial(ctx, server, wake)
}

type muteConn struct{ wire.Conn }

func (muteConn) Hi() *wire.Frame { return nil }
func (muteConn) Get(ctx context.Context, _ wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
	<-ctx.Done()
	return nil, nil, wire.ErrLost
}
func (muteConn) Put(ctx context.Context, _ wire.PutReq) (*wire.Frame, error) {
	<-ctx.Done()
	return nil, wire.ErrLost
}

// Only a leave waits for the server: no box is read there, and the first
// request that the silent server gets is a put.
func TestSilentServerLeftGroup(t *testing.T) {
	d := &twoServers{mine: fakeserver.New(testInvite), other: fakeserver.New(testInvite)}
	home := t.TempDir()
	now := time.Now()
	open := func(home string) *client {
		c := open(t, d.mine, home)
		c.dialer, c.answer, c.answerShort = d, 400*time.Millisecond, 40*time.Millisecond
		c.now = func() time.Time { return now }
		return c
	}
	alice, bob := open(home), open(t.TempDir())
	must(t, alice.CreateAccount(testServer, testInvite, "Alice"))
	must(t, bob.CreateAccount(otherServer, testInvite, "Bob"))
	g, err := bob.CreateGroup("Garden")
	must(t, err)
	key, err := bob.GroupKeyText(g)
	must(t, err)
	_, err = alice.JoinGroupKey(key)
	must(t, err)
	d.other.RefusePut = func([32]byte) string { return "limit" }
	must(t, alice.LeaveGroup(g))
	must(t, alice.Close())
	d.silent.Store(2)
	for i, max := range []time.Duration{2 * time.Second, 300 * time.Millisecond} {
		now = now.Add(silentFor / 2 * time.Duration(2-i))
		a := open(home)
		start := time.Now()
		must(t, a.Sync())
		if took := time.Since(start); took > max || !a.Queued(g) {
			t.Errorf("command %d: %v, the leave waits: %v", i, took, a.Queued(g))
		}
		if len(a.acct().Silent) != 1 {
			t.Errorf("command %d: the server does not count as silent", i)
		}
		must(t, a.Close())
	}
	d.silent.Store(0)
	d.other.RefusePut = nil
	now = now.Add(2 * time.Hour)
	a := open(home)
	must(t, a.Sync())
	must(t, bob.Sync())
	if a.Queued(g) || bob.GroupView(g).IsMember(a.entry(g).Me) {
		t.Errorf("the leave waits: %v; a member: %v", a.Queued(g), bob.GroupView(g).IsMember(a.entry(g).Me))
	}
}

// A server that was silent once and is slow now: a chat there can be
// joined, and what waits for the server goes out.
func TestJoinOnSlowServer(t *testing.T) {
	d := &twoServers{mine: fakeserver.New(testInvite), other: fakeserver.New(testInvite)}
	home := t.TempDir()
	open := func(home string) *client {
		c := open(t, d.mine, home)
		c.dialer, c.answer, c.answerShort = d, time.Second, 50*time.Millisecond
		return c
	}
	alice, bob := open(home), open(t.TempDir())
	must(t, alice.CreateAccount(testServer, testInvite, "Alice"))
	must(t, bob.CreateAccount(otherServer, testInvite, "Bob"))
	key, err := bob.NewContact("Alice", proto.ViaText, "")
	must(t, err)
	_, err = alice.AddContact(key, "Bob", proto.ViaText, ReplaceAsk)
	must(t, err)
	g, err := bob.CreateGroup("Garden")
	must(t, err)
	key, err = bob.GroupKeyText(g)
	must(t, err)
	must(t, alice.Close())
	d.silent.Store(1)
	alice = open(home)
	must(t, alice.Sync())
	if len(alice.acct().Silent) != 1 {
		t.Fatal("the server does not count as silent")
	}
	must(t, alice.Close())
	d.silent.Store(0)
	d.slow = 200 * time.Millisecond
	a := open(home)
	if _, err := a.JoinGroupKey(key); err != nil {
		t.Fatal(err)
	}
	if len(a.acct().Outbox) != 0 || len(a.acct().Silent) != 0 {
		t.Errorf("%d records wait, silent: %v", len(a.acct().Outbox), a.acct().Silent)
	}
}

// A contact's server that does not answer holds up one command for the
// whole time, the next ones for the short one, and is found again.
func TestSilentServer(t *testing.T) {
	for how, name := range map[int32]string{1: "no connection", 2: "no answer"} {
		t.Run(name, func(t *testing.T) {
			d := &twoServers{mine: fakeserver.New(testInvite), other: fakeserver.New(testInvite)}
			const long, short = 400 * time.Millisecond, 40 * time.Millisecond
			now := time.Now()
			open := func(home string) *client {
				c := open(t, d.mine, home)
				c.dialer, c.answer, c.answerShort = d, long, short
				c.now = func() time.Time { return now }
				return c
			}
			alice, bob := open(t.TempDir()), open(t.TempDir())
			must(t, alice.CreateAccount(testServer, testInvite, "Alice"))
			must(t, bob.CreateAccount(otherServer, testInvite, "Bob"))
			key, err := bob.NewContact("Alice", proto.ViaText, "")
			must(t, err)
			ka, err := alice.AddContact(key, "Bob", proto.ViaText, ReplaceAsk)
			must(t, err)
			home := alice.st.Home
			must(t, alice.Close())
			command := func() time.Duration {
				c := open(home)
				start := time.Now()
				must(t, c.Sync())
				took := time.Since(start)
				must(t, c.Close())
				return took
			}
			d.silent.Store(how)
			if took := command(); took < long {
				t.Errorf("the first command gave the server %v", took)
			}
			for range 2 { // the short wait does not prolong itself
				now = now.Add(silentFor / 3)
				if took := command(); took < short || took >= long {
					t.Errorf("a later command gave the server %v", took)
				}
			}
			now = now.Add(silentFor / 3)
			if took := command(); took < long {
				t.Errorf("after %v the server gets %v", silentFor, took)
			}
			c := open(home)
			start := time.Now()
			must(t, c.SyncRetry())
			if took := time.Since(start); took < long {
				t.Errorf("sync --retry gave the server %v", took)
			}
			if c.Refused(otherServer) {
				t.Error("a silent server counts as one that refuses")
			}
			must(t, c.Close())
			// it answers again
			d.silent.Store(0)
			c = open(home)
			must(t, c.SendText(ka, "are you there"))
			if c.Queued(ka) || len(c.acct().Silent) != 0 {
				t.Errorf("queued %v, silent %v", c.Queued(ka), c.acct().Silent)
			}
		})
	}
}

// A home moved with tar from a Mac holds a file "._<name>" for each file.
func TestAppleDoubleFiles(t *testing.T) {
	tr := makeTrio(t)
	home := tr.bob.st.Home
	must(t, tr.bob.Close())
	must(t, os.WriteFile(filepath.Join(home, "chats", "._"+tr.ba+".json"), []byte("\x00\x05\x16\x07"), 0o600))
	b := open(t, tr.srv, home)
	if len(b.st.Chats) != 3 {
		t.Errorf("%d chats", len(b.st.Chats))
	}
}

// The user leaves a group while a hello of theirs, of the join or with a
// new name, still waits or has reached the server unanswered: others do
// not see a member who has left. Joining again still works.
func TestLeaveWithHelloWaiting(t *testing.T) {
	for _, how := range []string{"join", "join, left elsewhere", "name", "name, left elsewhere"} {
		t.Run(how, func(t *testing.T) {
			tr := makeTrio(t)
			g, err := tr.alice.CreateGroup("Garden")
			must(t, err)
			must(t, tr.alice.InviteToGroup(g, tr.ab))
			box := fcrypto.BoxKeys(tr.alice.st.Chats[g].Secret).ID
			full := func(b [32]byte) string {
				if b == box {
					return "limit"
				}
				return ""
			}
			must(t, tr.bob.Sync())
			var id string
			for _, i := range tr.bob.Invitations() {
				if i.Title == "Garden" {
					id = i.ID
				}
			}
			join, elsewhere := strings.HasPrefix(how, "join"), strings.HasSuffix(how, "elsewhere")
			if join {
				tr.srv.RefusePut = full
			}
			_, err = tr.bob.AcceptInvitation(id, "")
			must(t, err)
			home := tr.bob.st.Home
			tr.srv.RefusePut = nil
			bob2 := open(t, tr.srv, t.TempDir())
			if elsewhere {
				if join {
					tr.srv.RefusePut = full
				}
				must(t, bob2.SignIn(tr.bob.AccountKey()))
			}
			tr.srv.RefusePut = full
			if !join {
				must(t, tr.bob.SetName("Robert"))
			}
			if elsewhere {
				must(t, tr.bob.Close())
				if !join {
					tr.srv.RefusePut = nil
				}
				must(t, bob2.LeaveGroup(g))
				tr.srv.RefusePut = full
				tr.bob = open(t, tr.srv, home)
				must(t, tr.bob.Sync())
			} else {
				must(t, tr.bob.LeaveGroup(g))
			}
			me := tr.bob.entry(g).Me
			must(t, tr.bob.Close())
			must(t, bob2.st.Save())
			tr.srv.RefusePut = nil
			again := func() *client {
				b := open(t, tr.srv, home)
				must(t, b.Sync())
				return b
			}
			b := again()
			if b.Queued(g) {
				t.Error("something still waits")
			}
			must(t, tr.alice.Sync())
			if tr.alice.GroupView(g).IsMember(me) {
				t.Error("who left is shown as a member")
			}
			_, err = b.AcceptInvitation(id, "")
			must(t, err)
			must(t, b.Close())
			must(t, again().Close())
			must(t, tr.alice.Sync())
			if !tr.alice.GroupView(g).IsMember(me) {
				t.Error("who joined again is not a member")
			}
		})
	}
}

// Joining again while the hello and the leave of before still wait.
func TestRejoinWithLeaveWaiting(t *testing.T) {
	tr := makeTrio(t)
	box := fcrypto.BoxKeys(tr.alice.st.Chats[tr.group].Secret).ID
	tr.srv.RefusePut = func(b [32]byte) string {
		if b == box {
			return "limit"
		}
		return ""
	}
	must(t, tr.bob.SetName("Robert"))
	must(t, tr.bob.LeaveGroup(tr.group))
	_, err := tr.bob.AcceptInvitation(tr.bob.Invitations()[0].ID, "")
	must(t, err)
	home, me := tr.bob.st.Home, tr.bob.entry(tr.group).Me
	must(t, tr.bob.Close())
	tr.srv.RefusePut = nil
	b := open(t, tr.srv, home)
	must(t, b.Sync())
	must(t, tr.alice.Sync())
	if v := tr.alice.GroupView(tr.group); !v.IsMember(me) {
		t.Error("who joined again is not a member")
	}
}

func TestKnownID(t *testing.T) {
	tr := makeTrio(t)
	inv := tr.bob.Invitations()[0].ID
	for id, want := range map[string]bool{
		tr.ba: true, tr.ba[:6]: true, tr.ba[:3]: false, inv: true, inv[:4]: true, "": false, "--all": false, tr.ba + "x": false,
	} {
		if got := tr.bob.KnownID(id); got != want {
			t.Errorf("KnownID(%q) = %v", id, got)
		}
	}
	if open(t, tr.srv, t.TempDir()).KnownID("abcdef") {
		t.Error("a home without an account knows an id")
	}
}
