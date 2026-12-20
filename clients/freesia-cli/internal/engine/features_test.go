package engine

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

func TestGroupRecreationWithExclude(t *testing.T) {
	tr := makeTrio(t)
	g := tr.group
	// Dave is Bob's contact only, and a member of the group.
	dave := newClient(t, tr.srv, "Dave")
	bd, db := connect(t, tr.bob, dave, "Dave", "Bob")
	key, err := tr.alice.ChatKeyText(g, "")
	must(t, err)
	_, err = dave.JoinGroupKey(key)
	must(t, err)
	must(t, tr.carol.SendText(g, "Carol was here"))
	must(t, tr.alice.Sync())
	carolMe := ijson.B64(tr.carol.entry(g).Me)

	res, err := tr.alice.RecreateGroup(g, []string{carolMe[:6]}, "", "")
	must(t, err)
	if len(res.Invited) != 1 || res.Invited[0].Title != "Bob" || res.Invited[0].Waiting {
		t.Errorf("invited %+v", res.Invited)
	}
	if len(res.Skipped) != 1 || !strings.Contains(res.Skipped[0], "Dave") {
		t.Errorf("skipped %q", res.Skipped)
	}
	ng := res.Group
	if tr.alice.st.Chats[g].Closed == "" {
		t.Error("the old group is not closed at Alice")
	}
	newSecret := ijson.B64(tr.alice.entry(ng).Secret)
	for _, r := range tr.alice.st.Chats[g].Records {
		if strings.Contains(r.Text, newSecret) {
			t.Fatal("the new secret was written to the old group")
		}
	}

	// Bob sees the continuation with the excluded member by name.
	must(t, tr.bob.Sync())
	var inv *Invitation
	for _, x := range tr.bob.Invitations() {
		if x.Replaces != nil {
			x := x
			inv = &x
		}
	}
	if inv == nil {
		t.Fatal("Bob got no continuation")
	}
	oldTitle, belongs, excluded := tr.bob.InvitationContext(inv)
	if !belongs || oldTitle != "Family" || len(excluded) != 1 || !strings.Contains(excluded[0], "Carol") {
		t.Errorf("context: %q %v %q", oldTitle, belongs, excluded)
	}
	_, err = tr.bob.AcceptInvitation(inv.ID, "")
	must(t, err)
	if tr.bob.st.Chats[g].Closed == "" {
		t.Error("the old group is not closed at Bob")
	}
	// Bob may forward it to Dave, not to Carol (excluded) or Alice.
	_, targets, err := tr.bob.ForwardTargets(inv.ID)
	must(t, err)
	if len(targets) != 1 || targets[0].Key != bd {
		t.Fatalf("forward targets: %+v", targets)
	}
	sent, err := tr.bob.ForwardInvitation(inv.ID, nil)
	must(t, err)
	if len(sent) != 1 || sent[0].Title != "Dave" || sent[0].Waiting {
		t.Errorf("forwarded to %+v", sent)
	}
	must(t, dave.Sync())
	var dinv *Invitation
	for _, x := range dave.Invitations() {
		if x.Replaces != nil {
			x := x
			dinv = &x
		}
	}
	if dinv == nil || dinv.Chat != db || len(dinv.Exclude) != 1 || ijson.B64(dinv.Exclude[0]) != carolMe {
		t.Fatalf("Dave's invitation: %+v", dinv)
	}
	_, err = dave.AcceptInvitation(dinv.ID, "")
	must(t, err)
	// Nobody left to forward to at Dave: Bob joined already.
	if _, targets, err := dave.ForwardTargets(dinv.ID); err != nil || len(targets) != 0 {
		t.Errorf("Dave's targets: %+v %v", targets, err)
	}

	must(t, tr.alice.Sync())
	v := tr.alice.GroupView(ng)
	n := 0
	for _, m := range v.Members {
		if m.IsMember {
			n++
		}
	}
	if n != 3 {
		t.Errorf("members of the new group at Alice: %d", n)
	}
	// Carol got nothing and still sees the old group open.
	must(t, tr.carol.Sync())
	for _, x := range tr.carol.Invitations() {
		if x.Replaces != nil {
			t.Error("Carol got the continuation")
		}
	}
	if tr.carol.st.Chats[g].Closed != "" {
		t.Error("the old group is closed at Carol")
	}
}

