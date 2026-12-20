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
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// This file tests what a member of a chat, or its server, can do to a
// user on purpose.

// editDialer changes the answers of a server as the test says; a nil
// function changes nothing.
type editDialer struct {
	*fakeserver.Server
	put    func(wire.PutReq, *wire.Frame)
	get    func(wire.GetReq, []wire.Rec, *wire.Frame) []wire.Rec
	del    func(wire.DelReq) error // after the deletion
	events []wire.Event            // sent once, after hi
}

type editConn struct {
	wire.Conn
	d *editDialer
}

func (d *editDialer) Dial(ctx context.Context, s string, w chan<- struct{}) (wire.Conn, error) {
	c, err := d.Server.Dial(ctx, s, w)
	if err != nil {
		return nil, err
	}
	return &editConn{c, d}, nil
}

func (c *editConn) Put(ctx context.Context, r wire.PutReq) (*wire.Frame, error) {
	f, err := c.Conn.Put(ctx, r)
	if err == nil && c.d.put != nil {
		c.d.put(r, f)
	}
	return f, err
}

func (c *editConn) Get(ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
	recs, f, err := c.Conn.Get(ctx, r)
	if err == nil && c.d.get != nil {
		recs = c.d.get(r, recs, f)
	}
	return recs, f, err
}

func (c *editConn) Del(ctx context.Context, r wire.DelReq) error {
	if err := c.Conn.Del(ctx, r); err != nil || c.d.del == nil {
		return err
	}
	return c.d.del(r)
}

func (c *editConn) TakeEvents() []wire.Event {
	ev := c.Conn.TakeEvents()
	if c.Conn.Hi() != nil {
		ev = append(ev, c.d.events...)
		c.d.events = nil
	}
	return ev
}

// within fails the test unless f ends in time.
func within(t *testing.T, d time.Duration, f func() error) error {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- f() }()
	select {
	case err := <-done:
		return err
	case <-time.After(d):
		t.Fatalf("still running after %v", d)
		return nil
	}
}

// A server that numbers the parts of a file far apart must not make the
// sender list every number between them.
func TestFilePartsNumberedFarApart(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, bob := newClient(t, srv, "Alice"), newClient(t, srv, "Bob")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	files := filesKeys(alice.st.Chats[ka].Secret).ID
	path, _ := patternFile(t, "a.bin", 3*proto.PartSize, 1)
	for _, c := range []struct {
		step uint64
		sent bool
	}{{maxSkip / 4, true}, {maxSkip + 2, false}, {1 << 30, false}} {
		must(t, alice.Close())
		n := uint64(0)
		alice.dialer = &editDialer{Server: srv, put: func(r wire.PutReq, f *wire.Frame) {
			if r.Box == files {
				f.Seq = 1 + n*c.step
				n++
			}
		}}
		alice.warnings = nil
		err := alice.SendFile(ka, path)
		if sent := err == nil; sent != c.sent {
			t.Errorf("numbers %d apart: %v", c.step, err)
		}
		if !c.sent && (strings.Count(err.Error(), "not sent") != 1 || !alice.warned("too far apart") || n != 2) {
			t.Errorf("numbers %d apart: %v after %d parts, warnings %q", c.step, err, n, alice.warnings)
		}
		if len(alice.acct().Uploads) != 0 {
			t.Error("the upload stays queued")
		}
	}

	// acknowledged to an earlier version, which went on
	must(t, alice.Close())
	id := alice.newID()
	alice.acct().Uploads = []*Upload{{ID: id, Chat: ka, Path: path, Name: "a.bin", Size: 2 * proto.PartSize,
		FileID: fcrypto.Random(16), Acked: map[uint32]uint64{0: 5, 1: 5 + 1<<30}}}
	must(t, alice.Sync())
	if why := alice.lost[id]; !strings.Contains(why, "too far apart") {
		t.Errorf("the old upload: %q", why)
	}
}

func TestSkipped(t *testing.T) {
	for _, c := range []struct {
		acked map[uint32]uint64
		want  uint64
	}{
		{nil, 0}, {map[uint32]uint64{0: 7}, 0}, {map[uint32]uint64{0: 7, 1: 8}, 0}, {map[uint32]uint64{0: 10, 1: 7, 2: 8}, 1},
		{map[uint32]uint64{0: 7, 1: 7}, 0}, {map[uint32]uint64{0: 0, 1: 1 << 53}, 1<<53 - 1},
	} {
		if got := skipped(c.acked); got != c.want {
			t.Errorf("skipped(%v) = %d, want %d", c.acked, got, c.want)
		}
	}
}

