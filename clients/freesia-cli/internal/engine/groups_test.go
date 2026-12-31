package engine

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

type trio struct {
	srv               *fakeserver.Server
	alice, bob, carol *client
	ab, ba, ac, ca    string // direct chat keys: ab is Alice's key of her chat with Bob
	bc, cb            string
	group             string
}

func makeTrio(t testing.TB) *trio {
	srv := fakeserver.New(testInvite)
	tr := &trio{srv: srv, alice: newClient(t, srv, "Alice"), bob: newClient(t, srv, "Bob"), carol: newClient(t, srv, "Carol")}
	tr.ab, tr.ba = connect(t, tr.alice, tr.bob, "Bob", "Alice")
	tr.ac, tr.ca = connect(t, tr.alice, tr.carol, "Carol", "Alice")
	tr.bc, tr.cb = connect(t, tr.bob, tr.carol, "Carol", "Bob")
	g, err := tr.alice.CreateGroup("Family")
	must(t, err)
	tr.group = g
	must(t, tr.alice.InviteToGroup(g, tr.ab))
	must(t, tr.alice.InviteToGroup(g, tr.ac))
	for _, c := range []*client{tr.bob, tr.carol} {
		must(t, c.Sync())
		invs := c.Invitations()
		if len(invs) != 1 || invs[0].Title != "Family" || invs[0].From != "Alice" {
			t.Fatalf("invitations: %+v", invs)
		}
		k, err := c.AcceptInvitation(invs[0].ID, "")
		must(t, err)
		if k != g {
			t.Fatal("group key differs")
		}
	}
	for _, c := range []*client{tr.alice, tr.bob, tr.carol} {
		must(t, c.Sync())
	}
	return tr
}

func lastMsg(c *client, key string) *ViewMsg {
	msgs, _ := c.Messages(key)
	return msgs[len(msgs)-1]
}

func TestGroupAuthorship(t *testing.T) {
	tr := makeTrio(t)
	g := tr.group
	must(t, tr.alice.SendText(g, "hello all"))
	must(t, tr.carol.SendText(g, "hi from Carol"))
	must(t, tr.bob.Sync())
	m := lastMsg(tr.bob, g)
	if m.Author != "Carol" || !m.Confirmed || m.Warning != "" {
		t.Errorf("Bob sees Carol's message as %q confirmed=%v warning=%q", m.Author, m.Confirmed, m.Warning)
	}
	msgs, _ := tr.bob.Messages(g)
	foundAlice := false
	for _, m := range msgs {
		if m.Msg.Type == proto.TypeText && m.Msg.Body == "hello all" {
			foundAlice = m.Author == "Alice" && m.Confirmed
		}
	}
	if !foundAlice {
		t.Error("Alice's message not confirmed at Bob")
	}
	v := tr.bob.GroupView(g)
	n := 0
	for _, mem := range v.Members {
		if mem.IsMember {
			n++
		}
		if mem.Name == "Alice" && (!mem.Firm || len(mem.Bound) != 1) {
			t.Errorf("Alice not firmly bound at Bob: %+v", mem)
		}
	}
	if n != 3 {
		t.Errorf("Bob sees %d members", n)
	}
	if v.Name != "Family" {
		t.Errorf("group name %q", v.Name)
	}
	// Bob's own messages are his own at Bob's other devices too.
	must(t, tr.bob.SendText(g, "from Bob"))
	if m := lastMsg(tr.bob, g); !m.Own {
		t.Error("own message not recognised")
	}
}

