package engine

import (
	"bytes"
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

const (
	codeA = "AAAAA-BBBBB-CCCCC-DDDDD"
	codeB = "EEEEE-FFFFF-GGGGG-HHHHH"
)

// hookDialer runs a function before the first put to a box, once.
type hookDialer struct {
	*fakeserver.Server
	box  [32]byte
	hook func()
}

type hookConn struct {
	wire.Conn
	d *hookDialer
}

func (d *hookDialer) Dial(ctx context.Context, server string, wake chan<- struct{}) (wire.Conn, error) {
	c, err := d.Server.Dial(ctx, server, wake)
	if err != nil {
		return nil, err
	}
	return &hookConn{c, d}, nil
}

func (c *hookConn) Put(ctx context.Context, r wire.PutReq) (*wire.Frame, error) {
	if h := c.d.hook; h != nil && r.Box == c.d.box {
		c.d.hook = nil
		h()
	}
	return c.Conn.Put(ctx, r)
}

// withHook makes the client's later connections run hook before the
// first put to box.
func withHook(c *client, srv *fakeserver.Server, box [32]byte, hook func()) {
	c.dropAll()
	c.dialer = &hookDialer{Server: srv, box: box, hook: hook}
}

// savedKey collects the key of step 3.
func savedKey(out *[]byte) func([]byte) error {
	return func(k []byte) error {
		*out = bytes.Clone(k)
		return nil
	}
}

func oldBoxID(c *client) [32]byte { return fcrypto.BoxKeys(c.acct().Master).ID }

func TestKeyChangeSecondDeviceFollows(t *testing.T) {
	srv := fakeserver.New(testInvite, codeB)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.SendText(ka, "before"))
	alice2 := open(t, srv, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	old := oldBoxID(alice)
	oldMaster := bytes.Clone(alice.acct().Master)

	var newKey []byte
	must(t, alice.ChangeKey(RekeyOptions{Reason: RekeyLeak, Invite: codeB, SaveKey: savedKey(&newKey)}))
	if srv.Exists(old) {
		t.Fatal("the old account box still exists")
	}
	if alice.Rekey() != nil || alice.acct().Stopped != "" || bytes.Equal(alice.acct().Master, oldMaster) {
		t.Fatal("the device does not use the new box")
	}
	pk, err := proto.ParseKey(newKey)
	must(t, err)
	if !bytes.Equal(pk.Secret, alice.acct().Master) {
		t.Fatal("the saved key is not the new master secret")
	}
	b := alice.Blob()
	if b.Invite != codeB || b.Moved || len(b.Entries()) != 1 || b.Name != "Alice" {
		t.Errorf("new blob: invite %q moved %v entries %d", b.Invite, b.Moved, len(b.Entries()))
	}
	if lines := alice.LeakChecklist(); len(lines) != 1 || !strings.Contains(lines[0], "contact replace") {
		t.Errorf("checklist: %q", lines)
	}

	// The second device makes a change it cannot store: it stops and
	// keeps the change.
	err = alice2.SetName("Alice B")
	if !errors.Is(err, ErrAccountStopped) {
		t.Fatalf("second device: %v", err)
	}
	if alice2.acct().Stopped == "" {
		t.Fatal("second device did not stop")
	}
	if !alice2.warned("sign in with the current account key") {
		t.Error("the user was not asked for the current key")
	}
	// It signs in with the new key: the history stays, the kept change
	// is offered.
	must(t, alice2.SignIn(newKey))
	if got := texts(alice2, ka); len(got) != 1 {
		t.Errorf("history after signing in again: %q", got)
	}
	lines := alice2.OfferLines()
	if len(lines) != 1 || !strings.Contains(lines[0], "Alice B") {
		t.Fatalf("offer: %q", lines)
	}
	if alice2.Blob().Name != "Alice" {
		t.Fatal("the offer was applied before the user agreed")
	}
	must(t, alice2.AcceptOffer())
	must(t, alice.Sync())
	if alice.Blob().Name != "Alice B" {
		t.Errorf("name after carrying over: %q", alice.Blob().Name)
	}
	// Both devices keep working with the chat.
	must(t, alice2.SendText(ka, "after"))
	must(t, bob.Sync())
	if got := texts(bob, kb); len(got) != 2 {
		t.Errorf("Bob sees %q", got)
	}
}

func TestKeyChangeStep4Conflict(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	carol := newClient(t, srv, "Carol")
	connect(t, alice, bob, "Bob", "Alice")
	alice2 := open(t, srv, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	kc, err := carol.NewContact("Alice", proto.ViaText, "")
	must(t, err)
	// Another device adds a chat right before the closing put.
	conflicted := false
	withHook(alice, srv, oldBoxID(alice), func() {
		conflicted = true
		if _, err := alice2.AddContact(kc, "Carol", proto.ViaText, ReplaceAsk); err != nil {
			t.Errorf("second device: %v", err)
		}
	})
	var newKey []byte
	must(t, alice.ChangeKey(RekeyOptions{Reason: RekeyLeak, SaveKey: savedKey(&newKey)}))
	if !conflicted || len(alice.Blob().Entries()) != 2 {
		t.Fatalf("the other device's change was not carried over: %d entries", len(alice.Blob().Entries()))
	}
	// The second device learns of the change and finds nothing to add.
	must(t, alice2.Sync())
	if alice2.acct().Stopped == "" {
		t.Fatal("second device still uses the old box")
	}
	must(t, alice2.SignIn(newKey))
	if alice2.acct().Offer != nil {
		t.Errorf("unexpected offer: %q", alice2.OfferLines())
	}
	if len(alice2.Blob().Entries()) != 2 {
		t.Errorf("second device: %d entries", len(alice2.Blob().Entries()))
	}
}

func TestKeyChangeInterruptedAndResumed(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	connect(t, alice, bob, "Bob", "Alice")
	home := alice.st.Home
	old := oldBoxID(alice)

	// Interrupted before step 3: the new box exists, the key is not saved.
	err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak})
	if !errors.Is(err, ErrSaveNewKey) {
		t.Fatalf("without SaveKey: %v", err)
	}
	first := alice.NewAccountKey()
	must(t, alice.Close())

	// A new process continues with the same new secret; the ok of the
	// closing blob is lost.
	alice = open(t, srv, home)
	if !bytes.Equal(alice.NewAccountKey(), first) {
		t.Fatal("the new secret was not kept")
	}
	withHook(alice, srv, old, func() { srv.DropOK = 1 })
	var newKey []byte
	err = alice.ChangeKey(RekeyOptions{SaveKey: savedKey(&newKey)})
	if err == nil {
		t.Fatal("the lost ok went unnoticed")
	}
	if !bytes.Equal(newKey, first) {
		t.Fatal("another key was saved")
	}
	if kc := alice.Rekey(); kc == nil || kc.Step != 4 || len(kc.CloseRecs) != 1 {
		t.Fatalf("state after the lost ok: %+v", alice.Rekey())
	}
	must(t, alice.Close())

	// Sync finishes it: the own closing blob is found, the box deleted.
	alice = open(t, srv, home)
	must(t, alice.Sync())
	if alice.Rekey() != nil || alice.acct().Stopped != "" {
		t.Fatalf("not finished: %+v stopped %q", alice.Rekey(), alice.acct().Stopped)
	}
	if srv.Exists(old) {
		t.Error("the old box was not deleted")
	}
	pk, _ := proto.ParseKey(first)
	if !bytes.Equal(alice.acct().Master, pk.Secret) || len(alice.Blob().Entries()) != 1 {
		t.Error("the device does not use the new box")
	}
	if alice.warned("stopped using the account") {
		t.Error("the own closing blob stopped the device")
	}
}