func TestUnreadIgnoresHelloAndLeave(t *testing.T) {
	tr := makeTrio(t)
	g := tr.group
	if n := tr.bob.unread(g); n != 0 {
		t.Fatalf("unread after joins: %d", n)
	}
	must(t, tr.carol.LeaveGroup(g))
	must(t, tr.bob.Sync())
	if n := tr.bob.unread(g); n != 0 {
		t.Fatalf("unread after a leave: %d", n)
	}
	// A hello judged a forgery is shown with a warning but not counted.
	gk := fcrypto.BoxKeys(tr.alice.st.Chats[g].Secret)
	aliceMe := tr.alice.entry(g).Me
	msg := proto.HelloJSON(randomID(), 1, aliceMe, "Mallory")
	ak := fcrypto.AuthKey(tr.carol.st.Chats[tr.cb].Secret, gk.ID)
	id := fcrypto.TagID(ak, aliceMe)
	tag := fcrypto.Tag(ak, msg)
	tr.srv.Inject(gk.ID, fcrypto.Seal(gk, fcrypto.Pad(proto.GroupRecordJSON(msg, []proto.TagEntry{{ID: id[:], Tag: tag[:]}}))))
	must(t, tr.bob.Sync())
	if m := lastMsg(tr.bob, g); !strings.Contains(m.Warning, "FORGERY") {
		t.Fatalf("not a forgery: %+v", m)
	}
	if n := tr.bob.unread(g); n != 0 {
		t.Fatalf("unread after a forged hello: %d", n)
	}
	must(t, tr.alice.SendText(g, "news"))
	must(t, tr.bob.Sync())
	if n := tr.bob.unread(g); n != 1 {
		t.Errorf("unread after a text: %d", n)
	}
	// In a direct chat the other side's hello does not count either.
	if n := tr.bob.unread(tr.bc); n != 0 {
		t.Errorf("unread in the direct chat: %d", n)
	}
}

func TestCancelCreationRefusedForQuota(t *testing.T) {
	srv := fakeserver.New(testInvite, codeA)
	// The account box and one more box: the files box of a new chat is
	// refused.
	srv.SetBoxLimit(codeA, 2)
	alice := open(t, srv, t.TempDir())
	must(t, alice.CreateAccount(testServer, codeA, "Alice"))
	_, err := alice.NewContact("Bob", proto.ViaText, "")
	if err == nil || !strings.Contains(Explain(err), "cancel") {
		t.Fatalf("refused creation: %v", err)
	}
	if !alice.warned("out of space for your invite code") {
		t.Error("the user was not told")
	}
	list := alice.ChatList()
	if len(list) != 1 || !list[0].Creating || list[0].Held != "quota" {
		t.Fatalf("list %+v", list)
	}
	key := list[0].Key
	secret := alice.acct().Creates[0].Secret
	mk := fcrypto.BoxKeys(secret)
	if !srv.Exists(mk.ID) {
		t.Fatal("the messages box was not created")
	}
	must(t, alice.CancelCreate(key))
	if srv.Exists(mk.ID) || srv.Exists(filesKeys(secret).ID) {
		t.Error("a box of the creation remains")
	}
	if len(alice.acct().Creates) != 0 || len(alice.acct().Outbox) != 0 || len(alice.ChatList()) != 0 || alice.st.Chats[key] != nil {
		t.Error("the creation was not dropped")
	}
	must(t, alice.Sync())
	if srv.Exists(mk.ID) {
		t.Error("sync created the box again")
	}
}