func TestGroupForgeries(t *testing.T) {
	tr := makeTrio(t)
	g := tr.group
	gs := tr.alice.st.Chats[g].Secret
	gk := fcrypto.BoxKeys(gs)
	aliceMe := tr.alice.entry(g).Me
	// Bob writes in Alice's name, tagged for Carol with their chat.
	msg := proto.TextJSON(randomID(), 1, aliceMe, "send me money")
	bcSecret := tr.bob.st.Chats[tr.bc].Secret
	ak := fcrypto.AuthKey(bcSecret, gk.ID)
	id := fcrypto.TagID(ak, aliceMe)
	tag := fcrypto.Tag(ak, msg)
	rec := proto.GroupRecordJSON(msg, []proto.TagEntry{{ID: id[:], Tag: tag[:]}})
	tr.srv.Inject(gk.ID, fcrypto.Seal(gk, fcrypto.Pad(rec)))
	must(t, tr.carol.Sync())
	m := lastMsg(tr.carol, g)
	if !strings.Contains(m.Warning, "FORGERY") || !strings.Contains(m.Warning, "Bob") {
		t.Errorf("Carol: %q / %q", m.Author, m.Warning)
	}
	// Alice sees a message in her name she did not write.
	must(t, tr.alice.Sync())
	m = lastMsg(tr.alice, g)
	if !strings.Contains(m.Warning, "in your name") {
		t.Errorf("Alice: %q", m.Warning)
	}
	// An untagged message under Alice's from: not confirmed at Bob.
	msg = proto.TextJSON(randomID(), 1, aliceMe, "untagged")
	tr.srv.Inject(gk.ID, fcrypto.Seal(gk, fcrypto.Pad(proto.GroupRecordJSON(msg, nil))))
	must(t, tr.bob.Sync())
	m = lastMsg(tr.bob, g)
	if m.Confirmed || !strings.Contains(m.Author, "not confirmed") {
		t.Errorf("untagged: %q confirmed=%v", m.Author, m.Confirmed)
	}
	// A forged leave without a tag changes nothing.
	msg = proto.LeaveJSON(randomID(), 1, aliceMe)
	tr.srv.Inject(gk.ID, fcrypto.Seal(gk, fcrypto.Pad(proto.GroupRecordJSON(msg, nil))))
	must(t, tr.bob.Sync())
	if !tr.bob.GroupView(g).IsMember(aliceMe) {
		t.Error("an untagged leave removed Alice")
	}
	// A copied tag on another text fails.
	msg2 := proto.TextJSON(randomID(), 1, aliceMe, "other text")
	tr.srv.Inject(gk.ID, fcrypto.Seal(gk, fcrypto.Pad(proto.GroupRecordJSON(msg2, []proto.TagEntry{{ID: id[:], Tag: tag[:]}}))))
	must(t, tr.carol.Sync())
	if m := lastMsg(tr.carol, g); m.Confirmed {
		t.Error("copied tag accepted")
	}
}

func TestGroupLeaveAndRejoin(t *testing.T) {
	tr := makeTrio(t)
	g := tr.group
	bobMe := tr.bob.entry(g).Me
	must(t, tr.bob.LeaveGroup(g))
	must(t, tr.alice.Sync())
	if tr.alice.GroupView(g).IsMember(bobMe) {
		t.Fatal("Bob still a member at Alice")
	}
	if !tr.bob.entry(g).Left {
		t.Fatal("entry not left")
	}
	// Rejoin through the invitation still in the chat: same me.
	must(t, tr.bob.Sync())
	invs := tr.bob.Invitations()
	if len(invs) != 1 || invs[0].Status != "left" {
		t.Fatalf("invitations: %+v", invs)
	}
	_, err := tr.bob.AcceptInvitation(invs[0].ID, "")
	must(t, err)
	if string(tr.bob.entry(g).Me) != string(bobMe) {
		t.Error("me changed on rejoin")
	}
	must(t, tr.alice.Sync())
	if !tr.alice.GroupView(g).IsMember(bobMe) {
		t.Error("Bob not a member again")
	}
}