func TestKeyChangeStep2RefusedAndCancel(t *testing.T) {
	srv := fakeserver.New(testInvite, codeA)
	srv.DisableInvite(codeA)
	alice := newClient(t, srv, "Alice")
	old := oldBoxID(alice)
	var key []byte
	err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak, Invite: codeA, SaveKey: savedKey(&key)})
	if err == nil || !strings.Contains(Explain(err), "Nothing changed") {
		t.Fatalf("refused code: %v", err)
	}
	if kc := alice.Rekey(); kc == nil || kc.Step != 2 {
		t.Fatal("the change was not kept")
	}
	// Cancelled with the new box created but not yet closed.
	srv.AddInvite(codeA)
	err = alice.ChangeKey(RekeyOptions{Invite: codeA})
	if !errors.Is(err, ErrSaveNewKey) {
		t.Fatalf("second attempt: %v", err)
	}
	nk := fcrypto.BoxKeys(alice.Rekey().Master).ID
	if !srv.Exists(nk) {
		t.Fatal("no new box")
	}
	must(t, alice.CancelKeyChange())
	if srv.Exists(nk) || !srv.Exists(old) || alice.Rekey() != nil {
		t.Fatal("cancel did not delete the new box")
	}
	must(t, alice.SetName("Still Alice"))
}

// A change whose first put (the new account box) is refused with limit
// leaves every device on the old account (plan 8): nothing to save, and
// both devices keep writing to the old box.
func TestKeyChangeRefusedWithLimit(t *testing.T) {
	srv := fakeserver.New(testInvite, codeA)
	srv.SetBoxLimit(codeA, 0)
	alice := newClient(t, srv, "Alice")
	alice2 := open(t, srv, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	old := oldBoxID(alice)
	var key []byte
	err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak, Invite: codeA, SaveKey: savedKey(&key)})
	if err == nil || key != nil {
		t.Fatalf("a refused change: %v, key saved %v", err, key != nil)
	}
	if msg := Explain(err); !strings.Contains(msg, "out of space") || !strings.Contains(msg, "Nothing changed") {
		t.Errorf("the user was not told why: %v", msg)
	}
	must(t, alice.CancelKeyChange())
	for i, d := range []*client{alice, alice2} {
		must(t, d.Sync())
		if oldBoxID(d) != old || d.acct().Stopped != "" || d.Rekey() != nil {
			t.Fatalf("device %d left the old account", i+1)
		}
	}
	must(t, alice.SetName("Still Alice"))
	must(t, alice2.Sync())
	if alice2.Blob().Name != "Still Alice" {
		t.Errorf("the other device has %q", alice2.Blob().Name)
	}
}

func TestAccountMoveOnInviteRefusal(t *testing.T) {
	srv := fakeserver.New(testInvite, codeA, codeB)
	alice := open(t, srv, t.TempDir())
	must(t, alice.CreateAccount(testServer, codeA, "Alice"))
	alice2 := open(t, srv, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	old := oldBoxID(alice)
	srv.DisableInvite(codeA)
	err := alice.SetName("Alice M")
	if !errors.Is(err, ErrAccountCodeDisabled) {
		t.Fatalf("refused blob change: %v", err)
	}
	err = alice.ChangeKey(RekeyOptions{Reason: RekeyMove, SaveKey: savedKey(new([]byte))})
	if err == nil {
		t.Fatal("move without a code")
	}
	var newKey []byte
	must(t, alice.ChangeKey(RekeyOptions{Reason: RekeyMove, Invite: codeB, SaveKey: savedKey(&newKey)}))
	if srv.Exists(old) {
		t.Fatal("the old box remains")
	}
	b := alice.Blob()
	if b.Invite != codeB || b.Name != "Alice M" || len(alice.acct().Pending) != 0 {
		t.Errorf("after the move: invite %q name %q pending %d", b.Invite, b.Name, len(alice.acct().Pending))
	}
	if !alice.warned("cannot be closed") {
		t.Error("no warning about the refused closing blob")
	}
	// New chats use the new code.
	bob := newClient(t, srv, "Bob")
	connect(t, alice, bob, "Bob", "Alice")
	// The other device finds the box gone and follows.
	must(t, alice2.Sync())
	if alice2.acct().Stopped == "" {
		t.Fatal("second device did not stop")
	}
	must(t, alice2.SignIn(newKey))
	if n := len(alice2.Blob().Entries()); n != 1 || alice2.Blob().Name != "Alice M" {
		t.Errorf("second device: %d entries, name %q", n, alice2.Blob().Name)
	}
}

func TestOtherDeviceClosedFirst(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	alice2 := open(t, srv, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak})
	if !errors.Is(err, ErrSaveNewKey) {
		t.Fatal(err)
	}
	nk := fcrypto.BoxKeys(alice.Rekey().Master).ID
	// The second device closes the old box with its own change, but has
	// not deleted it yet.
	ok := fcrypto.BoxKeys(alice2.acct().Master)
	moved := alice2.Blob().Clone()
	moved.Rev++
	moved.Moved = true
	srv.Inject(ok.ID, fcrypto.Seal(ok, fcrypto.Pad(moved.Encode())))
	err = alice.ChangeKey(RekeyOptions{SaveKey: savedKey(new([]byte))})
	if !errors.Is(err, ErrOtherDeviceChanged) {
		t.Fatalf("got %v", err)
	}
	if srv.Exists(nk) || alice.Rekey() != nil || alice.acct().Stopped == "" {
		t.Error("the new box was not deleted, or the device did not stop")
	}
}

