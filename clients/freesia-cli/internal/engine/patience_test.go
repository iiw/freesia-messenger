package engine

import (
	"context"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// heldDialer reaches two servers; get, when set, answers the gets of the
// other one, and log names the requests in the order they are made.
type heldDialer struct {
	own, other *fakeserver.Server
	get        func(wire.Conn, context.Context, wire.GetReq) ([]wire.Rec, *wire.Frame, error)
	put        func(wire.Conn, context.Context, wire.PutReq) (*wire.Frame, error)
	log        []string
}

type heldConn struct {
	wire.Conn
	d     *heldDialer
	other bool
}

func (d *heldDialer) Dial(ctx context.Context, s string, w chan<- struct{}) (wire.Conn, error) {
	srv, name := d.own, "dial own"
	if s == otherServer {
		srv, name = d.other, "dial other"
	}
	d.log = append(d.log, name)
	c, err := srv.Dial(ctx, s, w)
	return &heldConn{c, d, s == otherServer}, err
}

func (c *heldConn) Get(ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
	if !c.other {
		c.d.log = append(c.d.log, "get own")
		return c.Conn.Get(ctx, r)
	}
	c.d.log = append(c.d.log, "get other")
	if c.d.get != nil {
		return c.d.get(c.Conn, ctx, r)
	}
	return c.Conn.Get(ctx, r)
}

func (c *heldConn) Put(ctx context.Context, r wire.PutReq) (*wire.Frame, error) {
	if !c.other {
		c.d.log = append(c.d.log, "put own")
		return c.Conn.Put(ctx, r)
	}
	c.d.log = append(c.d.log, "put other")
	if c.d.put != nil {
		return c.d.put(c.Conn, ctx, r)
	}
	return c.Conn.Put(ctx, r)
}

func index(log []string, what string) int { return slices.Index(log, what) }

// withHeld returns Victim, who has the contact Bob on the own server and
// Mallory on the other one.
func withHeld(t *testing.T) (victim, bob, mallory *client, d *heldDialer, vb, vm string) {
	t.Helper()
	d = &heldDialer{own: fakeserver.New(testInvite), other: fakeserver.New(testInvite)}
	victim, bob = newClient(t, d.own, "Victim"), newClient(t, d.own, "Bob")
	vb, _ = connect(t, victim, bob, "Bob", "Victim")
	st, err := LoadState(t.TempDir())
	must(t, err)
	mallory = &client{t: t, Engine: New(st, d)}
	must(t, mallory.CreateAccount(otherServer, testInvite, "Mallory"))
	key, err := mallory.NewContact("Victim", proto.ViaScan, "")
	must(t, err)
	must(t, victim.Close())
	victim.dialer = d
	vm, err = victim.AddContact(key, "Mallory", proto.ViaScan, ReplaceAsk)
	must(t, err)
	must(t, victim.Close())
	d.log = nil
	return victim, bob, mallory, d, vb, vm
}

// Whatever the server of a contact does to keep the client waiting, a
// message to a contact on the own server is sent first, the command ends
// soon, and the next one gives that server less time.
func TestForeignServerThatHoldsTheClient(t *testing.T) {
	const wait = 300 * time.Millisecond
	seq := uint64(1000)
	holds := map[string]func(wire.Conn, context.Context, wire.GetReq) ([]wire.Rec, *wire.Frame, error){
		"silence": func(c wire.Conn, ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
			select {
			case <-ctx.Done():
			case <-time.After(r.Patience): // as the real connection does
			}
			c.Close()
			return nil, nil, wire.ErrLost
		},
		"limit with retry": func(wire.Conn, context.Context, wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
			return nil, nil, &wire.ServerError{Code: "limit", Retry: 59_000, HasRetry: true}
		},
		"short retries": func(wire.Conn, context.Context, wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
			return nil, nil, &wire.ServerError{Code: "limit", Retry: 80, HasRetry: true}
		},
		"always one more record": func(c wire.Conn, ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
			time.Sleep(70 * time.Millisecond)
			_, f, err := c.Get(ctx, r)
			if err != nil {
				return nil, nil, err
			}
			seq++
			f.More, f.Head = true, seq+1
			return []wire.Rec{{Box: r.Box, Seq: seq, Record: []byte("junk")}}, f, nil
		},
	}
	for name, hold := range holds {
		t.Run(name, func(t *testing.T) {
			victim, bob, mallory, d, vb, vm := withHeld(t)
			victim.foreignWait = wait
			victim.Warn = func(string) {}
			d.get = hold
			for i, longest := range []time.Duration{5 * wait, 5 * wait} {
				d.log = nil
				start := time.Now()
				must(t, victim.SendText(vb, "meet at eight"))
				if took := time.Since(start); took > longest {
					t.Errorf("command %d took %v", i, took)
				}
				if p, g := index(d.log, "put own"), index(d.log, "get other"); victim.Queued(vb) || p < 0 || g >= 0 && g < p {
					t.Errorf("command %d: queued %v, %v", i, victim.Queued(vb), d.log)
				}
				must(t, victim.Close())
			}
			if len(victim.acct().Slow) != 1 {
				t.Errorf("remembered: %v", victim.acct().Slow)
			}
			must(t, bob.Sync())
			if got := len(texts(bob, bob.ChatList()[0].Key)); got != 2 {
				t.Errorf("Bob got %d messages", got)
			}
			// nothing is lost once the server behaves
			d.get = nil
			must(t, mallory.SendText(mallory.ChatList()[0].Key, "sorry"))
			victim.retryAt = nil // a new command
			must(t, victim.SyncRetry())
			if !slices.Contains(texts(victim, vm), "Mallory: sorry") && name != "always one more record" {
				t.Errorf("messages %q", texts(victim, vm))
			}
		})
	}
}

// The time limits only what brings nothing: a long history that comes at a
// fair pace is read to its end.
func TestForeignHistoryIsReadToItsEnd(t *testing.T) {
	victim, _, mallory, d, _, vm := withHeld(t)
	mk := mallory.ChatList()[0].Key
	for range 12 {
		must(t, mallory.SendText(mk, strings.Repeat("x", 8000)))
	}
	victim.foreignWait = 300 * time.Millisecond
	d.get = func(c wire.Conn, ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
		time.Sleep(100 * time.Millisecond)
		r.Limit = 1
		return c.Get(ctx, r)
	}
	start := time.Now()
	must(t, victim.Sync())
	if n := len(texts(victim, vm)); n != 12 || time.Since(start) < 3*victim.foreignWait {
		t.Errorf("%d messages after %v", n, time.Since(start))
	}
}

// Records refused with a retry wait their time, and do not hold the command.
func TestForeignPutWithRetry(t *testing.T) {
	victim, _, _, d, _, vm := withHeld(t)
	victim.foreignWait = 300 * time.Millisecond
	victim.Warn = func(string) {}
	d.put = func(wire.Conn, context.Context, wire.PutReq) (*wire.Frame, error) {
		return nil, &wire.ServerError{Code: "limit", Retry: 100, HasRetry: true}
	}
	start := time.Now()
	must(t, victim.SendText(vm, "hello"))
	if took := time.Since(start); took > 3*time.Second || !victim.Queued(vm) {
		t.Errorf("%v, queued %v", took, victim.Queued(vm))
	}
}

// Hiding a contact asks nothing of the contact's server, neither now nor
// later, and what still waited for it does not bring the client back.
func TestHideWithoutTheContactsServer(t *testing.T) {
	victim, _, _, d, _, vm := withHeld(t)
	victim.foreignWait = 100 * time.Millisecond
	d.put = func(wire.Conn, context.Context, wire.PutReq) (*wire.Frame, error) {
		return nil, &wire.ServerError{Code: "limit", Retry: 59_000, HasRetry: true}
	}
	must(t, victim.SendText(vm, "still waits"))
	must(t, victim.Close())
	victim.foreignWait = foreignWait
	d.log = nil
	var warned []string
	victim.Warn = func(w string) { warned = append(warned, w) }
	must(t, victim.Hide(vm))
	must(t, victim.Close())
	must(t, victim.Sync())
	if index(d.log, "dial other") >= 0 {
		t.Errorf("the hidden chat's server was asked: %v", d.log)
	}
	if !victim.entry(vm).Left || victim.st.Chats[vm].Following || victim.Queued(vm) || !strings.Contains(strings.Join(warned, "\n"), "still waits") {
		t.Errorf("left %v, queued %v, warnings %q", victim.entry(vm).Left, victim.Queued(vm), warned)
	}
}

// A group on another server is left although that server does not answer.
func TestLeaveBeforeTheGroupsServer(t *testing.T) {
	victim, _, mallory, d, _, _ := withHeld(t)
	g, err := mallory.CreateGroup("Trap")
	must(t, err)
	key, err := mallory.GroupKeyText(g)
	must(t, err)
	_, err = victim.JoinGroupKey(key)
	must(t, err)
	must(t, victim.Close())
	victim.foreignWait = 100 * time.Millisecond
	victim.Warn = func(string) {}
	d.get = func(c wire.Conn, ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
		if !victim.entry(g).Left {
			t.Error("the group's server was asked before the account box")
		}
		return nil, nil, &wire.ServerError{Code: "limit", Retry: 59_000, HasRetry: true}
	}
	must(t, victim.LeaveGroup(g))
	must(t, victim.Close())
	d.get = nil
	victim.retryAt = nil // a new command
	must(t, victim.SyncRetry())
	must(t, mallory.Sync())
	if mallory.GroupView(g).IsMember(victim.entry(g).Me) {
		t.Error("the leave never arrived")
	}
	if victim.st.Chats[g].Following {
		t.Error("the group is still followed after it was read")
	}
}

// Changes of the blob that wait are stored before any server of others is
// asked: one that keeps the client waiting does not hold them back.
func TestBlobChangesBeforeForeignServers(t *testing.T) {
	victim, _, _, d, vb, _ := withHeld(t)
	victim.foreignWait = 200 * time.Millisecond
	victim.Warn = func(string) {}
	d.get = func(c wire.Conn, ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
		select {
		case <-ctx.Done():
		case <-time.After(r.Patience):
		}
		c.Close()
		return nil, nil, wire.ErrLost
	}
	// a change that an earlier command could not store
	victim.acct().Pending = append(victim.acct().Pending, Change{Op: OpSet, Secret: victim.entry(vb).Secret, Title: "Robert"})
	must(t, victim.Sync())
	if p, g := index(d.log, "put own"), index(d.log, "get other"); p < 0 || g >= 0 && g < p {
		t.Errorf("the change was stored after the other server was asked: %v", d.log)
	}
	if victim.entry(vb).Title != "Robert" || len(victim.acct().Pending) != 0 {
		t.Errorf("title %q, %d changes wait", victim.entry(vb).Title, len(victim.acct().Pending))
	}
}

// While listening, a server that uses up its time is left alone for a while.
func TestListenWithASlowServer(t *testing.T) {
	victim, _, _, d, _, _ := withHeld(t)
	victim.foreignWait = 50 * time.Millisecond
	victim.Warn = func(string) {}
	d.get = func(wire.Conn, context.Context, wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
		return nil, nil, &wire.ServerError{Code: "limit", Retry: 59_000, HasRetry: true}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	go func() {
		for ctx.Err() == nil {
			select {
			case victim.wake <- struct{}{}:
			default:
			}
			time.Sleep(20 * time.Millisecond)
		}
	}()
	must(t, victim.Listen(ctx, func(string, *ViewMsg) error { return nil }, func(string, string) {}))
	n, gets := 0, 0
	for _, l := range d.log {
		switch l {
		case "dial other":
			n++
		case "get other":
			gets++
		}
	}
	if n == 0 || n > 3 || gets > 6 {
		t.Errorf("%d connections to the slow server, %d gets", n, gets)
	}
}

// A name or a title as long as a record is cut wherever it is shown: the
// archive of a chat repeats it with every message.
func TestLongNamesDoNotMultiply(t *testing.T) {
	tr := makeTrio(t)
	long := strings.Repeat("N", 900_000)
	must(t, tr.bob.queueMessage(tr.ba, proto.HelloJSON(randomID(), 1, tr.bob.entry(tr.ba).Me, long), proto.TypeHello, PurposeMsg))
	must(t, tr.bob.queueMessage(tr.group, proto.HelloJSON(randomID(), 1, tr.bob.entry(tr.group).Me, long), proto.TypeHello, PurposeMsg))
	must(t, tr.bob.queueMessage(tr.group, proto.MetaJSON(randomID(), 1, tr.bob.entry(tr.group).Me, long), proto.TypeMeta, PurposeMsg))
	for range 30 {
		must(t, tr.bob.queueMessage(tr.ba, proto.TextJSON(randomID(), 1, tr.bob.entry(tr.ba).Me, "x"), proto.TypeText, PurposeMsg))
		must(t, tr.bob.queueMessage(tr.group, proto.TextJSON(randomID(), 1, tr.bob.entry(tr.group).Me, "x"), proto.TypeText, PurposeMsg))
	}
	must(t, tr.bob.Sync())
	must(t, tr.alice.Sync())
	for _, k := range []string{tr.ab, tr.group} {
		m := lastMsg(tr.alice, k)
		if m.Msg.Type != proto.TypeText || len(m.Name) > maxTitle || len(m.Author) > 200 || len(tr.alice.Title(k)) > maxGroupTitle {
			t.Errorf("%s by a name of %d characters in %d", m.Msg.Type, len(m.Name), len(tr.alice.Title(k)))
		}
		data, err := tr.alice.ExportChat(k)
		must(t, err)
		if len(data) > 100_000 {
			t.Errorf("the history takes %d bytes", len(data))
		}
	}
}

// The history of a deleted chat is kept whatever its size, and once.
func TestHistoryOverTheLimitIsKeptOnce(t *testing.T) {
	defer func(n int) { maxHistoryFile = n }(maxHistoryFile)
	maxHistoryFile = 4000
	srv := fakeserver.New(testInvite)
	alice, bob := newClient(t, srv, "Alice"), newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	for range 10 {
		must(t, bob.SendText(kb, strings.Repeat("long ", 200)))
	}
	must(t, alice.Sync())
	srv.DeleteBox(fcrypto.BoxKeys(alice.st.Chats[ka].Secret).ID)
	must(t, alice.Sync())
	n := alice.st.Chats[ka].Archived
	if n <= 0 {
		t.Fatalf("archived as %d", n)
	}
	h, err := alice.ImportedHistory(n)
	must(t, err)
	if st, err := os.Stat(alice.importPath(n)); err != nil || int(st.Size()) < maxHistoryFile || len(h.Messages) < 10 {
		t.Errorf("%d messages, %v", len(h.Messages), err)
	}
	must(t, alice.Sync())
	if got := len(alice.importFiles()); got != 1 {
		t.Errorf("%d histories", got)
	}
}

// A name of the user's that is longer than a member's name may be, written
// by another device, does not make the client say hello again and again.
func TestLongOwnNameIsNoRename(t *testing.T) {
	victim, _, _, d, _, _ := withHeld(t)
	_, err := victim.CreateGroup("Family")
	must(t, err)
	must(t, victim.Sync())
	victim.acct().Pending = append(victim.acct().Pending, Change{Op: OpName, Text: strings.Repeat("A", 3*maxTitle)})
	for key := range victim.st.Chats {
		victim.nameCheck[key] = true
	}
	must(t, victim.Sync())
	must(t, victim.Sync())
	d.log = nil
	for range 3 {
		must(t, victim.Sync())
	}
	if n := strings.Count(strings.Join(d.log, ","), "put own"); n != 0 {
		t.Errorf("%d records written by syncs with nothing to say: %v", n, d.log)
	}
}

// slowDialer reaches two servers, and the other one answers every get
// after a delay: honest, on a slow link.
type slowDialer struct {
	own, other *fakeserver.Server
	delay      time.Duration
}

type slowConn struct {
	wire.Conn
	delay time.Duration
}

func (d *slowDialer) Dial(ctx context.Context, s string, w chan<- struct{}) (wire.Conn, error) {
	if s == otherServer {
		c, err := d.other.Dial(ctx, s, w)
		return &slowConn{c, d.delay}, err
	}
	return d.own.Dial(ctx, s, w)
}

func (c *slowConn) Get(ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
	time.Sleep(c.delay)
	return c.Conn.Get(ctx, r)
}

// Many chats on an honest server that is slow to answer: the time of one
// sync reads some of them, and the next sync goes on with the rest instead
// of starting again with the same ones.
func TestManyChatsOnASlowServer(t *testing.T) {
	d := &slowDialer{own: fakeserver.New(testInvite), other: fakeserver.New(testInvite)}
	victim := newClient(t, d.own, "Victim")
	victim.dialer = d
	st, err := LoadState(t.TempDir())
	must(t, err)
	mallory := &client{t: t, Engine: New(st, d)}
	must(t, mallory.CreateAccount(otherServer, testInvite, "Mallory"))
	const n = 10
	var keys []string
	for range n {
		key, err := mallory.NewContact("Victim", proto.ViaScan, "")
		must(t, err)
		vk, err := victim.AddContact(key, "M", proto.ViaScan, ReplaceAsk)
		must(t, err)
		keys = append(keys, vk)
	}
	for _, c := range mallory.ChatList() {
		must(t, mallory.SendText(c.Key, "hello"))
	}
	must(t, victim.Close())
	victim.foreignWait = 300 * time.Millisecond // three answers
	victim.Warn = func(string) {}
	d.delay = 100 * time.Millisecond
	read := func() (k int) {
		for _, key := range keys {
			if len(texts(victim, key)) > 0 {
				k++
			}
		}
		return k
	}
	for range 2 * n / 3 {
		victim.retryAt = nil // a new command
		must(t, victim.Sync())
		must(t, victim.Close())
	}
	if k := read(); k != n {
		t.Errorf("%d of %d chats read", k, n)
	}
}

// One answer longer than the whole time of its server, at an honest pace:
// the chat asks for fewer records next time, and is read in parts.
func TestAnAnswerLongerThanTheTimeOfItsServer(t *testing.T) {
	victim, _, mallory, d, _, vm := withHeld(t)
	mk := mallory.ChatList()[0].Key
	for range 12 {
		must(t, mallory.SendText(mk, strings.Repeat("x", 8000)))
	}
	victim.foreignWait = 300 * time.Millisecond
	victim.foreignLongest = 2 * time.Second
	victim.Warn = func(string) {}
	d.get = func(c wire.Conn, ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
		recs, f, err := c.Get(ctx, r)
		n := 0
		for _, x := range recs {
			n += len(x.Record) + wire.RecordCost
		}
		select { // delivered at twice wire.Pace
		case <-time.After(time.Duration(n) * time.Second / (2 * wire.Pace)):
		case <-ctx.Done():
			c.Close()
			return nil, nil, wire.ErrLost
		}
		return recs, f, err
	}
	for range 7 {
		victim.retryAt = nil
		must(t, victim.Sync())
		must(t, victim.Close())
	}
	if n := len(texts(victim, vm)); n != 12 {
		t.Errorf("%d of 12 messages", n)
	}
}