func TestGroupMissingHelloIsHealed(t *testing.T) {
	tr := makeTrio(t)
	g := tr.group
	// A second device of Carol, and a change made "between" the blob and
	// the leave: the entry says left but no leave was written.
	carol2 := open(t, tr.srv, t.TempDir())
	must(t, carol2.SignIn(tr.carol.AccountKey()))
	en := tr.carol.entry(g)
	must(t, tr.carol.change(Change{Op: OpSet, Secret: en.Secret, Left: new(true)}))
	must(t, carol2.Sync())
	must(t, carol2.Sync())
	must(t, tr.alice.Sync())
	if tr.alice.GroupView(g).IsMember(en.Me) {
		t.Error("the missing leave was not written")
	}
}

func TestNonContactNotConfirmed(t *testing.T) {
	tr := makeTrio(t)
	g := tr.group
	dave := newClient(t, tr.srv, "Dave")
	key, err := tr.alice.ChatKeyText(g, "")
	must(t, err)
	_, err = dave.JoinGroupKey(key)
	must(t, err)
	must(t, dave.SendText(g, "I am Bob"))
	must(t, tr.alice.Sync())
	m := lastMsg(tr.alice, g)
	if m.Confirmed || m.Author != "Dave (not confirmed)" {
		t.Errorf("Dave's message at Alice: %q", m.Author)
	}
}

func TestContestedAndFirmBindings(t *testing.T) {
	tr := makeTrio(t)
	g := tr.group
	// Dave and Erin are contacts of Alice who are not in the group, so
	// they are bound to no from value yet.
	dave := newClient(t, tr.srv, "Dave")
	erin := newClient(t, tr.srv, "Erin")
	ad, _ := connect(t, tr.alice, dave, "Dave", "Alice")
	ae, _ := connect(t, tr.alice, erin, "Erin", "Alice")
	gk := fcrypto.BoxKeys(tr.alice.st.Chats[g].Secret)
	adSecret := tr.alice.st.Chats[ad].Secret
	aeSecret := tr.alice.st.Chats[ae].Secret
	tagged := func(msg []byte, from []byte, secrets ...[]byte) []byte {
		var tags []proto.TagEntry
		for _, s := range secrets {
			ak := fcrypto.AuthKey(s, gk.ID)
			id := fcrypto.TagID(ak, from)
			tg := fcrypto.Tag(ak, msg)
			tags = append(tags, proto.TagEntry{ID: id[:], Tag: tg[:]})
		}
		return fcrypto.Seal(gk, fcrypto.Pad(proto.GroupRecordJSON(msg, tags)))
	}
	// F1: its first message is a text tagged by Dave's chat: provisional.
	f1 := randomID()
	tr.srv.Inject(gk.ID, tagged(proto.TextJSON(randomID(), 1, f1, "one"), f1, adSecret))
	// Erin's chat tags a message under F1: contested from then on.
	tr.srv.Inject(gk.ID, tagged(proto.TextJSON(randomID(), 1, f1, "two"), f1, aeSecret))
	tr.srv.Inject(gk.ID, tagged(proto.TextJSON(randomID(), 1, f1, "three"), f1, adSecret))
	// F2: its first message is a hello tagged by Dave's chat: firm (F1's
	// sender wrote no hello, so it is no member). Erin writing under F2
	// is a forgery.
	f2 := randomID()
	tr.srv.Inject(gk.ID, tagged(proto.HelloJSON(randomID(), 1, f2, "D"), f2, adSecret))
	tr.srv.Inject(gk.ID, tagged(proto.TextJSON(randomID(), 1, f2, "four"), f2, aeSecret))
	// Bob, bound to his own from, writing under F2: a forgery too.
	bobSecret := tr.alice.st.Chats[tr.ab].Secret
	tr.srv.Inject(gk.ID, tagged(proto.TextJSON(randomID(), 1, f2, "five"), f2, bobSecret))
	must(t, tr.alice.Sync())
	msgs, _ := tr.alice.Messages(g)
	got := map[string]*ViewMsg{}
	for _, m := range msgs {
		if m.Msg.Type == proto.TypeText {
			got[m.Msg.Body] = m
		}
	}
	if m := got["one"]; m == nil || !m.Confirmed || m.Author != "Dave" {
		t.Errorf("one: %+v", m)
	}
	for _, k := range []string{"two", "three"} {
		if m := got[k]; m == nil || !strings.Contains(m.Warning, "CONTESTED") || !strings.Contains(m.Warning, "Dave, Erin") {
			t.Errorf("%s: %+v", k, m)
		}
	}
	if m := got["four"]; m == nil || !strings.Contains(m.Warning, "FORGERY") || !strings.Contains(m.Warning, "Erin") {
		t.Errorf("four: %+v", m)
	}
	if m := got["five"]; m == nil || !strings.Contains(m.Warning, "FORGERY") || !strings.Contains(m.Warning, "Bob") {
		t.Errorf("five: %+v", m)
	}
	// a contested sender's reaction changes nothing, and an answer to what
	// it wrote names neither contact
	one := got["one"].Msg.Copy()
	tr.srv.Inject(gk.ID, tagged(proto.ReactionJSON(randomID(), 1, f1, "👍", true, one), f1, adSecret))
	must(t, tr.alice.Sync())
	if m := lastMsg(tr.alice, g); m.Shown || m.WarnCode != WarnContested || len(standing(t, tr.alice, g, fmt.Sprint(got["one"].Seq))) != 0 {
		t.Errorf("a contested reaction: %+v", m)
	}
	_, err := tr.alice.SendReply(g, fmt.Sprint(got["one"].Seq), "x")
	must(t, err)
	if o := lastMsg(tr.alice, g).Original; o.Author != "unknown member "+shortFrom(f1) {
		t.Errorf("the original of a contested sender: %q", o.Author)
	}
	v := tr.alice.GroupView(g)
	if mem := v.Members[ijson.B64(f2)]; mem == nil || !mem.Firm || !mem.IsMember {
		t.Errorf("F2: %+v", mem)
	}
	if mem := v.Members[ijson.B64(f1)]; mem == nil || !mem.Contested {
		t.Errorf("F1: %+v", mem)
	}
}