func TestOldBoxGoneAsksTheUser(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak})
	if !errors.Is(err, ErrSaveNewKey) {
		t.Fatal(err)
	}
	srv.DeleteBox(oldBoxID(alice))
	alice.dropAll()
	var key []byte
	err = alice.ChangeKey(RekeyOptions{SaveKey: savedKey(&key)})
	if !errors.Is(err, ErrAskOtherKey) {
		t.Fatalf("got %v", err)
	}
	must(t, alice.ChangeKey(RekeyOptions{SaveKey: savedKey(&key), NoOtherKey: true}))
	if alice.acct().Stopped != "" || alice.Blob() == nil || alice.Refused(testServer) {
		t.Fatal("not finished")
	}
	must(t, alice.SetName("Alice N"))
	if alice.Blob().Rev != 2 {
		t.Errorf("rev %d", alice.Blob().Rev)
	}
}

func TestRestoreFromLocalCopy(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	carol := newClient(t, srv, "Carol")
	connect(t, alice, bob, "Bob", "Alice")
	alice2 := open(t, srv, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	alice2.dropAll()
	// Device 1 adds a chat that device 2 never sees; then someone
	// deletes the account box.
	kc, err := carol.NewContact("Alice", proto.ViaText, "")
	must(t, err)
	_, err = alice.AddContact(kc, "Carol", proto.ViaText, ReplaceAsk)
	must(t, err)
	alice.dropAll()
	srv.DeleteBox(oldBoxID(alice))
	must(t, alice2.Sync())
	if alice2.acct().Stopped == "" {
		t.Fatal("device 2 did not stop")
	}
	err = alice2.ChangeKey(RekeyOptions{Reason: RekeyRestore, SaveKey: savedKey(new([]byte))})
	if err == nil || !strings.Contains(err.Error(), "--no-other-key") {
		t.Fatalf("restore did not ask first: %v", err)
	}
	var newKey []byte
	must(t, alice2.ChangeKey(RekeyOptions{Reason: RekeyRestore, NoOtherKey: true, SaveKey: savedKey(&newKey)}))
	if len(alice2.Blob().Entries()) != 1 {
		t.Fatalf("restored blob: %d entries", len(alice2.Blob().Entries()))
	}
	// Device 1 signs in to the restored account: Carol's chat is offered.
	must(t, alice.Sync())
	must(t, alice.SignIn(newKey))
	lines := alice.OfferLines()
	if len(lines) != 1 || !strings.Contains(lines[0], "Carol") {
		t.Fatalf("offer: %q", lines)
	}
	must(t, alice.AcceptOffer())
	must(t, alice2.Sync())
	if len(alice2.Blob().Entries()) != 2 {
		t.Errorf("after carrying over: %d entries", len(alice2.Blob().Entries()))
	}
}

func TestSignInToAnotherAccountRefused(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	connect(t, alice, bob, "Bob", "Alice")
	dave := newClient(t, srv, "Dave")
	srv.DeleteBox(oldBoxID(alice))
	alice.dropAll()
	must(t, alice.Sync())
	master := bytes.Clone(alice.acct().Master)
	err := alice.SignIn(dave.AccountKey())
	if err == nil || !strings.Contains(Explain(err), "new --home") {
		t.Fatalf("got %v", err)
	}
	if !bytes.Equal(alice.acct().Master, master) {
		t.Error("the old account was not kept")
	}
}

func TestBlobDiff(t *testing.T) {
	from := proto.NewBlob("A", codeA)
	en := &proto.ChatEntry{Usable: true, Secret: fcrypto.Random(32), Server: testServer, Me: fcrypto.Random(16),
		Title: "Bob", Kind: proto.EntryDirect, Via: proto.ViaScan, Created: 1, Gen: 2}
	from.Chats = append(from.Chats, en)
	to := from.Clone()
	to.Name = "B"
	to.Chats[0].Left = true
	to.Chats[0].Via = proto.ViaText
	added := en.Clone()
	added.Secret = fcrypto.Random(32)
	added.Title = "Carol"
	to.Chats = append(to.Chats, added)
	changes := blobDiff(from, to)
	if len(changes) != 3 || changes[0].Op != "name" || changes[1].Op != "set" || changes[2].Op != "readd" {
		t.Fatalf("changes: %+v", changes)
	}
	// Applied to a blob that already holds another change.
	target := from.Clone()
	target.Rev = 7
	for _, c := range changes {
		applyChange(target, c)
	}
	if target.Name != "B" || !target.Chats[0].Left || target.Chats[0].Via != proto.ViaText || len(target.Chats) != 2 {
		t.Errorf("applied: %s", target.Encode())
	}
}

// Two devices that hold different blobs after the server lost records
// agree again (plan 8): the device whose blob was lost takes the other's
// lower rev and adds back the chats it lacks, and then neither writes
// anything more, to the account box or to a chat.
func TestDevicesAgreeAfterLostRecords(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	carol := newClient(t, srv, "Carol")
	ab, _ := connect(t, alice, bob, "Bob", "Alice")
	alice2 := open(t, srv, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	must(t, alice2.Sync())
	acct := oldBoxID(alice)
	backup := srv.Head(acct)
	ac, _ := connect(t, alice, carol, "Carol", "Alice")
	srv.RestoreBackup(acct, backup)

	must(t, alice2.SetName("Alice two"))
	for range 3 {
		must(t, alice.Sync())
		must(t, alice2.Sync())
	}
	for i, d := range []*client{alice, alice2} {
		titles := map[string]bool{}
		for _, en := range d.Blob().Entries() {
			titles[en.Title] = true
		}
		if d.Blob().Name != "Alice two" || !titles["Bob"] || !titles["Carol"] {
			t.Fatalf("device %d: name %q, chats %v", i+1, d.Blob().Name, titles)
		}
		if d.st.Chats[ab] == nil || d.st.Chats[ac] == nil {
			t.Fatalf("device %d does not follow both chats", i+1)
		}
	}
	heads := func() [3]uint64 {
		return [3]uint64{srv.Head(acct), srv.Head(fcrypto.BoxKeys(alice.st.Chats[ab].Secret).ID),
			srv.Head(fcrypto.BoxKeys(alice.st.Chats[ac].Secret).ID)}
	}
	before := heads()
	for range 3 {
		must(t, alice.Sync())
		must(t, alice2.Sync())
	}
	if after := heads(); after != before {
		t.Errorf("the devices keep writing: heads %v, then %v", before, after)
	}
	// the mark belongs to the old box: a new account box starts without it
	if alice.acct().LostMark == 0 {
		t.Fatal("no loss was recorded")
	}
	must(t, alice.ChangeKey(RekeyOptions{Reason: RekeyLeak, SaveKey: savedKey(new([]byte))}))
	if m := alice.acct().LostMark; m != 0 {
		t.Errorf("the new account box kept the old box's loss mark %d", m)
	}
}

// A blob with moved stops the device whatever its rev, a lower one too
// (plan 8; draft, "Changing the Master Secret").
func TestMovedBlobWithALowerRevStops(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	for _, n := range []string{"A1", "A2", "A3"} {
		must(t, alice.SetName(n))
	}
	k := fcrypto.BoxKeys(alice.acct().Master)
	moved := alice.Blob().Clone()
	moved.Rev = 1
	moved.Moved = true
	srv.Inject(k.ID, fcrypto.Seal(k, fcrypto.Pad(moved.Encode())))
	must(t, alice.Sync())
	if alice.acct().Stopped == "" {
		t.Fatalf("rev %d after rev %d did not stop the device", moved.Rev, alice.acct().HighRev)
	}
}

// Two devices change the master secret at the same time: one wins, the
// other stops, and after its user enters the winner's key both use one
// account with every chat (plan, section 8, "Accounts").
func TestTwoDevicesChangeTheKeyAtOnce(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	alice2 := open(t, srv, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	devices := []*client{alice, alice2}
	keys := make([][]byte, 2)
	for i, d := range devices {
		if err := d.ChangeKey(RekeyOptions{Reason: RekeyLeak}); !errors.Is(err, ErrSaveNewKey) {
			t.Fatal(err)
		}
		keys[i] = d.AccountKey()
	}
	// both users saved their key and go on at the same moment
	errs := make([]error, 2)
	var wg sync.WaitGroup
	for i, d := range devices {
		wg.Add(1)
		go func() { defer wg.Done(); errs[i] = d.ChangeKey(RekeyOptions{SaveKey: savedKey(&keys[i])}) }()
	}
	wg.Wait()
	won, lost := -1, -1
	for i, err := range errs {
		switch {
		case err == nil:
			won = i
		case errors.Is(err, ErrOtherDeviceChanged):
			lost = i
		default:
			t.Fatalf("device %d: %v", i, err)
		}
	}
	if won < 0 || lost < 0 {
		t.Fatalf("expected one winner and one loser: %v", errs)
	}
	w, l := devices[won], devices[lost]
	if l.acct().Stopped == "" || l.Rekey() != nil {
		t.Fatal("the losing device did not stop")
	}
	must(t, l.SignIn(w.AccountKey()))
	if !bytes.Equal(l.AccountKey(), w.AccountKey()) {
		t.Fatal("the devices use different accounts")
	}
	must(t, l.SetName("Alice again"))
	must(t, w.Sync())
	if w.Blob().Name != "Alice again" {
		t.Errorf("the change did not arrive: %q", w.Blob().Name)
	}
	for _, d := range devices {
		if d.Chat(ka) == nil || d.Entry(ka) == nil {
			t.Error("a device lost the chat")
		}
	}
}

// Cancelling a change whose closing blob was stored, its ok lost: the new
// box is the account by now and must stay.
func TestCancelAfterTheOldBoxWasClosed(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	withHook(alice, srv, oldBoxID(alice), func() { srv.DropOK = 1 })
	var key []byte
	if err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak, SaveKey: savedKey(&key)}); err == nil {
		t.Fatal("the answer was not lost")
	}
	must(t, alice.Close())
	alice = open(t, srv, alice.st.Home)
	newBox := alice.newAccountKeys().ID
	if err := alice.CancelKeyChange(); err == nil {
		t.Error("cancelled after the old box was closed")
	}
	if !srv.Exists(newBox) {
		t.Fatal("the only account box in use was deleted")
	}
	must(t, alice.ChangeKey(RekeyOptions{Reason: RekeyLeak, SaveKey: savedKey(&key)}))
	if !bytes.Equal(alice.AccountKey(), key) {
		t.Error("the change did not end with the saved key")
	}
}

// What the user carries over is not taken for the changes of a blob whose
// answer was lost.
func TestCarryOverAfterLostAnswer(t *testing.T) {
	srv := fakeserver.New(testInvite, codeB)
	alice, bob, carol := newClient(t, srv, "Alice"), newClient(t, srv, "Bob"), newClient(t, srv, "Carol")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	alice2 := open(t, srv, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	key, err := carol.NewContact("Alice", proto.ViaScan, "")
	must(t, err)
	var newKey []byte
	withHook(alice2, srv, oldBoxID(alice2), func() {
		must(t, alice.ChangeKey(RekeyOptions{Reason: RekeyLeak, Invite: codeB, SaveKey: savedKey(&newKey)}))
	})
	if _, err := alice2.AddContact(key, "Carol", proto.ViaScan, ReplaceAsk); err == nil {
		t.Fatal("the chat was added to the closed account box")
	}
	must(t, alice2.SignIn(newKey))
	if len(alice2.OfferLines()) != 1 {
		t.Fatalf("offer %q", alice2.OfferLines())
	}
	srv.DropOK = 1
	if err := alice2.RenameContact(ka, "Bobby"); err == nil {
		t.Fatal("the answer was not lost")
	}
	must(t, alice2.AcceptOffer())
	must(t, alice2.Sync())
	var titles []string
	for _, en := range alice2.Blob().Entries() {
		titles = append(titles, en.Title)
	}
	slices.Sort(titles)
	if !slices.Equal(titles, []string{"Bobby", "Carol"}) {
		t.Errorf("the account lists %q", titles)
	}
}

// A change that was dropped stays dropped: the answer to the deletion of
// its new box is lost, or the server cannot be reached, and no later sync
// goes on and deletes the old box as well.
func TestCancelWhoseAnswerIsLost(t *testing.T) {
	for _, c := range []string{"answer lost", "server down", "box gone, no other box"} {
		t.Run(c, func(t *testing.T) {
			srv := fakeserver.New(testInvite)
			alice := newClient(t, srv, "Alice")
			accountKey := alice.AccountKey()
			old := oldBoxID(alice)
			if c != "answer lost" {
				// stopped with the new box made and nothing asked of the old one
				if err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak}); !errors.Is(err, ErrSaveNewKey) {
					t.Fatal(err)
				}
			} else {
				srv.RefusePut = func(id [32]byte) string {
					if id == old {
						return "bad" // step 4 does not get through
					}
					return ""
				}
				var key []byte
				if err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak, SaveKey: savedKey(&key)}); err == nil || alice.Rekey().Step != 4 {
					t.Fatalf("step %d: %v", alice.Rekey().Step, err)
				}
				srv.RefusePut = nil
			}
			fresh := fcrypto.BoxKeys(alice.Rekey().Master).ID
			must(t, alice.Close())

			if c == "server down" {
				alice.dialer = deadDialer{}
			} else {
				alice.dialer = &editDialer{Server: srv, del: func(r wire.DelReq) error {
					if r.Box == fresh {
						return wire.ErrLost
					}
					return nil
				}}
			}
			err := alice.CancelKeyChange()
			if err == nil || !strings.Contains(Advice(err), "is dropped") {
				t.Fatalf("cancel: %v (%s)", err, Advice(err))
			}
			if alice.Rekey() == nil || !alice.Rekey().Cancelled || alice.NewAccountKey() != nil {
				t.Fatalf("not kept as dropped: %+v", alice.Rekey())
			}
			must(t, alice.Close())
			if c == "box gone, no other box" {
				srv.DeleteBox(old) // by another device's own change
			}

			alice = open(t, srv, alice.st.Home)
			err = alice.Sync()
			if alice.Rekey() != nil || srv.Exists(fresh) {
				t.Errorf("after a sync (%v): %+v, new box %v", err, alice.Rekey(), srv.Exists(fresh))
			}
			if c == "box gone, no other box" {
				if alice.warned("cancel this change") || !alice.warned("sign in with the current account key") {
					t.Errorf("warnings %q", alice.warnings)
				}
				return
			}
			must(t, err)
			must(t, alice.SetName("Still Alice"))
			second := open(t, srv, t.TempDir())
			must(t, second.SignIn(accountKey))
			if second.Blob().Name != "Still Alice" || !srv.Exists(old) {
				t.Error("the account is not in use any more")
			}
		})
	}
}

