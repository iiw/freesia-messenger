package engine

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// dyingDialer kills the program at a put: it copies the home as it is then
// and cuts the network, so that nothing done afterwards counts.
type dyingDialer struct {
	srv        *fakeserver.Server
	home, snap string
	puts       int // until the end; 0: it is over
	stored     bool
}

type dyingConn struct {
	wire.Conn
	d *dyingDialer
}

var errDead = errors.New("the program was killed")

func (d *dyingDialer) Dial(ctx context.Context, s string, w chan<- struct{}) (wire.Conn, error) {
	if d.puts == 0 {
		return nil, errDead
	}
	c, err := d.srv.Dial(ctx, s, w)
	return &dyingConn{c, d}, err
}

func (c *dyingConn) Put(ctx context.Context, r wire.PutReq) (*wire.Frame, error) {
	if c.d.puts--; c.d.puts > 0 {
		return c.Conn.Put(ctx, r)
	}
	if c.d.stored {
		c.Conn.Put(ctx, r)
	}
	err := os.CopyFS(c.d.snap, os.DirFS(c.d.home))
	c.d.puts = 0
	c.Close()
	return nil, errors.Join(wire.ErrLost, err)
}

func (c *dyingConn) Get(ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
	if c.d.puts == 0 {
		return nil, nil, wire.ErrLost
	}
	return c.Conn.Get(ctx, r)
}

func (c *dyingConn) Del(ctx context.Context, r wire.DelReq) error {
	if c.d.puts == 0 {
		return wire.ErrLost
	}
	return c.Conn.Del(ctx, r)
}

// die runs do in c and kills the program at its put number n, before or
// after the server has stored it. It returns the program started again from
// what was saved, or nil if do needs fewer puts.
func die(t *testing.T, srv *fakeserver.Server, c *client, n int, stored bool, do func()) *client {
	must(t, c.Close())
	d := &dyingDialer{srv: srv, home: c.st.Home, snap: t.TempDir(), puts: n, stored: stored}
	c.dialer, c.Warn = d, func(string) {}
	do()
	if d.puts > 0 {
		return nil
	}
	again := open(t, srv, d.snap)
	again.Warn = func(string) {}
	must(t, again.Sync())
	must(t, again.Sync())
	return again
}

// A program killed while it recreates a group finishes that at the next
// start: the old group, where the excluded member still reads, is closed,
// and the others are invited once.
func TestRecreateKilledAnywhere(t *testing.T) {
	for _, stored := range []bool{false, true} {
		for n := 1; ; n++ {
			tr := makeTrio(t)
			carol := ""
			for f, m := range tr.alice.GroupView(tr.group).Members {
				if m.Name == "Carol" {
					carol = f[:8]
				}
			}
			alice := die(t, tr.srv, tr.alice, n, stored, func() { tr.alice.RecreateGroup(tr.group, []string{carol}, "", "") })
			if alice == nil {
				if n < 6 {
					t.Fatalf("only %d puts: nothing tested", n)
				}
				break
			}
			must(t, tr.bob.Sync())
			must(t, tr.carol.Sync())
			invs := tr.bob.Invitations()
			made := 0
			for _, en := range alice.Blob().Entries() {
				if en.Kind == proto.EntryGroup {
					made++
				}
			}
			if made != 2 || alice.ContinuedBy(tr.group) == "" || len(alice.acct().Continues) != 0 {
				t.Errorf("put %d (stored %v): %d groups, closed %q, left to do %d", n, stored, made, alice.ContinuedBy(tr.group), len(alice.acct().Continues))
			}
			if len(invs) != 2 || invs[1].Replaces == nil || len(invs[1].Exclude) != 1 || len(tr.carol.Invitations()) != 1 {
				t.Errorf("put %d (stored %v): Bob has %d invitations, Carol %d", n, stored, len(invs), len(tr.carol.Invitations()))
			}
		}
	}
}

// The same for the acceptance of an invitation that continues a group:
// once the user is in the new group, the old one is closed.
func TestAcceptKilledAnywhere(t *testing.T) {
	for _, stored := range []bool{false, true} {
		for n := 1; ; n++ {
			tr := makeTrio(t)
			res, err := tr.alice.RecreateGroup(tr.group, nil, "", "")
			must(t, err)
			must(t, tr.bob.Sync())
			bob := die(t, tr.srv, tr.bob, n, stored, func() { tr.bob.AcceptInvitation(res.Group[:8], "") })
			if bob == nil {
				if n < 3 {
					t.Fatalf("only %d puts: nothing tested", n)
				}
				break
			}
			if joined, closed := bob.entry(res.Group) != nil, bob.ContinuedBy(tr.group) != ""; joined != closed || len(bob.acct().Continues) != 0 {
				t.Errorf("put %d (stored %v): joined %v, the old group closed %v", n, stored, joined, closed)
			}
		}
	}
}