// A title chosen by a member never takes the place of another chat's id.
func TestTitleThatIsAnotherChatsID(t *testing.T) {
	tr := makeTrio(t)
	id := tr.ba[:6] // what chats prints for Bob's chat with Alice
	must(t, tr.carol.RenameGroup(tr.group, id))
	must(t, tr.bob.Sync())
	if key, err := tr.bob.Resolve(id); err == nil {
		t.Errorf("%s means the chat %s", id, key[:6])
	} else if !strings.Contains(Advice(err), "number") || strings.Contains(Advice(err), " id ") {
		t.Errorf("advice %q", Advice(err))
	}
	for ref, want := range map[string]string{tr.ba[:7]: tr.ba, "Alice": tr.ba, tr.group[:6]: tr.group, "Carol": tr.bc} {
		if key, err := tr.bob.Resolve(ref); err != nil || key != want {
			t.Errorf("Resolve(%q) = %s, %v", ref, key, err)
		}
	}
	i := slices.IndexFunc(tr.bob.ChatList(), func(c ChatInfo) bool { return c.Key == tr.ba })
	if key, err := tr.bob.Resolve(strconv.Itoa(i + 1)); err != nil || key != tr.ba {
		t.Errorf("by number: %s, %v", key, err)
	}
	must(t, tr.carol.RenameGroup(tr.group, "Alice"))
	must(t, tr.bob.Sync())
	if _, err := tr.bob.Resolve("Alice"); err == nil {
		t.Error("two chats titled Alice: one was chosen")
	}
}

// more without anything new must not be asked for again and again.
func TestMoreWithoutRecords(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, bob := newClient(t, srv, "Alice"), newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	path, data := patternFile(t, "a.bin", 100, 1)
	must(t, bob.SendFile(kb, path))
	must(t, alice.Sync())
	keys := fcrypto.BoxKeys(alice.st.Chats[ka].Secret)
	files := filesKeys(alice.st.Chats[ka].Secret).ID

	must(t, alice.Close())
	alice.dialer = &editDialer{Server: srv, get: func(r wire.GetReq, recs []wire.Rec, f *wire.Frame) []wire.Rec {
		if r.Box != files {
			return recs
		}
		f.More = true
		return nil
	}}
	if err := within(t, 5*time.Second, func() error { _, err := alice.GetFile(ka, lastMsg(alice, ka)); return err }); !errors.Is(err, errEmptyAnswer) {
		t.Errorf("file get: %v", err)
	}

	// a gap that the server says it fills, and does not
	must(t, alice.Close())
	alice.dialer = &editDialer{Server: srv, get: func(r wire.GetReq, recs []wire.Rec, f *wire.Frame) []wire.Rec {
		if r.Box != keys.ID || r.Live {
			return recs
		}
		f.More = true
		return nil
	}, events: []wire.Event{{Kind: "rec", Rec: wire.Rec{Box: keys.ID, Seq: 1000, Record: []byte("x")}}}}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	within(t, 10*time.Second, func() error {
		return alice.Listen(ctx, func(string, *ViewMsg) error { return nil }, func(string, string) {})
	})

	// nothing is lost by it: with an honest server both work
	must(t, alice.Close())
	alice.dialer = srv
	must(t, bob.SendText(kb, "after"))
	must(t, alice.Sync())
	if !slices.Contains(texts(alice, ka), "Bob: after") {
		t.Errorf("messages %q", texts(alice, ka))
	}
	if got := received(t, alice, ka, "a.bin"); string(got) != string(data) {
		t.Error("the file differs")
	}
}