// A new change after a dropped one starts anew, with another key.
func TestChangeAfterADroppedOne(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	if err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak}); !errors.Is(err, ErrSaveNewKey) {
		t.Fatal(err)
	}
	first := bytes.Clone(alice.Rekey().Master)
	must(t, alice.Close())
	alice.dialer = deadDialer{}
	if err := alice.CancelKeyChange(); err == nil {
		t.Fatal("cancelled without the server")
	}
	must(t, alice.Close())
	alice = open(t, srv, alice.st.Home)
	var key []byte
	must(t, alice.ChangeKey(RekeyOptions{Reason: RekeyLeak, SaveKey: savedKey(&key)}))
	if bytes.Equal(alice.acct().Master, first) || srv.Exists(fcrypto.BoxKeys(first).ID) || !srv.Exists(oldBoxID(alice)) {
		t.Error("the dropped change went on")
	}
	if len(key) == 0 {
		t.Error("no new change was made")
	}
}

// closeUnanswered returns an account whose closing blob (step 4) is
// stored while its answer was lost, and the ids of its two boxes.
func closeUnanswered(t *testing.T) (srv *fakeserver.Server, alice *client, old, fresh [32]byte) {
	srv = fakeserver.New(testInvite)
	alice = newClient(t, srv, "Alice")
	old = oldBoxID(alice)
	withHook(alice, srv, old, func() { srv.DropOK = 1 })
	var key []byte
	if err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak, SaveKey: savedKey(&key)}); err == nil {
		t.Fatal("the answer was not lost")
	}
	fresh = fcrypto.BoxKeys(alice.Rekey().Master).ID
	must(t, alice.Close())
	return srv, open(t, srv, alice.st.Home), old, fresh
}

