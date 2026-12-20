package engine

// Files under stress (plan, section 8, "Files"): a quota used up
// mid-file with a fake part written meanwhile, a connection lost mid-send
// and a restart, two sends into one chat at the same time, and a file
// over 2 GB. Each received file must equal the
// sent one.

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

// patternFile writes a file of n bytes in which every byte depends on its
// offset, so that parts swapped or repeated are caught.
func patternFile(t *testing.T, name string, n int, salt byte) (string, []byte) {
	t.Helper()
	data := make([]byte, n)
	for i := range data {
		data[i] = byte(i*31) ^ byte(i>>16) ^ salt
	}
	path := filepath.Join(t.TempDir(), name)
	must(t, os.WriteFile(path, data, 0o600))
	return path, data
}

// received downloads the file message called name in chat key and
// returns its bytes.
func received(t *testing.T, c *client, key, name string) []byte {
	t.Helper()
	must(t, c.Sync())
	local, err := c.GetFile(key, fileMsg(t, c, key, name))
	must(t, err)
	got, err := os.ReadFile(local)
	must(t, err)
	return got
}

// partsTo counts the puts into box id and calls f with each count.
func partsTo(srv *fakeserver.Server, id [32]byte, f func(n int) string) {
	n := 0
	srv.RefusePut = func(box [32]byte) string {
		if box != id {
			return ""
		}
		n++
		return f(n)
	}
}

func TestFileQuotaUsedUpMidFile(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	path, data := patternFile(t, "big.bin", 3*proto.PartSize+12345, 1)
	partsTo(srv, filesKeys(alice.st.Chats[ka].Secret).ID, func(n int) string {
		if n > 2 {
			return "limit" // the code's quota is used up after two parts
		}
		return ""
	})
	if err := alice.SendFile(ka, path); err == nil {
		t.Fatal("the upload finished with the quota used up")
	}
	must(t, bob.Sync())
	if msgs, _ := bob.Messages(kb); len(msgs) > 0 && msgs[len(msgs)-1].Msg.File != nil {
		t.Fatal("a file message was written before every part was stored")
	}
	// meanwhile someone who knows the chat's key writes a fake part of
	// this very file: it is skipped, not taken for the real one
	u := alice.acct().Uploads[0]
	fk := filesKeys(alice.st.Chats[ka].Secret)
	srv.RefusePut = nil // the owner raised the quota
	srv.Inject(fk.ID, fcrypto.Seal(fk, proto.FilePart(u.FileID, 2, []byte("fake part"))))
	alice.Close()
	alice = open(t, srv, alice.st.Home) // the next command
	must(t, alice.Sync())
	if len(alice.acct().Uploads) != 0 {
		t.Fatal("the upload did not finish")
	}
	if got := received(t, bob, kb, "big.bin"); !bytes.Equal(got, data) {
		t.Fatal("the received file differs")
	}
}

func TestFileConnectionLostAndRestartMidSend(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	path, data := patternFile(t, "big.bin", 4*proto.PartSize+7, 2)
	partsTo(srv, filesKeys(alice.st.Chats[ka].Secret).ID, func(n int) string {
		if n == 3 {
			srv.DropOK = 1 // the third part is stored, its ok is lost with the connection
		}
		if n == 4 {
			return "limit" // and the client stops there
		}
		return ""
	})
	if err := alice.SendFile(ka, path); err == nil {
		t.Fatal("the upload finished")
	}
	srv.RefusePut = nil
	// the device restarts and goes on with the upload
	alice.Close()
	alice = open(t, srv, alice.st.Home)
	must(t, alice.Sync())
	if len(alice.acct().Uploads) != 0 {
		t.Fatal("the upload did not finish after the restart")
	}
	if got := received(t, bob, kb, "big.bin"); !bytes.Equal(got, data) {
		t.Fatal("the received file differs")
	}
}

func TestTwoFilesSentIntoOneChatAtOnce(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	pa, da := patternFile(t, "from-alice.bin", 3*proto.PartSize+1, 3)
	pb, db := patternFile(t, "from-bob.bin", 3*proto.PartSize+2, 4)
	var wg sync.WaitGroup
	errs := make([]error, 2)
	wg.Add(2)
	go func() { defer wg.Done(); errs[0] = alice.SendFile(ka, pa) }()
	go func() { defer wg.Done(); errs[1] = bob.SendFile(kb, pb) }()
	wg.Wait()
	must(t, errs[0])
	must(t, errs[1])
	if got := received(t, bob, kb, "from-alice.bin"); !bytes.Equal(got, da) {
		t.Error("Alice's file differs")
	}
	if got := received(t, alice, ka, "from-bob.bin"); !bytes.Equal(got, db) {
		t.Error("Bob's file differs")
	}
}

// A file over 2 GB: offsets past 2^31 and part numbers past 2047. It
// takes about 2 GB of memory in the fake server and 2 GB on disk, so it
// runs only with FREESIA_BIG_FILE_TEST=1.
func TestFileOver2GB(t *testing.T) {
	if os.Getenv("FREESIA_BIG_FILE_TEST") != "1" {
		t.Skip("set FREESIA_BIG_FILE_TEST=1 to send a file over 2 GB")
	}
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	const size = 1<<31 + 3*proto.PartSize + 5
	path := filepath.Join(t.TempDir(), "huge.bin")
	f, err := os.Create(path)
	must(t, err)
	must(t, f.Truncate(size))
	// each part starts with its own offset; the rest is a sparse hole
	stamp := func(off int64) []byte { return binary.BigEndian.AppendUint64(nil, uint64(off)) }
	for off := int64(0); off < size; off += proto.PartSize {
		_, err := f.WriteAt(stamp(off), off)
		must(t, err)
	}
	must(t, f.Close())
	must(t, alice.SendFile(ka, path))
	must(t, bob.Sync())
	vm := fileMsg(t, bob, kb, "huge.bin")
	if vm.Msg.File.Size != size {
		t.Fatalf("size %d", vm.Msg.File.Size)
	}
	local, err := bob.GetFile(kb, vm) // checks the hash of the whole file
	must(t, err)
	g, err := os.Open(local)
	must(t, err)
	defer g.Close()
	buf := make([]byte, 8)
	for _, off := range []int64{0, 1 << 31 / proto.PartSize * proto.PartSize, (size - 1) / proto.PartSize * proto.PartSize} {
		_, err := g.ReadAt(buf, off)
		must(t, err)
		if !bytes.Equal(buf, stamp(off)) {
			t.Errorf("the part at %d holds %x", off, buf)
		}
	}
}
