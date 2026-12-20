package engine

import (
	"bytes"
	"context"
	"errors"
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

// A damaged chat file of a group closed for its continuation (review 12,
// and the check of its fix): the chat is left out, not read again from
// its server, where it would be an open group again that the member left
// out of the continuation still reads.
func TestDamagedFileOfClosedGroup(t *testing.T) {
	tr := makeTrio(t)
	g := tr.group
	must(t, tr.carol.SendText(g, "Carol was here"))
	must(t, tr.alice.Sync())
	carolMe := ijson.B64(tr.carol.entry(g).Me)
	_, err := tr.alice.RecreateGroup(g, []string{carolMe[:6]}, "", "")
	must(t, err)
	if tr.alice.st.Chats[g].Closed == "" {
		t.Fatal("the old group is not closed")
	}
	must(t, tr.alice.Close())
	p := filepath.Join(tr.alice.st.Home, "chats", g+".json")
	if err := os.WriteFile(p, []byte(`{"records": [`), 0o600); err != nil {
		t.Fatal(err)
	}
	alice := open(t, tr.srv, tr.alice.st.Home)
	if why := alice.st.Damaged[g]; why == "" || len(alice.st.Notes) != 1 {
		t.Fatalf("damaged %q, notes %q", why, alice.st.Notes)
	}
	must(t, alice.Sync())
	if slices.ContainsFunc(alice.ChatList(), func(c ChatInfo) bool { return c.Key == g }) {
		t.Error("the damaged chat is in the list")
	}
	if err := alice.SendText(g, "secret plans"); err == nil {
		t.Error("wrote to the closed group")
	}
	must(t, alice.Close())
	if b, _ := os.ReadFile(p); string(b) != `{"records": [` {
		t.Errorf("the damaged file was written over: %q", b)
	}
	must(t, tr.carol.Sync())
	if got := texts(tr.carol, g); len(got) != 1 {
		t.Errorf("Carol reads %q", got)
	}
}

// A chat file that cannot be read at all, or holds no chat, is left out
// the same way; the format is checked before the rest of account.json.
func TestUnreadableChatFiles(t *testing.T) {
	home := t.TempDir()
	must(t, EnsureHome(home))
	must(t, os.WriteFile(filepath.Join(home, "account.json"), []byte(`{"format": 1, "master": "`+strings.Repeat("A", 86)+`==", "server": "`+testServer+`"}`), 0o600))
	must(t, os.Mkdir(filepath.Join(home, "chats", "dir.json"), 0o700))
	must(t, os.WriteFile(filepath.Join(home, "chats", "empty.json"), []byte(`{}`), 0o600))
	must(t, os.WriteFile(filepath.Join(home, "chats", "null.json"), []byte(`null`), 0o600))
	st, err := LoadState(home)
	must(t, err)
	if len(st.Damaged) != 3 || len(st.Chats) != 0 {
		t.Errorf("damaged %v, chats %d", st.Damaged, len(st.Chats))
	}
	must(t, os.WriteFile(filepath.Join(home, "account.json"), []byte(fmt.Sprintf(`{"format": %d, "gen": {"new": "shape"}}`, StateFormat+1)), 0o600))
	if _, err := LoadState(home); err == nil || !strings.Contains(err.Error(), "newer freesia-cli") {
		t.Errorf("a newer home whose member changed its type: %v", err)
	}
}

// gate fails dials to the servers marked down.
type gate struct {
	srv  *fakeserver.Server
	mu   sync.Mutex
	down map[string]bool
}

func (g *gate) set(server string, down bool) { g.mu.Lock(); g.down[server] = down; g.mu.Unlock() }
func (g *gate) Dial(ctx context.Context, server string, wake chan<- struct{}) (wire.Conn, error) {
	g.mu.Lock()
	d := g.down[server]
	g.mu.Unlock()
	if d {
		return nil, fmt.Errorf("%w: connection refused", wire.ErrLost) // as wire.Dial says it
	}
	return g.srv.Dial(ctx, server, wake)
}

// The account's server is down when listen starts: listen says when it
// is reached, as after a loss.
func TestListenSaysWhenFirstReached(t *testing.T) {
	srv := fakeserver.New(testInvite)
	g := &gate{srv: srv, down: map[string]bool{}}
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	must(t, bob.Close())
	bob.dialer = g
	g.set(testServer, true)
	var mu sync.Mutex
	var said []string
	bob.Warn = func(w string) { mu.Lock(); said = append(said, w); mu.Unlock() }
	go func() {
		time.Sleep(3 * time.Second)
		g.set(testServer, false)
		time.Sleep(4 * time.Second)
		if err := alice.SendText(ka, "after"); err != nil {
			t.Error(err)
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	must(t, bob.Listen(ctx, func(_ string, m *ViewMsg) error {
		if m.Msg.Body == "after" {
			cancel()
		}
		return nil
	}, func(string, string) {}))
	mu.Lock()
	defer mu.Unlock()
	n := 0
	for _, w := range said {
		if strings.Contains(w, "connected to "+testServer+" again") {
			n++
		}
	}
	if n != 1 {
		t.Errorf("said %q, want once that the server is reached", said)
	}
}

const damagedText = `{"records": [`

// An upload queued for a chat whose file is damaged waits for the file
// (check of review 12's fix: it was dropped as "the chat no longer exists").
func TestUploadOfDamagedChatWaits(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	p := filepath.Join(t.TempDir(), "f.txt")
	must(t, os.WriteFile(p, []byte("hello"), 0o600))
	f, _ := os.Open(p)
	hash, size, _ := hashAll(f)
	f.Close()
	// queued as SendFile queues it, before a sync sends it
	up := &Upload{ID: alice.newID(), Chat: ka, Path: p, Name: "f.txt", Size: uint64(size), Hash: hash, FileID: fcrypto.Random(16), Acked: map[uint32]uint64{}}
	alice.acct().Uploads = append(alice.acct().Uploads, up)
	home := alice.st.Home
	must(t, alice.Close())
	must(t, os.WriteFile(filepath.Join(home, "chats", ka+".json"), []byte(damagedText), 0o600))
	a2 := open(t, srv, home)
	err := a2.Sync()
	if err != nil || len(a2.acct().Uploads) != 1 || a2.lost[up.ID] != "" {
		t.Errorf("sync %v, uploads left %d, lost %q", err, len(a2.acct().Uploads), a2.lost[up.ID])
	}
}

// A continuation accepted while the old group's file is damaged closes
// the old group once the file is repaired (check of review 12's fix: it
// was dropped, and the old group stayed open to the member left out).
func TestContinuationWaitsForDamagedGroup(t *testing.T) {
	tr := makeTrio(t)
	g := tr.group
	carolMe := ijson.B64(tr.carol.entry(g).Me)
	_, err := tr.alice.RecreateGroup(g, []string{carolMe[:6]}, "", "")
	must(t, err)
	must(t, tr.bob.Sync())
	home := tr.bob.st.Home
	must(t, tr.bob.Close())
	p := filepath.Join(home, "chats", g+".json")
	orig, err := os.ReadFile(p)
	must(t, err)
	must(t, os.WriteFile(p, []byte(damagedText), 0o600))
	bob := open(t, tr.srv, home)
	must(t, bob.Sync())
	var id string
	for _, inv := range bob.Invitations() {
		if inv.Replaces != nil && inv.Status == "new" {
			id = inv.ID
		}
	}
	if id == "" {
		t.Fatal("no invitation")
	}
	_, err = bob.AcceptInvitation(id, "")
	must(t, err)
	// waiting for the file is no progress: a sync would go round again
	if bob.continueGroups() {
		t.Error("a continuation that waits for a damaged group reports progress")
	}
	must(t, bob.Close())
	// the user repairs the file (here: puts back what it held); the old
	// copy re-read it from the server instead, and still holds that
	if b, _ := os.ReadFile(p); string(b) == damagedText {
		must(t, os.WriteFile(p, orig, 0o600))
	}
	bob = open(t, tr.srv, home)
	must(t, bob.Sync())
	if bob.ContinuedBy(g) == "" {
		t.Error("the old group is not closed after the repair")
	}
	if err := bob.SendText(g, "secret plans"); err == nil {
		t.Error("wrote to the old group")
	}
	must(t, tr.carol.Sync())
	if got := texts(tr.carol, g); len(got) != 0 {
		t.Errorf("Carol reads %q", got)
	}
}

// While a server stays down, listen says so once, not at every tick
// (review 16: "waiting before reconnecting" and "connection lost" came
// about 12 times a minute), and once when it is back.
func TestListenSaysAnOutageOnce(t *testing.T) {
	srv := fakeserver.New(testInvite)
	g := &gate{srv: srv, down: map[string]bool{}}
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.SendText(ka, "before"))
	bob.dialer = g
	var mu sync.Mutex
	var said []string
	bob.Warn = func(w string) { mu.Lock(); said = append(said, w); mu.Unlock() }
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	must(t, bob.Listen(ctx, func(_ string, m *ViewMsg) error {
		switch m.Msg.Body {
		case "before":
			g.set(testServer, true)
			srv.Kill()
			go func() {
				time.Sleep(22 * time.Second) // four ticks and more
				g.set(testServer, false)
				time.Sleep(6 * time.Second)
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
	down, back := 0, 0
	for _, w := range said {
		switch {
		case strings.Contains(w, "again"):
			back++
		case strings.Contains(w, testServer) || strings.Contains(w, "lost"):
			down++
		}
	}
	if down != 1 || back != 1 {
		t.Errorf("said %q, want the outage once and once that the server is back", said)
	}
}

// A change that would make the blob too long is refused, and the changes
// after it are stored (review 16: it stayed queued in front of them, and
// hiding, leaving, a name and new chats all failed for good).
func TestBlobTooLongBlocksNothing(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	connect(t, alice, bob, "Bob", "Alice")
	// fill the blob up to the largest record with entries of left chats
	cur := alice.Blob()
	entry := func(i int) Change {
		en := *cur.Chats[0]
		en.Raw = nil
		en.Secret = bytes.Repeat([]byte{byte(i), byte(i >> 8), 7}, 11)[:32]
		en.Left = true
		return Change{Op: OpAdd, Text: en.Value().String()}
	}
	with := func(n int) *proto.Blob {
		var cs []Change
		for i := range n {
			cs = append(cs, entry(i))
		}
		b, _ := nextBlob(cur, cs)
		return b
	}
	per := len(with(1).Encode()) - len(cur.Encode())
	n := (fcrypto.MaxRecord - fcrypto.MinRecord - len(cur.Encode())) / per
	for !blobFits(with(n)) {
		n--
	}
	for i := range n {
		alice.acct().Pending = append(alice.acct().Pending, entry(i))
	}
	must(t, alice.updateBlob())
	if _, err := alice.NewContact("Carol", "text", ""); !errors.Is(err, errBlobFull) {
		t.Fatalf("a new chat in a full blob: %v", err)
	}
	if n := len(alice.acct().Pending); n != 0 {
		t.Fatalf("%d changes queued", n)
	}
	must(t, alice.SetName("Al"))
	if got := alice.Blob().Name; got != "Al" {
		t.Errorf("name %q", got)
	}
}