// badLink is a server behind a bad link: the first dials fail, then the
// first requests of as many connections end in getErr, or the connections
// are closed before hi.
type badLink struct {
	*editDialer
	dials, gets, refusals int
}

type badConn struct {
	wire.Conn
	d *badLink
}

func (d *badLink) Dial(ctx context.Context, s string, w chan<- struct{}) (wire.Conn, error) {
	if d.dials > 0 {
		d.dials--
		return nil, errors.New("network is unreachable")
	}
	c, err := d.editDialer.Dial(ctx, s, w)
	if err != nil {
		return nil, err
	}
	return &badConn{c, d}, nil
}

func (c *badConn) fail() error {
	switch {
	case c.d.gets > 0:
		c.d.gets--
		c.Conn.Close()
		return wire.ErrLost
	case c.d.refusals > 0:
		c.d.refusals--
		c.Conn.Close()
		return wire.ErrNotAccepted
	}
	return nil
}

func (c *badConn) Get(ctx context.Context, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
	if err := c.fail(); err != nil {
		return nil, nil, err
	}
	return c.Conn.Get(ctx, r)
}

func (c *badConn) Del(ctx context.Context, r wire.DelReq) error {
	if err := c.fail(); err != nil {
		return err
	}
	return c.Conn.Del(ctx, r)
}