// A member who knows the group's key can send an invitation to it that
// names another server. The user must not join there unawares: the right
// group could never be joined again.
func TestInvitationsThatNameOtherServers(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, bob, mallory := newClient(t, srv, "Alice"), newClient(t, srv, "Bob"), newClient(t, srv, "Mallory")
	ab, _ := connect(t, alice, bob, "Bob", "Alice")
	mb, bm := connect(t, mallory, bob, "Bob", "Mallory")
	g, err := alice.CreateGroup("Family")
	must(t, err)
	must(t, alice.InviteToGroup(g, ab))
	send := func(server string) {
		t.Helper()
		must(t, mallory.queueMessage(mb, proto.InviteJSON(randomID(), 1, mallory.entry(mb).Me,
			&proto.InviteMsg{Secret: alice.st.Chats[g].Secret, Server: server, Title: "Family"}), proto.TypeInvite, PurposeMsg))
		must(t, mallory.Sync())
		must(t, bob.Sync())
	}
	// the same server, written another way, is no difference
	send(strings.Replace(testServer, "example.org", "example.org:443", 1))
	if inv, err := bob.findInvitation(g[:8], ""); err != nil || inv.Chat != bm {
		t.Fatalf("invitations to one server: %+v, %v", inv, err)
	}
	send(otherServer)
	_, err = bob.AcceptInvitation(g[:8], "")
	if err == nil || !strings.Contains(err.Error(), otherServer) || !strings.Contains(err.Error(), testServer) || !strings.Contains(Advice(err), "--from") {
		t.Fatalf("accepted one of two servers: %v (%s)", err, Advice(err))
	}
	if bob.entry(g) != nil {
		t.Fatal("joined")
	}
	if !bob.KnownID(g[:8]) {
		t.Error("the id is not known any more")
	}
	if _, err := bob.AcceptInvitation(g[:8], "Nobody"); err == nil {
		t.Error("accepted from an unknown contact")
	}
	key, err := bob.AcceptInvitation(g[:8], "Alice")
	must(t, err)
	if key != g || !proto.SameServer(bob.entry(g).Server, testServer) {
		t.Errorf("joined on %s", bob.entry(g).Server)
	}
	// the wrong one can never be accepted and is listed no more
	for _, inv := range bob.Invitations() {
		if inv.Server == otherServer {
			t.Errorf("still listed: %+v", inv)
		}
	}
}

// A file that waits is not sent once the user has left the group or
// hidden the chat, also on another device.
func TestWaitingFileIsNotSentAfterLeaving(t *testing.T) {
	for _, c := range []string{"group", "direct", "other device"} {
		t.Run(c, func(t *testing.T) {
			tr := makeTrio(t)
			key, hers := tr.ba, tr.ab
			if c == "group" {
				key, hers = tr.group, tr.group
			}
			files := filesKeys(tr.bob.st.Chats[key].Secret).ID
			tr.srv.RefusePut = func(id [32]byte) string {
				if id == files {
					return "limit"
				}
				return ""
			}
			p := filepath.Join(t.TempDir(), "private.txt")
			must(t, os.WriteFile(p, []byte("private"), 0o600))
			if err := tr.bob.SendFile(key, p); err == nil || len(tr.bob.acct().Uploads) != 1 {
				t.Fatalf("the file does not wait: %v", err)
			}
			switch c {
			case "group":
				must(t, tr.bob.LeaveGroup(key))
			case "direct":
				must(t, tr.bob.Hide(key))
			default:
				second := open(t, tr.srv, t.TempDir())
				must(t, second.SignIn(tr.bob.AccountKey()))
				must(t, second.Hide(key))
			}
			tr.srv.RefusePut = nil
			must(t, tr.bob.Close())
			tr.bob.SyncRetry()
			must(t, tr.alice.Sync())
			msgs, _ := tr.alice.Messages(hers)
			for _, m := range msgs {
				if m.Msg.File != nil {
					t.Errorf("the file arrived: %s", m.Msg.File.Name)
				}
			}
			if len(tr.bob.acct().Uploads) != 0 || !tr.bob.warned(`"private.txt": not sent`) {
				t.Errorf("uploads %d, warnings %q", len(tr.bob.acct().Uploads), tr.bob.warnings)
			}
		})
	}
}

// What the user wrote is named when its chat is found deleted: a command
// that ended said it is queued, and it is kept nowhere else.
func TestQueuedTextOfADeletedChatIsNamed(t *testing.T) {
	for _, group := range []bool{false, true} {
		tr := makeTrio(t)
		key, box := tr.ba, tr.ab
		if group {
			key, box = tr.group, tr.group
		}
		id := fcrypto.BoxKeys(tr.bob.st.Chats[key].Secret).ID
		tr.srv.RefusePut = func(b [32]byte) string {
			if b == id {
				return "limit"
			}
			return ""
		}
		tr.bob.SendText(key, "precious text")
		if !tr.bob.Queued(key) {
			t.Fatal("the text does not wait")
		}
		must(t, tr.alice.Delete(box))
		tr.srv.RefusePut = nil
		tr.bob.warnings = nil
		must(t, tr.bob.Sync())
		if tr.bob.Queued(key) || !tr.bob.warned(`not sent: the chat was deleted on the server: "precious text"`) {
			t.Errorf("group %v: warnings %q", group, tr.bob.warnings)
		}
	}
}

