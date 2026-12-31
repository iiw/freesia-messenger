package engine

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// oldArchive makes the home of a client of version 1: Alice's chat with
// Bob was deleted on the server after a file, a text, a reply to it and a
// second file, and its history kept without the reply, attached to the
// chat with Carol. It returns the closed home, both chats, the number of
// the history and the contents of the files.
func oldArchive(t *testing.T) (srv *fakeserver.Server, home, ka, kac string, old int, contents [2][]byte) {
	t.Helper()
	srv, alice, bob, ka, kb := pair(t)
	carol := newClient(t, srv, "Carol")
	kac, _ = connect(t, alice, carol, "Carol", "Alice")
	for i, name := range []string{"a.bin", "b.bin"} {
		var path string
		path, contents[i] = patternFile(t, name, 10+i, 1)
		must(t, bob.SendFile(kb, path))
		if i == 0 {
			must(t, bob.SendText(kb, "Hello"))
			_, err := bob.SendReply(kb, numberOf(t, bob, kb, "Hello"), "a reply")
			must(t, err)
		}
	}
	must(t, alice.Sync())
	for _, name := range []string{"a.bin", "b.bin"} {
		f, err := alice.FindFile(ka, numberOf(t, alice, ka, name))
		must(t, err)
		_, err = alice.GetFile(ka, f)
		must(t, err)
	}
	must(t, alice.Delete(ka))
	cs := alice.st.Chats[ka]
	old = cs.Archived
	_, err := alice.AttachArchive(kac, old)
	must(t, err)
	h, err := alice.ImportedHistory(old)
	must(t, err)
	// as it was made then: without the reply, with a name and a warning
	// that today's contacts would not give
	h.Messages = slices.DeleteFunc(h.Messages, func(it HistoryItem) bool { return it.Type == proto.TypeReply })
	for i := range h.Messages {
		if h.Messages[i].Text == "Hello" {
			h.Messages[i].Author, h.Messages[i].Warning = "Bobby", WarnForgery
		}
	}
	data, err := json.Marshal(h)
	must(t, err)
	must(t, os.WriteFile(alice.importPath(old), data, 0o600))
	must(t, os.Rename(filepath.Join(alice.importFilesDir(old), "5"), filepath.Join(alice.importFilesDir(old), "4")))
	cs.ArchivedBy = 0
	alice.st.MarkChat(ka)
	must(t, alice.Close())
	return srv, alice.st.Home, ka, kac, old, contents
}

// checkRenewed checks that the history oldArchive made has the reply, in
// its place, and lost nothing, and that nothing is left of the old one.
func checkRenewed(t *testing.T, alice *client, ka, kac string, old int, contents [2][]byte) {
	t.Helper()
	n := alice.st.Chats[ka].Archived
	if n == old || alice.st.Chats[kac].Archive != n || alice.st.Chats[ka].Renewed != 0 {
		t.Fatalf("imported history %d, attached %d, was %d, replaces %d", n, alice.st.Chats[kac].Archive, old, alice.st.Chats[ka].Renewed)
	}
	h, err := alice.ImportedHistory(n)
	must(t, err)
	var got []string
	for i, it := range h.Messages {
		s := it.Type + " " + it.Author + " " + it.Text + " " + it.Warning
		if it.File != nil {
			data, _ := os.ReadFile(alice.ImportedFile(n, i, it.File.Size))
			for j, want := range contents {
				if slices.Equal(data, want) {
					s += fmt.Sprint("file ", j)
				}
			}
		}
		got = append(got, strings.TrimSpace(s))
	}
	want := []string{"hello Alice", "hello Bob", "file Bob  file 0", "text Bobby Hello forgery", "reply Bob a reply", "file Bob  file 1"}
	if !slices.Equal(got, want) || !h.Deleted {
		t.Errorf("deleted %v, messages\n got %q\nwant %q", h.Deleted, got, want)
	}
	if list := alice.Imported(); len(list) != 1 {
		t.Errorf("imported histories: %+v", list)
	}
	if _, err := os.Stat(alice.importFilesDir(old)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the old files: %v", err)
	}
}

// The history of a deleted chat that an older version kept lacks the
// answers it did not know: they are added, once, and nothing else of it
// changes; an attachment follows.
func TestOldArchiveGetsAnswers(t *testing.T) {
	srv, home, ka, kac, old, contents := oldArchive(t)
	alice := open(t, srv, home)
	must(t, alice.Sync())
	if !alice.warned("they are added") {
		t.Error("nothing is said")
	}
	checkRenewed(t, alice, ka, kac, old, contents)
	alice.warnings = nil
	n := alice.st.Chats[ka].Archived
	must(t, alice.Sync())
	if alice.st.Chats[ka].Archived != n || len(alice.warnings) != 0 || alice.st.Chats[ka].ArchivedBy != wire.Version {
		t.Errorf("done twice: %q", alice.warnings)
	}
	// a version 1 that ran in between loses the mark: nothing is missing now
	alice.st.Chats[ka].ArchivedBy = 0
	must(t, alice.Sync())
	if alice.st.Chats[ka].Archived != n || len(alice.warnings) != 0 {
		t.Errorf("made again without need: %q", alice.warnings)
	}
}