// The new box is not deleted before the server has shown that the old one
// is open, whatever the link does: here it is closed, and only the answer
// had been lost.
func TestCancelOnABadLinkKeepsTheAccount(t *testing.T) {
	for name, link := range map[string]badLink{
		"a dial fails": {dials: 1}, "an answer is lost": {gets: 1}, "refused for a while": {refusals: 3}, "down": {dials: 9},
	} {
		t.Run(name, func(t *testing.T) {
			srv, alice, old, fresh := closeUnanswered(t)
			link.editDialer = &editDialer{Server: srv}
			alice.dialer = &link
			if err := alice.CancelKeyChange(); err == nil {
				t.Error("the change was dropped")
			}
			if !srv.Exists(fresh) {
				t.Fatal("the only open account box was deleted")
			}
			must(t, alice.Close())
			alice = open(t, srv, alice.st.Home)
			must(t, alice.SyncRetry())
			if alice.Rekey() != nil || oldBoxID(alice) != fresh || srv.Exists(old) || alice.Stopped() != "" {
				t.Errorf("not finished: stopped %q, %q", alice.Stopped(), alice.warnings)
			}
			must(t, alice.SetName("Still Alice"))
		})
	}
}

// The wish to drop a change is kept while the server cannot be asked: the
// next sync drops it, unless the user goes on with it.
func TestCancelIsKeptForTheNextSync(t *testing.T) {
	for _, goOn := range []bool{false, true} {
		srv := fakeserver.New(testInvite)
		alice := newClient(t, srv, "Alice")
		old := oldBoxID(alice)
		srv.RefusePut = func(id [32]byte) string {
			if id == old {
				return "bad" // step 4 does not get through
			}
			return ""
		}
		var key []byte
		if err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak, SaveKey: savedKey(&key)}); err == nil || len(alice.Rekey().CloseRecs) == 0 {
			t.Fatalf("step 4 got through: %v", err)
		}
		srv.RefusePut = nil
		fresh := fcrypto.BoxKeys(alice.Rekey().Master).ID
		must(t, alice.Close())
		alice.dialer = deadDialer{}
		if err := alice.CancelKeyChange(); err == nil || !strings.Contains(Advice(err), "next sync") {
			t.Fatalf("cancel: %v (%s)", err, Advice(err))
		}
		must(t, alice.Close())
		alice = open(t, srv, alice.st.Home)
		if goOn {
			must(t, alice.ChangeKey(RekeyOptions{}))
		} else {
			must(t, alice.Sync())
		}
		if srv.Exists(old) == goOn || srv.Exists(fresh) != goOn || alice.Rekey() != nil || alice.Stopped() != "" {
			t.Errorf("go on %v: old %v, new %v, stopped %q", goOn, srv.Exists(old), srv.Exists(fresh), alice.Stopped())
		}
	}
}

// A server that accepts nothing for a while does not make the client
// forget a new box that is still there.
func TestCancelWhileTheServerIsInTrouble(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	if err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak}); !errors.Is(err, ErrSaveNewKey) {
		t.Fatal(err)
	}
	old, fresh := oldBoxID(alice), fcrypto.BoxKeys(alice.Rekey().Master).ID
	must(t, alice.Close())
	alice = open(t, srv, alice.st.Home)
	alice.dialer = &badLink{editDialer: &editDialer{Server: srv}, refusals: 9}
	if err := alice.CancelKeyChange(); err == nil {
		t.Error("said to be done")
	}
	must(t, alice.Close())
	alice = open(t, srv, alice.st.Home)
	must(t, alice.SyncRetry())
	if srv.Exists(fresh) || !srv.Exists(old) || alice.Rekey() != nil || alice.Stopped() != "" {
		t.Errorf("new box %v, old box %v, stopped %q", srv.Exists(fresh), srv.Exists(old), alice.Stopped())
	}
}

// Another device finished a change of its own meanwhile: the user is
// asked, and may then drop this one.
func TestCancelWithTheOldBoxGone(t *testing.T) {
	srv, alice, old, fresh := closeUnanswered(t)
	srv.DeleteBox(old)
	if err := alice.CancelKeyChange(); !errors.Is(err, ErrAskOtherKey) {
		t.Fatalf("cancel: %v", err)
	}
	if !srv.Exists(fresh) {
		t.Fatal("the new box was deleted before the user was asked")
	}
	must(t, alice.Sync())
	if !srv.Exists(fresh) || alice.Rekey() == nil {
		t.Fatal("a sync dropped the change before the user answered")
	}
	must(t, alice.CancelKeyChange())
	if srv.Exists(fresh) || alice.Rekey() != nil {
		t.Error("the change was not dropped")
	}
}

