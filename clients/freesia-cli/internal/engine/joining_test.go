package engine

import (
	"context"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

// Joining a group again while the leave still waits writes a hello after
// it: without one the user would be no member, and a new name of the group
// would change nothing.
func TestJoinWhileLeaveWaits(t *testing.T) {
	for name, before := range map[string]func(e *client, g string, key []byte){
		"leave": func(e *client, g string, key []byte) { must(t, e.LeaveGroup(g)) },
		"hello, leave": func(e *client, g string, key []byte) {
			must(t, e.SetName("Caroline"))
			must(t, e.LeaveGroup(g))
		},
		"leave, hello, leave": func(e *client, g string, key []byte) {
			must(t, e.LeaveGroup(g))
			_, err := e.JoinGroupKey(key)
			must(t, err)
			must(t, e.LeaveGroup(g))
		},
	} {
		t.Run(name, func(t *testing.T) { joinWhileLeaveWaits(t, before) })
	}
}

func joinWhileLeaveWaits(t *testing.T, before func(e *client, g string, key []byte)) {
	tr := makeTrio(t)
	g := tr.group
	box := fcrypto.BoxKeys(tr.alice.st.Chats[g].Secret).ID
	refuse := true
	tr.srv.RefusePut = func(b [32]byte) string {
		if refuse && b == box {
			return "limit"
		}
		return ""
	}
	en := tr.carol.entry(g)
	key := (&proto.Key{Kind: proto.KindGroup, Server: en.Server, Secret: en.Secret}).Encode()
	before(tr.carol, g, key)
	_, err := tr.carol.JoinGroupKey(key)
	must(t, err)
	waiting := len(tr.carol.acct().Outbox)
	_, err = tr.carol.JoinGroupKey(key)
	must(t, err)
	if n := len(tr.carol.acct().Outbox); n != waiting {
		t.Errorf("joining twice queues %d records more", n-waiting)
	}
	must(t, tr.carol.RenameGroup(g, "Renamed"))
	refuse = false
	tr.carol.retryHeld(func(*OutItem) bool { return true })
	must(t, tr.carol.Sync())
	must(t, tr.bob.Sync())
	if title := tr.bob.Title(g); title != "Renamed" || !tr.bob.GroupView(g).IsMember(en.Me) {
		t.Errorf("Bob sees the title %q; Carol is a member: %v", title, tr.bob.GroupView(g).IsMember(en.Me))
	}
	// and leaving again after that is final
	refuse = true
	must(t, tr.carol.LeaveGroup(g))
	_, err = tr.carol.JoinGroupKey(key)
	must(t, err)
	must(t, tr.carol.LeaveGroup(g))
	refuse = false
	tr.carol.retryHeld(func(*OutItem) bool { return true })
	must(t, tr.carol.Sync())
	must(t, tr.bob.Sync())
	if tr.bob.GroupView(g).IsMember(en.Me) {
		t.Error("Carol left and is still a member")
	}
}

// Joining a chat that was deleted on a device that never read it says that
// the chat is gone, not that anything of it is kept.
func TestJoinDeletedChat(t *testing.T) {
	srv, alice, _, _, _ := pair(t)
	key, err := alice.NewContact("Carol", proto.ViaText, "")
	must(t, err)
	k, err := proto.ParseKey(key)
	must(t, err)
	ka := ChatKey(k.Secret)
	must(t, alice.Delete(ka))
	carol := newClient(t, srv, "Carol")
	if _, err := carol.AddContact(key, "", proto.ViaText, ReplaceAsk); err == nil || carol.warned("stays in the home") || carol.st.Chats[ka] != nil {
		t.Errorf("joined: %v, %q, %v", err, carol.warnings, carol.st.Chats[ka])
	}
}

// A title with a line break is found as the list shows it.
func TestResolveShownTitle(t *testing.T) {
	_, alice, _, ka, _ := pair(t)
	must(t, alice.RenameContact(ka, "Line\ntwo\tthree"))
	for _, arg := range []string{"Line\ntwo\tthree", "Line two three"} {
		if key, err := alice.Resolve(arg); err != nil || key != ka {
			t.Errorf("%q: %q, %v", arg, key, err)
		}
	}
}

// So is a member's name.
func TestResolveShownMember(t *testing.T) {
	tr := makeTrio(t)
	from := randomID()
	inject(tr.srv, tr.alice.st.Chats[tr.group].Secret, proto.HelloJSON(randomID(), 1, from, "Line\ntwo"), true)
	must(t, tr.alice.Sync())
	if f, err := tr.alice.resolveMember(tr.alice.GroupView(tr.group), "Line two"); err != nil || f != ijson.B64(from) {
		t.Errorf("%q, %v", f, err)
	}
}

// A join cut off while the history was read leaves a chat without an
// entry: listen must not take its messages for read.
func TestListenAfterCutJoin(t *testing.T) {
	srv, alice, bob, ka, _ := pair(t)
	g, err := alice.CreateGroup("G")
	must(t, err)
	for i := range 150 {
		inject(srv, alice.st.Chats[g].Secret, proto.TextJSON(randomID(), uint64(i), alice.entry(g).Me, "m"), true)
	}
	must(t, alice.InviteToGroup(g, ka))
	must(t, bob.Sync())
	srv.GetsBeforeDrop = 2 // the second part of the history is cut off
	bob.AcceptInvitation(bob.Invitations()[0].ID, "")
	if cs := bob.st.Chats[g]; cs == nil || cs.Cursor == 0 || bob.entry(g) != nil {
		t.Fatal("the join was not cut off")
	}
	must(t, bob.Close())
	bob = open(t, srv, bob.st.Home)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	must(t, bob.Listen(ctx, func(key string, m *ViewMsg) error {
		if key == g {
			t.Errorf("printed #%d of a chat that is not joined", m.Seq)
		}
		return nil
	}, func(string, string) {}))
	// a deletion found now does not end in "no messages"
	bob.warnings = nil
	bob.chatGone(g, "the chat was deleted on the server")
	if cs := bob.st.Chats[g]; cs.Archived != 0 || bob.warned("no messages to keep") || !bob.warned("cannot be shown") {
		t.Errorf("a deleted chat without an entry: %d, %q", cs.Archived, bob.warnings)
	}
	bob.st.Chats[g].Deleted = ""
	_, err = bob.AcceptInvitation(bob.Invitations()[0].ID, "")
	must(t, err)
	if n := bob.unread(g); n != 150 {
		t.Errorf("%d of 150 messages are unread", n)
	}
}