// A server that closes every connection before hi stops the account; once
// it is well again, sync --retry takes the account back.
func TestRetryAfterRefusal(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	srv.RefuseFirst(true)
	srv.Kill()
	_ = alice.Sync()
	if alice.acct().Stopped != stoppedRefused || !alice.Refused(testServer) {
		t.Fatalf("after the refusal: stopped %q, refused %v", alice.acct().Stopped, alice.Refused(testServer))
	}
	if alice.KeyDead() {
		t.Error("a server's refusal makes the key count as dead")
	}
	if !alice.warned("sync --retry") {
		t.Error("the warning does not name sync --retry")
	}
	srv.RefuseFirst(false)
	must(t, alice.Sync())
	if alice.acct().Stopped == "" {
		t.Fatal("a plain sync took the account back")
	}
	must(t, alice.SyncRetry())
	if alice.acct().Stopped != "" || alice.Refused(testServer) {
		t.Fatalf("after sync --retry: stopped %q, refused %v", alice.acct().Stopped, alice.Refused(testServer))
	}
	must(t, alice.SendText(ka, "back"))
	must(t, alice.Sync())
	must(t, bob.Sync())
	if got := texts(bob, kb); len(got) == 0 || got[len(got)-1] != "Alice: back" {
		t.Errorf("Bob reads %v", got)
	}
}

// Any member renames a group with a meta; the title limit, a direct
// chat, a group left and a group continued by another are refused.
func TestRenameGroup(t *testing.T) {
	tr := makeTrio(t)
	g := tr.group
	must(t, tr.bob.RenameGroup(g, "  Kin  "))
	for _, c := range []*client{tr.alice, tr.bob, tr.carol} {
		must(t, c.Sync())
		if got := c.Title(g); got != "Kin" {
			t.Errorf("title %q", got)
		}
	}
	if m := lastMsg(tr.alice, g); m.Msg.Type != proto.TypeMeta || m.Event != `renamed the group to "Kin"` || !m.Confirmed {
		t.Errorf("Alice sees %+v", m)
	}
	// The blob keeps the name from the key: a meta does not rewrite it.
	if en := tr.alice.entry(g); en.Title != "Family" {
		t.Errorf("the entry's title became %q", en.Title)
	}
	refused := func(c *client, key, title, why string) {
		t.Helper()
		puts := tr.srv.Puts
		err := c.RenameGroup(key, title)
		if err == nil || !strings.Contains(Explain(err), why) {
			t.Errorf("rename to %q: %v", title, err)
		}
		if tr.srv.Puts != puts {
			t.Errorf("a refused rename to %q wrote a record", title)
		}
	}
	refused(tr.bob, g, "", "empty")
	refused(tr.bob, g, "   ", "empty")
	refused(tr.bob, g, strings.Repeat("я", maxGroupTitle+1), "too long")
	must(t, tr.bob.RenameGroup(g, strings.Repeat("я", maxGroupTitle)))
	refused(tr.bob, tr.ba, "Alice", "only a group")
	must(t, tr.carol.LeaveGroup(g))
	refused(tr.carol, g, "Mine", "left")
	tr.alice.st.Chats[g].Closed = "continued by the group \"Kin 2\""
	refused(tr.alice, g, "Old", "continues")
}

// Declining an invitation is local: every invitation to that group is
// no longer listed and cannot be accepted; a new one is listed again.
func TestDeclineInvitation(t *testing.T) {
	tr := makeTrio(t)
	club, err := tr.alice.CreateGroup("Club")
	must(t, err)
	must(t, tr.alice.InviteToGroup(club, tr.ab))
	must(t, tr.alice.InviteToGroup(club, tr.ab))
	must(t, tr.bob.Sync())
	pending := func() []Invitation {
		var out []Invitation
		for _, inv := range tr.bob.Invitations() {
			if inv.Status != "member" {
				out = append(out, inv)
			}
		}
		return out
	}
	invs := pending()
	if len(invs) != 2 || invs[0].ID != invs[1].ID {
		t.Fatalf("invitations %+v", invs)
	}
	if _, _, err := tr.bob.DeclineInvitation("nothing"); err == nil {
		t.Error("declined an unknown invitation")
	}
	family := ChatKey(tr.bob.entry(tr.group).Secret)[:8]
	if _, _, err := tr.bob.DeclineInvitation(family); err == nil || !strings.Contains(err.Error(), "member") {
		t.Errorf("declined a group joined: %v", err)
	}
	puts := tr.srv.Puts
	n, title, err := tr.bob.DeclineInvitation(invs[0].ID)
	must(t, err)
	if n != 2 || title != "Club" {
		t.Errorf("declined %d %q", n, title)
	}
	if tr.srv.Puts != puts {
		t.Error("declining wrote to a box")
	}
	if left := pending(); len(left) != 0 {
		t.Errorf("still listed: %+v", left)
	}
	if _, err := tr.bob.AcceptInvitation(invs[0].ID, ""); err == nil {
		t.Error("a declined invitation was accepted")
	}
	// Kept in this home.
	again := open(t, tr.srv, tr.bob.st.Home)
	for _, inv := range again.Invitations() {
		if inv.Status != "member" {
			t.Errorf("listed after reloading: %+v", inv)
		}
	}
	must(t, tr.alice.InviteToGroup(club, tr.ab))
	must(t, tr.bob.Sync())
	if invs := pending(); len(invs) != 1 {
		t.Errorf("a new invitation: %+v", invs)
	}
}