// deadDialer reaches no server.
type deadDialer struct{}

func (deadDialer) Dial(context.Context, string, chan<- struct{}) (wire.Conn, error) {
	return nil, errors.New("no route")
}

// A dropped change whose new box is not deleted yet does not keep the
// user from signing in with the key another device made.
func TestSignInWithADroppedChange(t *testing.T) {
	srv := fakeserver.New(testInvite, codeB)
	alice := newClient(t, srv, "Alice")
	alice2 := open(t, srv, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	if err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak}); !errors.Is(err, ErrSaveNewKey) {
		t.Fatal(err)
	}
	must(t, alice.Close())
	var key []byte
	must(t, alice2.ChangeKey(RekeyOptions{Reason: RekeyLeak, Invite: codeB, SaveKey: savedKey(&key)}))
	alice = open(t, srv, alice.st.Home)
	alice.dialer = deadDialer{}
	if err := alice.CancelKeyChange(); err == nil || !alice.Rekey().Cancelled {
		t.Fatalf("cancel: %v", err)
	}
	alice.acct().Stopped = "the account box no longer exists" // as a sync finds it
	must(t, alice.Save())
	must(t, alice.Close())
	alice = open(t, srv, alice.st.Home)
	must(t, alice.SignIn(key))
	if !bytes.Equal(alice.AccountKey(), key) || alice.Stopped() != "" {
		t.Errorf("stopped %q", alice.Stopped())
	}
}

// A server that says more follows in the new account box, and sends
// nothing new, does not hold the change for ever.
func TestNewBoxWithMoreForever(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	if err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak}); !errors.Is(err, ErrSaveNewKey) {
		t.Fatal(err)
	}
	fresh := alice.newAccountKeys().ID
	must(t, alice.Close())
	gets := 0
	alice.dialer = &editDialer{Server: srv, get: func(r wire.GetReq, recs []wire.Rec, f *wire.Frame) []wire.Rec {
		if r.Box == fresh {
			gets++
			f.More = gets < 100
		}
		return recs
	}}
	s, err := alice.accountConn()
	must(t, err)
	if _, _, _, err := alice.readNewAccountBox(s); !errors.Is(err, errEmptyAnswer) || gets > 3 {
		t.Errorf("%v after %d answers", err, gets)
	}
}

// The new box is gone before the old one is closed, or after: the old one
// is not touched without it, and the change can be dropped.
func TestNewBoxGone(t *testing.T) {
	for _, c := range []string{"old box open", "old box closed", "both gone"} {
		t.Run(c, func(t *testing.T) {
			var srv *fakeserver.Server
			var alice *client
			var old, fresh [32]byte
			var key []byte
			if c == "old box closed" {
				srv, alice, old, fresh = closeUnanswered(t)
			} else {
				srv = fakeserver.New(testInvite)
				alice = newClient(t, srv, "Alice")
				if err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak}); !errors.Is(err, ErrSaveNewKey) {
					t.Fatal(err)
				}
				old, fresh = oldBoxID(alice), fcrypto.BoxKeys(alice.Rekey().Master).ID
			}
			srv.DeleteBox(fresh)
			if c == "both gone" {
				srv.DeleteBox(old)
			}
			again := func() {
				must(t, alice.Close())
				alice = open(t, srv, alice.st.Home)
			}
			again()
			o := RekeyOptions{SaveKey: savedKey(&key), NoOtherKey: c == "both gone"}
			want := errNewBoxGone
			if c == "both gone" {
				want = errNewBoxRefused
			}
			if err := alice.ChangeKey(o); !errors.Is(err, want) {
				t.Errorf("change: %v", err)
			}
			if c != "both gone" && !srv.Exists(old) {
				t.Fatal("the last account box was deleted")
			}
			again()
			err := alice.CancelKeyChange()
			if c == "both gone" {
				// a server that accepts nothing may only be in trouble: one
				// more try is made, by the restore below
				if err == nil || !alice.Rekey().Cancelled {
					t.Fatalf("cancel: %v", err)
				}
			} else if err != nil || alice.Rekey() != nil {
				t.Fatalf("cancel: %v", err)
			}
			again()
			o = RekeyOptions{Reason: RekeyLeak, SaveKey: savedKey(&key)}
			if c != "old box open" {
				o.Reason, o.NoOtherKey = RekeyRestore, true
			}
			must(t, alice.ChangeKey(o))
			must(t, alice.SetName("Alice again"))
			if !bytes.Equal(alice.AccountKey(), key) || alice.Stopped() != "" {
				t.Errorf("stopped %q", alice.Stopped())
			}
		})
	}
}

// A chat added while the new key waits to be saved is in the new account
// also when the old box went before step 4.
func TestChatAddedBeforeTheOldBoxWent(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, bob := newClient(t, srv, "Alice"), newClient(t, srv, "Bob")
	if err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak}); !errors.Is(err, ErrSaveNewKey) {
		t.Fatal(err)
	}
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	srv.DeleteBox(oldBoxID(alice))
	alice.dropAll()
	var key []byte
	must(t, alice.ChangeKey(RekeyOptions{SaveKey: savedKey(&key), NoOtherKey: true}))
	other := open(t, srv, t.TempDir())
	must(t, other.SignIn(key))
	if other.Entry(ka) == nil {
		t.Error("the new account lacks the chat")
	}
}