// A creation that waits for space is finished with everything that belongs
// to the recreation, and dropped with it.
func TestRecreateThatWaits(t *testing.T) {
	for _, cancel := range []bool{false, true} {
		tr := makeTrio(t)
		tr.alice.Warn = func(string) {}
		tr.srv.SetBoxLimit(testInvite, 0)
		_, err := tr.alice.RecreateGroup(tr.group, nil, "", "")
		if err == nil || !strings.Contains(Advice(err), "cancel") || len(tr.alice.acct().Creates) != 1 {
			t.Fatalf("%v (%s)", err, Advice(err))
		}
		if tr.alice.ContinuedBy(tr.group) != "" {
			t.Error("the old group is closed while there is no new one")
		}
		if cancel {
			must(t, tr.alice.CancelCreate(ChatKey(tr.alice.acct().Creates[0].Secret)))
		}
		tr.srv.SetBoxLimit(testInvite, 1000)
		tr.alice.retryHeld(func(*OutItem) bool { return true })
		must(t, tr.alice.Sync())
		must(t, tr.bob.Sync())
		if closed := tr.alice.ContinuedBy(tr.group) != ""; closed == cancel || len(tr.alice.acct().Continues) != 0 {
			t.Errorf("cancelled %v: the old group closed %v", cancel, closed)
		}
		if got := len(tr.bob.Invitations()); got == 2 == cancel {
			t.Errorf("cancelled %v: Bob has %d invitations", cancel, got)
		}
	}
}

// Whoever knows a group's key can invite to it in place of any group of the
// user, which accepting closes: the user is asked which invitation is meant.
func TestInvitationsThatCloseAGroup(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, bob, mallory := newClient(t, srv, "Alice"), newClient(t, srv, "Bob"), newClient(t, srv, "Mallory")
	ab, _ := connect(t, alice, bob, "Bob", "Alice")
	mb, _ := connect(t, mallory, bob, "Bob", "Mallory")
	family, err := bob.CreateGroup("Family")
	must(t, err)
	g, err := alice.CreateGroup("Chess")
	must(t, err)
	send := func(replaces []byte) {
		t.Helper()
		must(t, mallory.queueMessage(mb, proto.InviteJSON(randomID(), 1, mallory.entry(mb).Me,
			&proto.InviteMsg{Secret: alice.st.Chats[g].Secret, Server: testServer, Title: "Chess", Replaces: replaces}), proto.TypeInvite, PurposeMsg))
		must(t, mallory.Sync())
	}
	closes := boxID(bob.st.Chats[family].Secret)

	must(t, alice.InviteToGroup(g, ab))
	send(boxID(alice.st.Chats[g].Secret)) // in place of itself: means nothing
	must(t, bob.Sync())
	if inv, err := bob.findInvitation(g[:8], ""); err != nil || inv.Replaces != nil {
		t.Fatalf("%+v, %v", inv, err)
	}
	// one that arrives while the user accepts what they have seen
	send(closes)
	if _, err := bob.AcceptInvitation(g[:8], "Mallory"); err == nil || bob.entry(g) != nil || bob.ContinuedBy(family) != "" {
		t.Fatalf("accepted an invitation the user has not seen: %v", err)
	}
	_, err = bob.AcceptInvitation(g[:8], "")
	if err == nil || !strings.Contains(err.Error(), `closes your group "Family"`) || !strings.Contains(Advice(err), "--from") || bob.entry(g) != nil {
		t.Fatalf("%v (%s)", err, Advice(err))
	}
	_, err = bob.AcceptInvitation(g[:8], "Alice")
	must(t, err)
	if by := bob.ContinuedBy(family); by != "" {
		t.Errorf("Family is %s", by)
	}
	// what the user chooses knowingly is done, and said
	var warned []string
	bob.Warn = func(w string) { warned = append(warned, w) }
	_, err = bob.AcceptInvitation(g[:8], "Mallory")
	must(t, err)
	if bob.ContinuedBy(family) == "" || !strings.Contains(strings.Join(warned, "\n"), `"Family"`) {
		t.Errorf("closed %q, warnings %q", bob.ContinuedBy(family), warned)
	}
}