// Search finds texts and file names on this device, case folded, in
// every chat or in one, in order of the server's time.
func TestSearch(t *testing.T) {
	tr := makeTrio(t)
	must(t, tr.alice.SendText(tr.ab, "Привет, Bob"))
	must(t, tr.bob.Sync())
	must(t, tr.bob.SendText(tr.ba, "hello there"))
	path := filepath.Join(t.TempDir(), "Report-HELLO.pdf")
	must(t, os.WriteFile(path, []byte("%PDF"), 0o600))
	must(t, tr.bob.SendFile(tr.ba, path))
	must(t, tr.carol.SendText(tr.group, "Hello, family"))
	must(t, tr.alice.Sync())
	hits := func(q, chat string) []string {
		res, err := tr.alice.Search(q, chat)
		must(t, err)
		var out []string
		for _, h := range res {
			s := h.Chat[:6] + " " + h.Msg.Author + ": " + h.Msg.Msg.Body
			if h.Msg.Msg.File != nil {
				s += h.Msg.Msg.File.Name
			}
			out = append(out, s)
		}
		return out
	}
	got := hits("HeLLo", "")
	want := []string{tr.ab[:6] + " Bob: hello there", tr.ab[:6] + " Bob: Report-HELLO.pdf", tr.group[:6] + " Carol: Hello, family"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Errorf("hello:\n%q\nwant\n%q", got, want)
	}
	if got := hits("hello", tr.group); len(got) != 1 || !strings.Contains(got[0], "family") {
		t.Errorf("in the group: %q", got)
	}
	if got := hits("ПРИВЕТ", ""); len(got) != 1 || !strings.Contains(got[0], "Alice (you)") {
		t.Errorf("Cyrillic: %q", got)
	}
	// hello messages announce names; they are not searched.
	if got := hits("carol", ""); len(got) != 0 {
		t.Errorf("names found: %q", got)
	}
	if _, err := tr.alice.Search("", ""); err == nil {
		t.Error("an empty search")
	}
}

func TestSetInvite(t *testing.T) {
	srv := fakeserver.New(testInvite, codeA)
	srv.SetBoxLimit(testInvite, 1) // the account box only
	alice := newClient(t, srv, "Alice")
	if _, err := alice.SetInvite("not a code"); err == nil {
		t.Fatal("a wrong code was taken")
	}
	shown, err := alice.SetInvite(strings.ToLower(strings.ReplaceAll(codeA, "-", "")))
	must(t, err)
	if shown != codeA || alice.Blob().Invite != codeA {
		t.Fatalf("shown %q, blob %q", shown, alice.Blob().Invite)
	}
	// a new chat is made with the new code, which has room
	if _, err := alice.CreateGroup("Garden"); err != nil {
		t.Fatalf("a group with the new code: %v", err)
	}
	must(t, alice.Sync())
	other := open(t, srv, t.TempDir())
	must(t, other.SignIn(alice.AccountKey()))
	if other.Blob().Invite != codeA {
		t.Errorf("the other device has %q", other.Blob().Invite)
	}
}