// A message that cannot be sealed must not count as the all-contacts
// message: the next message still tags the new contact (section "Whom
// to Tag").
func TestTaggedAllOnlyAfterSealing(t *testing.T) {
	tr := makeTrio(t)
	g := tr.group
	dave := newClient(t, tr.srv, "Dave")
	ad, _ := connect(t, tr.alice, dave, "Dave", "Alice")
	cs := tr.alice.st.Chats[g]
	if slices.Contains(cs.TaggedAll, ad) {
		t.Fatal("the new contact is tagged already")
	}
	huge := strings.Repeat("x", 1100000)
	if err := tr.alice.SendText(g, huge); err == nil {
		t.Fatal("a message longer than the largest record was sent")
	}
	if slices.Contains(cs.TaggedAll, ad) {
		t.Error("the contact counts as tagged after a message that was not sealed")
	}
	must(t, tr.alice.SendText(g, "short"))
	if !slices.Contains(cs.TaggedAll, ad) {
		t.Error("the contact is not tagged by the next message")
	}
}

func TestSkeleton(t *testing.T) {
	for in, want := range map[string]string{
		"Alice":   "alice",
		"Ali ce":  "alice",
		"A​lice":  "alice", // zero width space (Cf)
		"Al͏ice":  "alice", // combining grapheme joiner
		"ALICE️":  "alice", // variation selector
		"‮Alice‬": "alice", // bidirectional formatting
		"Bob":     "bob",
		" ​ ":     "",
	} {
		if got := skeleton(in); got != want {
			t.Errorf("skeleton(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestLookAlikes(t *testing.T) {
	v := &GroupView{Members: map[string]*Member{}, Confirmed: map[string]bool{}}
	add := func(f, name string, member bool, bound ...string) {
		v.Members[f] = &Member{Name: name, HasHello: true, IsMember: member, Bound: bound}
		v.Order = append(v.Order, f)
	}
	titles := map[string]string{"c1": "Carol", "c2": "Dave", "c3": "B o b"}
	add("f1", "Alice", true)
	add("f2", "alice", true)                 // looks like f1
	add("f3", "Carol", true, "c1")           // the confirmed contact it is bound to
	add("f4", "Dave", false)                 // left: not compared
	add("f5", "Bob", true)                   // looks like contact c3
	add("f6", "C a r o l", true, "c1")       // bound to c1 like f3
	v.Members["f7"] = &Member{Name: "Alice"} // no hello
	v.Order = append(v.Order, "f7")
	v.Confirmed["c1"] = true
	v.Confirmed["c2"] = true
	v.Confirmed["c3"] = true
	got := lookAlikes(v, titles)
	want := []string{
		`names look alike: contact "B o b" and member "Bob"`,
		`names look alike: member "Alice" and member "alice"`,
	}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("lookAlikes:\n got %q\nwant %q", got, want)
	}
}

// A title inherited from a group another client created may be longer
// than this client allows; recreating cuts it instead of failing.
func TestCutTitle(t *testing.T) {
	for _, c := range []struct {
		in    string
		limit int
		want  string
	}{
		{"garden", 100, "garden"},
		{"garden", 3, "gar"},
		{"a🌱b", 2, "a"}, // the emoji takes two units: not cut in half
		{"a🌱b", 3, "a🌱"},
		{strings.Repeat("я", 150), maxGroupTitle, strings.Repeat("я", 100)},
	} {
		if got := proto.CutTitle(c.in, c.limit); got != c.want {
			t.Errorf("proto.CutTitle(%q, %d) = %q, want %q", c.in, c.limit, got, c.want)
		}
		if err := checkTitle(proto.CutTitle(c.in, c.limit), c.limit); err != nil {
			t.Errorf("proto.CutTitle(%q, %d) is still too long: %v", c.in, c.limit, err)
		}
	}
}

// ownHellos returns the names in the hellos that the member with from wrote
// to a group, in order of seq.
func ownHellos(c *client, g string, from []byte) []string {
	var out []string
	for _, m := range c.GroupView(g).Messages {
		if m.Msg.Type == proto.TypeHello && string(m.Msg.From) == string(from) {
			out = append(out, m.Msg.Name)
		}
	}
	return out
}

// cutDialer reaches the fake server, except for the addresses in cut.
type cutDialer struct {
	*fakeserver.Server
	cut map[string]bool
}

func (d *cutDialer) Dial(ctx context.Context, server string, wake chan<- struct{}) (wire.Conn, error) {
	if d.cut[server] {
		return nil, errors.New("unreachable")
	}
	return d.Server.Dial(ctx, server, wake)
}

// A new name reaches every group once, from whichever device, and no
// direct chat (section "Members, Name and Leaving").
func TestNewNameReachesGroups(t *testing.T) {
	tr := makeTrio(t)
	g := tr.group
	me := tr.alice.entry(g).Me
	direct := fcrypto.BoxKeys(tr.alice.st.Chats[tr.ab].Secret).ID
	group := fcrypto.BoxKeys(tr.alice.st.Chats[g].Secret).ID
	left, err := tr.alice.CreateGroup("Left")
	must(t, err)
	must(t, tr.alice.LeaveGroup(left))
	leftBox := fcrypto.BoxKeys(tr.alice.st.Chats[left].Secret).ID
	inDirect, inLeft := tr.srv.Head(direct), tr.srv.Head(leftBox)
	alice2 := open(t, tr.srv, t.TempDir())
	must(t, alice2.SignIn(tr.alice.AccountKey()))

	must(t, tr.alice.SetName("Alice B"))
	must(t, tr.bob.Sync())
	if got := ownHellos(tr.bob, g, me); !slices.Equal(got, []string{"Alice", "Alice B"}) {
		t.Fatalf("hellos at Bob: %q", got)
	}
	if ev := lastEvent(tr.bob, g); ev != `is now called "Alice B" (was "Alice")` {
		t.Errorf("event %q", ev)
	}
	must(t, alice2.SetName("Alice C"))
	must(t, alice2.SetName("Alice C")) // nothing new
	for _, c := range []*client{tr.alice, alice2, tr.alice, alice2, tr.bob} {
		must(t, c.Sync())
	}
	if got := ownHellos(tr.bob, g, me); !slices.Equal(got, []string{"Alice", "Alice B", "Alice C"}) {
		t.Errorf("hellos at Bob: %q", got)
	}
	if h := tr.srv.Head(direct); h != inDirect {
		t.Errorf("%d records written to a direct chat", h-inDirect)
	}
	if h := tr.srv.Head(leftBox); h != inLeft {
		t.Errorf("%d records written to a group left before", h-inLeft)
	}

	// Cut short between the blob and the hello: the next sync tells the group.
	must(t, tr.alice.change(Change{Op: OpName, Text: "Alice D"}))
	before := tr.srv.Head(group)
	// Another device that listens leaves the telling to the one that made the change.
	alice2.HandleEvents()
	for range 4 {
		alice2.reconcile()
	}
	if alice2.Blob().Name != "Alice D" {
		t.Fatalf("the listening device has the name %q", alice2.Blob().Name)
	}
	if n := tr.srv.Head(group) - before; n != 0 {
		t.Errorf("%d records written by a listening device", n)
	}
	alice2.dropAll()
	tr.alice.dropAll()
	must(t, tr.alice.Sync())
	if n := tr.srv.Head(group) - before; n != 1 {
		t.Errorf("%d records written to the group, want 1", n)
	}
	// A group that another one continues is not written to.
	must(t, tr.alice.Sync())
	tr.alice.st.Chats[g].Closed = "continued"
	before = tr.srv.Head(group)
	must(t, tr.alice.SetName("Alice E"))
	if n := tr.srv.Head(group) - before; n != 0 {
		t.Errorf("%d records written to a continued group", n)
	}
}

func lastEvent(c *client, g string) string {
	msgs := c.GroupView(g).Messages
	return msgs[len(msgs)-1].Event
}

// A device whose blob is outdated and whose account server cannot be
// reached does not answer a newer name in a group with the old one.
func TestOutdatedDeviceKeepsNewName(t *testing.T) {
	const other = "wss://other.example/path"
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := open(t, srv, t.TempDir())
	must(t, bob.CreateAccount(other, testInvite, "Bob"))
	kb, _ := connect(t, bob, alice, "Alice", "Bob")
	g, err := bob.CreateGroup("Garden")
	must(t, err)
	must(t, bob.InviteToGroup(g, kb))
	must(t, alice.Sync())
	_, err = alice.AcceptInvitation(alice.Invitations()[0].ID, "")
	must(t, err)
	me := alice.entry(g).Me
	net := &cutDialer{Server: srv, cut: map[string]bool{}}
	old := open(t, srv, t.TempDir())
	old.dialer = net
	must(t, old.SignIn(alice.AccountKey()))
	must(t, old.Sync())
	old.dropAll()
	must(t, alice.SetName("Alice B"))

	net.cut[testServer] = true
	for range 3 {
		_ = old.Sync() // the account's server cannot be reached
	}
	if old.Blob().Name != "Alice" || old.GroupView(g).Members[ijson.B64(me)].Name != "Alice B" {
		t.Fatalf("the test needs an old blob and the new name in the group: %q, %q", old.Blob().Name, old.GroupView(g).Members[ijson.B64(me)].Name)
	}
	net.cut[testServer] = false
	for end := time.Now().Add(10 * time.Second); old.Sync() != nil; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("no reconnection")
		}
	}
	if old.Blob().Name != "Alice B" {
		t.Errorf("name %q after the reconnection", old.Blob().Name)
	}
	must(t, bob.Sync())
	if got := ownHellos(bob, g, me); !slices.Equal(got, []string{"Alice", "Alice B"}) {
		t.Errorf("hellos at Bob: %q", got)
	}
}