// A server that keeps saying that more follows, with records the client
// has already, ends the sync too.
func TestMoreWithOldRecords(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, bob := newClient(t, srv, "Alice"), newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, bob.SendText(kb, "x"))
	must(t, alice.Sync())
	id := fcrypto.BoxKeys(alice.st.Chats[ka].Secret).ID
	must(t, alice.Close())
	gets := 0
	alice.dialer = &editDialer{Server: srv, get: func(r wire.GetReq, recs []wire.Rec, f *wire.Frame) []wire.Rec {
		if r.Box != id {
			return recs
		}
		if gets++; gets > 100 {
			return recs
		}
		f.More = true
		return []wire.Rec{{Box: id, Seq: 1, Record: []byte("old")}}
	}}
	must(t, alice.Sync())
	if gets > 10 {
		t.Errorf("asked %d times", gets)
	}
}

// A text queued in the state of an earlier version, for a chat deleted
// since, does not vanish without a word.
func TestOldQueueOfADeletedChat(t *testing.T) {
	tr := makeTrio(t)
	must(t, tr.bob.queueMessage(tr.ba, proto.TextJSON(randomID(), 1, tr.bob.entry(tr.ba).Me, "precious"), proto.TypeText, PurposeMsg))
	tr.bob.st.Chats[tr.ba].Deleted = "the chat was deleted on the server"
	must(t, tr.bob.Sync())
	if tr.bob.Queued(tr.ba) || !tr.bob.warned("precious") {
		t.Errorf("queued %v, %q", tr.bob.Queued(tr.ba), tr.bob.warnings)
	}
}

// Several texts that waited for a chat deleted meanwhile are each named
// once, whether the reading or the sending learns of the deletion.
func TestWaitingTextsOfADeletedChatAreToldOnce(t *testing.T) {
	for _, when := range []string{"before the sync", "while sending"} {
		t.Run(when, func(t *testing.T) {
			srv := fakeserver.New(testInvite)
			alice, bob := newClient(t, srv, "Alice"), newClient(t, srv, "Bob")
			ka, _ := connect(t, alice, bob, "Bob", "")
			must(t, alice.Close())
			alice = open(t, srv, alice.st.Home)
			alice.dialer = &badLink{editDialer: &editDialer{Server: srv}, dials: 99}
			for _, s := range []string{"first words", "second words", "third words"} {
				_ = alice.SendText(ka, s)
			}
			if n := len(alice.acct().Outbox); n != 3 {
				t.Fatalf("%d records wait", n)
			}
			box := fcrypto.BoxKeys(alice.st.Chats[ka].Secret).ID
			if when == "before the sync" {
				srv.DeleteBox(box)
			} else {
				srv.RefusePut = func(b [32]byte) string {
					if b == box {
						return "notfound"
					}
					return ""
				}
			}
			must(t, alice.Close())
			alice = open(t, srv, alice.st.Home) // the network is back
			_ = alice.Sync()
			for _, s := range []string{"first words", "second words", "third words"} {
				if n := strings.Count(strings.Join(alice.warnings, "\n"), s); n != 1 {
					t.Errorf("%q named %d times", s, n)
				}
			}
			if len(alice.acct().Outbox) != 0 {
				t.Error("something still waits")
			}
		})
	}
}

// The contact frees the files box (so Bob's copy of a.txt is the only
// one), uploads c.txt, then writes a second record that reuses the
// message id of a.txt with c.txt's file meta. Bob's view still shows
// the first message, and "file local --delete" keeps a.txt (review 18).
func TestDropLocalKeepsOnDuplicateID(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	sendFile(t, alice, ka, "a.txt", "only copy")
	must(t, bob.Sync())
	pathA, err := bob.GetFile(kb, fileMsg(t, bob, kb, "a.txt"))
	must(t, err)
	must(t, alice.FreeFiles(ka))
	sendFile(t, alice, ka, "c.txt", "c")
	// forge: c.txt's record text with a.txt's message id
	cs := alice.st.Chats[ka]
	var aID, cText, cID string
	for _, r := range cs.Records {
		if m := storedMessage(r); m != nil && m.File != nil {
			if m.File.Name == "a.txt" {
				aID = ijson.B64(m.ID)
			} else if m.File.Name == "c.txt" {
				cID, cText = ijson.B64(m.ID), r.Text
			}
		}
	}
	forged := strings.Replace(cText, cID, aID, 1)
	k := fcrypto.BoxKeys(cs.Secret)
	srv.Inject(k.ID, fcrypto.Seal(k, fcrypto.Pad([]byte(forged))))
	must(t, bob.Sync())
	d, kept, err := bob.DropLocalFiles(kb)
	must(t, err)
	if d.Files != 0 || kept != 1 {
		t.Errorf("dropped %+v, kept %d", d, kept)
	}
	if _, err := os.Stat(pathA); err != nil {
		t.Errorf("the only copy of a.txt was removed by file local --delete: %v", err)
	}
}