// The closing blob is stored only after the change was dropped, and the
// deletion of the new box failed: the change is finished.
func TestClosedAfterTheChangeWasDropped(t *testing.T) {
	for _, gone := range []bool{false, true} {
		srv := fakeserver.New(testInvite)
		alice := newClient(t, srv, "Alice")
		old := oldBoxID(alice)
		srv.RefusePut = func(id [32]byte) string {
			if id == old {
				return "bad"
			}
			return ""
		}
		var key []byte
		if err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak, SaveKey: savedKey(&key)}); err == nil {
			t.Fatal("step 4 got through")
		}
		srv.RefusePut = nil
		late := alice.Rekey().CloseRecs[0]
		ok := alice.accountKeys()
		fresh := fcrypto.BoxKeys(alice.Rekey().Master).ID
		must(t, alice.Close())
		alice = open(t, srv, alice.st.Home)
		alice.dialer = &editDialer{Server: srv, del: func(r wire.DelReq) error { return wire.ErrLost }}
		if !gone {
			alice.dialer = &badLink{editDialer: &editDialer{Server: srv}}
			alice.Rekey().Cancelled = true // dropped, the deletion not sent
			must(t, alice.Save())
		} else if err := alice.CancelKeyChange(); err == nil {
			t.Fatal("the answer was not lost")
		}
		must(t, alice.Close())
		c, err := srv.Dial(context.Background(), testServer, make(chan struct{}, 1))
		must(t, err)
		if _, err := c.Put(context.Background(), wire.PutReq{Box: ok.ID, Token: ok.Token, Record: late}); err != nil {
			t.Fatal(err)
		}
		alice = open(t, srv, alice.st.Home)
		must(t, alice.Sync())
		if !gone {
			if !srv.Exists(fresh) || srv.Exists(old) || alice.Rekey() != nil || oldBoxID(alice) != fresh {
				t.Errorf("not finished: new box %v, old box %v", srv.Exists(fresh), srv.Exists(old))
			}
			continue
		}
		if !srv.Exists(old) {
			t.Error("the old box was deleted without a new one")
		}
		must(t, alice.CancelKeyChange())
		if alice.Stopped() == "" {
			t.Error("goes on in a closed box")
		}
		must(t, alice.ChangeKey(RekeyOptions{Reason: RekeyRestore, NoOtherKey: true, SaveKey: savedKey(&key)}))
	}
}

// Known to be closed already, the change is kept however often the user
// cancels, with the server there or not.
func TestCancelAgainAfterTheOldBoxWasClosed(t *testing.T) {
	srv, alice, _, fresh := closeUnanswered(t)
	for i, d := range []wire.Dialer{srv, srv, deadDialer{}} {
		must(t, alice.Close())
		alice = open(t, srv, alice.st.Home)
		alice.dialer = d
		if err := alice.CancelKeyChange(); err == nil || i < 2 && !errors.Is(err, errRekeyClosed) {
			t.Errorf("cancel %d: %v", i+1, err)
		}
		if alice.Rekey() == nil || !srv.Exists(fresh) {
			t.Fatalf("cancel %d dropped the account", i+1)
		}
	}
	must(t, alice.Close())
	alice = open(t, srv, alice.st.Home)
	must(t, alice.Sync())
	if alice.Rekey() != nil || oldBoxID(alice) != fresh || alice.Stopped() != "" {
		t.Errorf("not finished, stopped %q", alice.Stopped())
	}
}

// A server that accepts nothing for a while, with the old box closed and
// the new one there, does not make one --cancel forget the account.
func TestCancelInStep5WhileTheServerIsInTrouble(t *testing.T) {
	srv, alice, _, fresh := closeUnanswered(t)
	if err := alice.CancelKeyChange(); !errors.Is(err, errRekeyClosed) {
		t.Fatal(err)
	}
	again := func(refusals int) {
		must(t, alice.Close())
		alice = open(t, srv, alice.st.Home)
		alice.dialer = &badLink{editDialer: &editDialer{Server: srv}, refusals: refusals}
	}
	again(9)
	if err := alice.CancelKeyChange(); err == nil || alice.Rekey() == nil || !strings.Contains(Advice(err), "is kept") {
		t.Fatalf("cancel: %v (%s)", err, Advice(err))
	}
	again(0)
	// the server answers again, but the change is not finished yet
	_, err := alice.rekeyConn()
	must(t, err)
	again(9)
	if err := alice.CancelKeyChange(); err == nil || alice.Rekey() == nil {
		t.Fatalf("dropped at the first refusal of new trouble: %v", err)
	}
	again(0)
	must(t, alice.SyncRetry())
	if alice.Rekey() != nil || oldBoxID(alice) != fresh || alice.Stopped() != "" {
		t.Errorf("not finished, stopped %q", alice.Stopped())
	}
}

// Both boxes gone in step 5: the second --cancel drops the change, and a
// new account box can be made.
func TestCancelInStep5WithBothBoxesGone(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	if err := alice.ChangeKey(RekeyOptions{Reason: RekeyLeak}); !errors.Is(err, ErrSaveNewKey) {
		t.Fatal(err)
	}
	srv.DeleteBox(fcrypto.BoxKeys(alice.Rekey().Master).ID)
	srv.DeleteBox(oldBoxID(alice))
	var key []byte
	again := func() {
		must(t, alice.Close())
		alice = open(t, srv, alice.st.Home)
	}
	for range 2 {
		again()
		if err := alice.ChangeKey(RekeyOptions{SaveKey: savedKey(&key), NoOtherKey: true}); !errors.Is(err, errNewBoxRefused) {
			t.Fatal(err)
		}
	}
	if alice.Rekey().Step != 5 {
		t.Fatalf("step %d", alice.Rekey().Step)
	}
	again()
	if err := alice.CancelKeyChange(); err == nil {
		t.Error("dropped at once")
	}
	again()
	must(t, alice.CancelKeyChange())
	again()
	must(t, alice.ChangeKey(RekeyOptions{Reason: RekeyRestore, NoOtherKey: true, SaveKey: savedKey(&key)}))
	if !bytes.Equal(alice.AccountKey(), key) {
		t.Error("another key than the saved one")
	}
}