// Whatever fails or ends the program while a history is replaced, one that
// has everything stays, and the next command finishes the work.
func TestOldArchiveInterrupted(t *testing.T) {
	block := func(t *testing.T, path string) func() {
		must(t, os.Mkdir(path+".tmp", 0o700)) // files are written through it
		return func() { must(t, os.Remove(path+".tmp")) }
	}
	for name, path := range map[string]func(home, ka, kac string) string{
		"import":        func(home, _, _ string) string { return filepath.Join(home, "imports", "2.json") },
		"chat":          func(home, ka, _ string) string { return filepath.Join(home, "chats", ka+".json") },
		"attached chat": func(home, _, kac string) string { return filepath.Join(home, "chats", kac+".json") },
		"account":       func(home, _, _ string) string { return filepath.Join(home, "account.json") },
	} {
		t.Run(name, func(t *testing.T) {
			srv, home, ka, kac, old, contents := oldArchive(t)
			alice := open(t, srv, home)
			unblock := block(t, path(home, ka, kac))
			alice.keepAllDeleted()
			if len(alice.warnings) == 0 {
				t.Error("the failure is not said")
			}
			// as if the program ended here
			alice.Close()
			unblock()
			alice = open(t, srv, home)
			for _, k := range []string{ka, kac} {
				cs := alice.st.Chats[k]
				if _, err := alice.ImportedHistory(cs.Archive + cs.Archived); err != nil {
					t.Errorf("after the failure: %v", err)
				}
			}
			must(t, alice.Sync())
			checkRenewed(t, alice, ka, kac, old, contents)
		})
	}
	// deleting either before the old one went deletes both
	for _, i := range []int{0, 1} {
		srv, home, ka, kac, old, _ := oldArchive(t)
		alice := open(t, srv, home)
		must(t, alice.renewArchive(ka))
		_, err := alice.DeleteImported([]int{old, alice.st.Chats[ka].Archived}[i])
		must(t, err)
		if len(alice.Imported()) != 0 || alice.st.Chats[ka].Archived != -1 || alice.st.Chats[kac].Archive != 0 {
			t.Errorf("left: %+v, %d (was %d), %d", alice.Imported(), alice.st.Chats[ka].Archived, old, alice.st.Chats[kac].Archive)
		}
	}
}

// A history is not touched when the account does not list the chat, whose
// messages nobody can read then, or when it cannot be read itself; a
// damaged file of it stays with it.
func TestOldArchiveNotTouched(t *testing.T) {
	srv, home, ka, _, old, _ := oldArchive(t)
	alice := open(t, srv, home)
	b := alice.Blob()
	all := b.Chats
	b.Chats = slices.DeleteFunc(slices.Clone(all), func(en *proto.ChatEntry) bool { return ChatKey(en.Secret) == ka })
	alice.keepAllDeleted()
	cs := alice.st.Chats[ka]
	if cs.Archived != old || cs.ArchivedBy != 0 {
		t.Errorf("without its entry: %d by %d", cs.Archived, cs.ArchivedBy)
	}
	b.Chats = all
	good, err := os.ReadFile(alice.importPath(old))
	must(t, err)
	must(t, os.WriteFile(alice.importPath(old), good[:len(good)-3], 0o600))
	alice.keepAllDeleted()
	if entries, err := os.ReadDir(alice.importFilesDir(old)); err != nil || len(entries) != 2 || cs.Archived != old {
		t.Errorf("a damaged history: %v, %v, now %d", entries, err, cs.Archived)
	}
	must(t, os.WriteFile(alice.importPath(old), good, 0o600))
	must(t, os.WriteFile(filepath.Join(alice.importFilesDir(old), "4"), []byte("damaged"), 0o600))
	alice.keepAllDeleted()
	if data, err := os.ReadFile(filepath.Join(alice.importFilesDir(cs.Archived), "5")); cs.Archived == old || err != nil || string(data) != "damaged" {
		t.Errorf("a damaged file: %q, %v", data, err)
	}
}

// What a download that was cut off left goes with a deleted chat: no
// download can go on with it.
func TestDeletedChatPartialDownload(t *testing.T) {
	_, alice, bob, ka, kb := pair(t)
	must(t, bob.SendText(kb, "Hello"))
	must(t, alice.Sync())
	dir := filepath.Join(alice.st.Home, "files", ka)
	for _, drop := range []func() error{
		func() error { return alice.Delete(ka) },
		alice.Sync, // kept already, by a version that left them
	} {
		must(t, os.MkdirAll(dir, 0o700))
		for _, name := range []string{"x.part", "x.part.json"} {
			must(t, os.WriteFile(filepath.Join(dir, name), []byte("{}"), 0o600))
		}
		must(t, drop())
		if entries, err := os.ReadDir(dir); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("left: %v, %v", entries, err)
		}
	}
}

// A kept history that was removed by hand is not looked for again, and
// no other gets its number, which the chat still names.
func TestOldArchiveGone(t *testing.T) {
	srv, home, ka, _, old, _ := oldArchive(t)
	must(t, os.Remove(filepath.Join(home, "imports", fmt.Sprint(old)+".json")))
	must(t, os.RemoveAll(filepath.Join(home, "imports", fmt.Sprint(old)+".files")))
	alice := open(t, srv, home)
	alice.keepAllDeleted()
	n, _, err := alice.ImportHistory([]byte(`{"format":"freesia-history","version":1,"title":"Work","messages":[]}`))
	must(t, err)
	alice.keepAllDeleted()
	if list := alice.Imported(); n <= old || len(list) != 1 || list[0].N != n || list[0].Messages != 0 || alice.st.Chats[ka].Renewed != 0 {
		t.Errorf("imported histories: %+v", list)
	}
}