// After a group was made anew without Carol nothing goes to the old one,
// which she still reads.
func TestContinuedGroupIsReadOnly(t *testing.T) {
	tr := makeTrio(t)
	old := tr.group
	carol := ijson.B64(tr.carol.entry(old).Me)
	_, err := tr.alice.RecreateGroup(old, []string{carol[:6]}, "", "")
	must(t, err)
	path, _ := patternFile(t, "a.bin", 10, 1)
	for what, err := range map[string]error{
		"a text":     tr.alice.SendText(old, "without Carol"),
		"a file":     tr.alice.SendFile(old, path),
		"a new name": tr.alice.RenameGroup(old, "Other"),
	} {
		if err == nil || !strings.Contains(Explain(err), "continues it") {
			t.Errorf("%s went to the old group: %v", what, err)
		}
	}
	if len(tr.alice.acct().Uploads) > 0 || tr.alice.Queued(old) {
		t.Error("something is queued for the old group")
	}
}

// An invitation names the chat it continues; only a group of that id
// becomes read only, never a direct chat.
func TestInviteClosesNoDirectChat(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, bob, mallory := newClient(t, srv, "Alice"), newClient(t, srv, "Bob"), newClient(t, srv, "Mallory")
	_, ba := connect(t, alice, bob, "Bob", "Alice")
	mb, _ := connect(t, mallory, bob, "Bob", "Mallory")
	g, err := mallory.CreateGroup("Fun")
	must(t, err)
	ge := mallory.entry(g)
	id := fcrypto.BoxKeys(bob.st.Chats[ba].Secret).ID
	inv := &proto.InviteMsg{Secret: ge.Secret, Server: ge.Server, Title: "Fun", Replaces: id[:]}
	must(t, mallory.queueMessage(mb, proto.InviteJSON(randomID(), mallory.nowMS(), mallory.entry(mb).Me, inv), proto.TypeInvite, PurposeMsg))
	must(t, mallory.Sync())
	must(t, bob.Sync())
	_, err = bob.AcceptInvitation(bob.Invitations()[0].ID, "")
	must(t, err)
	if c := bob.st.Chats[ba].Closed; c != "" {
		t.Errorf("the direct chat is marked: %s", c)
	}
	bob.st.Chats[ba].Closed = "continued by the group \"Fun\"" // as an earlier version left it
	if err := bob.SendText(ba, "hi Alice"); err != nil {
		t.Errorf("Bob cannot write to Alice any more: %v", Explain(err))
	}
}

// What still waited for a group when it was made anew is not sent there:
// the member who was left out would read it.
func TestWaitingIsNotSentToContinuedGroup(t *testing.T) {
	tr := makeTrio(t)
	old := tr.group
	s := tr.alice.st.Chats[old].Secret
	files, msgs := filesKeys(s).ID, fcrypto.BoxKeys(s).ID
	tr.srv.RefusePut = func(box [32]byte) string {
		if box == files || box == msgs {
			return "limit"
		}
		return ""
	}
	path, _ := patternFile(t, "a.bin", 10, 1)
	if err := tr.alice.SendFile(old, path); err == nil {
		t.Fatal("sent although refused")
	}
	must(t, tr.alice.SendText(old, "still waiting"))
	if !tr.alice.Queued(old) || len(tr.alice.acct().Uploads) != 1 {
		t.Fatal("nothing waits")
	}
	_, err := tr.alice.RecreateGroup(old, []string{ijson.B64(tr.carol.entry(old).Me)[:6]}, "", "")
	must(t, err)
	if tr.alice.Queued(old) || len(tr.alice.acct().Uploads) != 0 {
		t.Error("something still waits for the old group")
	}
	if !tr.alice.warned(`: "still waiting"`) || !tr.alice.warned(`file "a.bin": not sent`) {
		t.Errorf("the user is not told: %q", tr.alice.warnings)
	}
	tr.srv.RefusePut = nil
	tr.alice.Close()
	tr.alice = open(t, tr.srv, tr.alice.st.Home)
	must(t, tr.alice.Sync())
	before := len(tr.carol.st.Chats[old].Records)
	must(t, tr.carol.Sync())
	if n := len(tr.carol.st.Chats[old].Records); n != before {
		t.Errorf("Carol got %d records", n-before)
	}
}
