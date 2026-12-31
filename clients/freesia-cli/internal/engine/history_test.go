package engine

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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

// itemLine describes a message of a history for comparing.
func itemLine(it HistoryItem) string {
	s := it.Type + " " + it.Author
	if it.Own {
		s += " own"
	}
	if it.Confirmed {
		s += " confirmed"
	}
	switch it.Type {
	case proto.TypeText:
		s += ": " + it.Text
	case proto.TypeFile:
		s += ": " + it.File.Name + " " + it.File.Mime
	case proto.TypeHello:
		s += ": " + it.Name
	case proto.TypeInvite, proto.TypeMeta:
		s += ": " + it.Title
	}
	if it.Warning != "" {
		s += " !" + it.Warning
	}
	return s
}

func historyLines(h *History) []string {
	var out []string
	for _, it := range h.Messages {
		out = append(out, itemLine(it))
	}
	return out
}

// A direct chat exported in the shared format and imported again: the
// authors without decorations, own messages, files without contents,
// a third participant's warning, no confirmed member, no secret.
func TestExportImportDirect(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.SendText(ka, "one"))
	must(t, bob.Sync())
	must(t, bob.SendText(kb, "two ‮<b>x</b>"))
	path := filepath.Join(t.TempDir(), "notes.txt")
	must(t, os.WriteFile(path, []byte("notes"), 0o600))
	must(t, bob.SendFile(kb, path))
	k := fcrypto.BoxKeys(alice.st.Chats[ka].Secret)
	srv.Inject(k.ID, fcrypto.Seal(k, fcrypto.Pad(proto.TextJSON(randomID(), 1, randomID(), "I read along"))))
	// Records the client does not show are left out.
	srv.Inject(k.ID, fcrypto.Seal(k, fcrypto.Pad([]byte(`{"id":"`+ijson.B64(randomID())+`","ts":1,"from":"`+ijson.B64(bob.myMe(kb))+`","type":"poll"}`))))
	srv.Inject(k.ID, fcrypto.Seal(k, fcrypto.Pad([]byte("not a message"))))
	must(t, alice.Sync())

	data, err := alice.ExportChat(ka)
	must(t, err)
	if strings.Contains(string(data), ijson.B64(alice.st.Chats[ka].Secret)) {
		t.Fatal("the export holds the chat secret")
	}
	if strings.Contains(string(data), `"confirmed"`) || strings.Contains(string(data), "(you)") {
		t.Errorf("a direct chat's export marks confirmation or decorates names:\n%s", data)
	}
	var top map[string]any
	must(t, json.Unmarshal(data, &top))
	if top["format"] != "freesia-history" || top["version"] != 1.0 || top["kind"] != "direct" || top["title"] != "Bob" || top["deleted"] != nil {
		t.Errorf("top level: %v", top)
	}
	first := top["messages"].([]any)[0].(map[string]any)
	if _, ok := first["server_ts"]; !ok || first["seq"] == nil || first["ts"] == nil {
		t.Errorf("first message: %v", first)
	}

	puts := srv.Puts
	other := open(t, srv, t.TempDir())
	n, h, err := other.ImportHistory(data)
	must(t, err)
	if n != 1 || h.Title != "Bob" || h.Kind != proto.EntryDirect || h.Deleted {
		t.Errorf("imported %d %+v", n, h)
	}
	got, err := other.ImportedHistory(n)
	must(t, err)
	want := []string{
		"hello Alice own: Alice",
		"hello Bob: Bob",
		"text Alice own: one",
		"text Bob: two ‮<b>x</b>",
		"file Bob: notes.txt text/plain; charset=utf-8",
		"text : I read along !third-participant",
	}
	if strings.Join(historyLines(got), "\n") != strings.Join(want, "\n") {
		t.Errorf("imported:\n%s\nwant:\n%s", strings.Join(historyLines(got), "\n"), strings.Join(want, "\n"))
	}
	// Written again, the history is the same file.
	again, err := json.MarshalIndent(got, "", " ")
	must(t, err)
	if string(again) != string(data) {
		t.Errorf("written again:\n%s\nexported:\n%s", again, data)
	}
	if list := other.Imported(); len(list) != 1 || list[0].Messages != len(got.Messages) {
		t.Errorf("list %+v", list)
	}
	if srv.Puts != puts || len(other.st.Chats) != 0 {
		t.Error("importing wrote to a box or added a chat")
	}
}

// A group's export: confirmed authors, renamings, joins, leaves and
// forgeries with their codes.
func TestExportGroup(t *testing.T) {
	tr := makeTrio(t)
	g := tr.group
	must(t, tr.bob.RenameGroup(g, "Kin"))
	must(t, tr.carol.SendText(g, "hi"))
	// Carol writes a hello in Alice's name, tagged as herself.
	gk := fcrypto.BoxKeys(tr.alice.st.Chats[g].Secret)
	aliceMe := tr.alice.entry(g).Me
	msg := proto.HelloJSON(randomID(), 1, aliceMe, "Mallory")
	ak := fcrypto.AuthKey(tr.carol.st.Chats[tr.cb].Secret, gk.ID)
	id := fcrypto.TagID(ak, aliceMe)
	tag := fcrypto.Tag(ak, msg)
	tr.srv.Inject(gk.ID, fcrypto.Seal(gk, fcrypto.Pad(proto.GroupRecordJSON(msg, []proto.TagEntry{{ID: id[:], Tag: tag[:]}}))))
	must(t, tr.carol.LeaveGroup(g))
	for _, c := range []*client{tr.alice, tr.bob} {
		must(t, c.Sync())
	}
	export := func(c *client) *History {
		data, err := c.ExportChat(g)
		must(t, err)
		h, err := ParseHistory(data)
		must(t, err)
		if h.Kind != proto.EntryGroup || h.Title != "Kin" {
			t.Errorf("kind %q title %q", h.Kind, h.Title)
		}
		return h
	}
	want := []string{
		"hello Alice confirmed: Alice",
		"meta Alice: Family", // written at creation, before any contact was a member: not confirmed
		"hello Bob own confirmed: Bob",
		"hello Carol confirmed: Carol",
		"meta Bob own confirmed: Kin",
		"text Carol confirmed: hi",
		"hello Alice: Mallory !forgery",
		"leave Carol confirmed",
	}
	if got := historyLines(export(tr.bob)); strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("Bob's export:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	got := historyLines(export(tr.alice))
	if got[0] != "hello Alice own confirmed: Alice" || got[6] != "hello Alice: Mallory !forgery-own-name" {
		t.Errorf("Alice's export:\n%s", strings.Join(got, "\n"))
	}
}

// A reader refuses another format, another version, a file over the
// limit and messages that are not a list; it skips bad messages.
func TestParseHistoryRefuses(t *testing.T) {
	for _, data := range []string{
		`{"format":"freesia-cli-history","version":1,"messages":[]}`,
		`{"format":"freesia-history","version":2,"messages":[]}`,
		`{"format":"freesia-history","version":"1","messages":[]}`,
		`{"format":"freesia-history","messages":[]}`,
		`{"format":"freesia-history","version":1}`,
		`{"format":"freesia-history","version":1,"messages":{}}`,
		`{"format":"freesia-history","version":1,"messages":null}`,
		`[]`,
		`not json`,
	} {
		if _, err := ParseHistory([]byte(data)); err == nil {
			t.Errorf("read %s", data)
		}
	}
	big := make([]byte, maxHistoryFile+1)
	if _, err := ParseHistory(big); err == nil || !strings.Contains(err.Error(), "256 MiB") {
		t.Errorf("a file over the limit: %v", err)
	}
	h, err := ParseHistory([]byte(`{"format":"freesia-history","version":1,"title":5,"messages":[
		{"seq":2,"ts":1,"server_ts":1,"type":"text","text":"kept","author":7},
		{"seq":1,"ts":1,"server_ts":1,"type":"text","text":"first"},
		{"seq":3,"ts":-1,"server_ts":1,"type":"text"},
		{"seq":4,"ts":1,"server_ts":1e3,"type":"text"},
		{"seq":8,"ts":8640000000000001,"server_ts":1,"type":"text","text":"too late"},
		{"seq":5,"ts":1,"server_ts":1,"type":null},
		{"seq":"6","ts":1,"server_ts":1,"type":"text"},
		[1], 7]}`))
	must(t, err)
	if len(h.Messages) != 2 || h.Messages[0].Text != "first" || h.Messages[1].Author != "" || h.Title != "" {
		t.Errorf("parsed %+v", h)
	}
}

// Attaching an archive keeps it on this device only; attaching another
// replaces it; detaching removes it.
func TestAttachArchive(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	file := func(title string) []byte {
		return []byte(`{"format":"freesia-history","version":1,"exported":1,"title":"` + title + `","kind":"direct","messages":[]}`)
	}
	n1, _, err := alice.ImportHistory(file("Old Bob"))
	must(t, err)
	n2, _, err := alice.ImportHistory(file("Older Bob"))
	must(t, err)
	if _, err := alice.AttachArchive(ka, 9); err == nil {
		t.Error("attached a history that does not exist")
	}
	puts, blob := srv.Puts, alice.acct().BlobText
	_, err = alice.AttachArchive(ka, n1)
	must(t, err)
	h, err := alice.AttachArchive(ka, n2)
	must(t, err)
	if h.Title != "Older Bob" {
		t.Errorf("attached %q", h.Title)
	}
	n, h, err := alice.Archive(ka)
	if err != nil || n != n2 || h.Title != "Older Bob" {
		t.Errorf("archive %d %+v %v", n, h, err)
	}
	if srv.Puts != puts || alice.acct().BlobText != blob {
		t.Error("attaching wrote to a box or changed the blob")
	}
	// The attachment survives a restart of the client.
	again := open(t, srv, alice.st.Home)
	if n, _, _ := again.Archive(ka); n != n2 {
		t.Errorf("after reloading: %d", n)
	}
	n, err = alice.DetachArchive(ka)
	if err != nil || n != n2 {
		t.Errorf("detach: %d %v", n, err)
	}
	if n, h, err := alice.Archive(ka); n != 0 || h != nil || err != nil {
		t.Errorf("after detach: %d %v %v", n, h, err)
	}
	// A removed history's number is not given to the next one while a
	// higher number is listed, so an archive never names another history.
	_, err = alice.AttachArchive(ka, n1)
	must(t, err)
	must(t, os.Remove(filepath.Join(alice.st.Home, "imports", strconv.Itoa(n1)+".json")))
	if n3, _, err := alice.ImportHistory(file("New")); err != nil || n3 != n2+1 {
		t.Errorf("next number %d %v", n3, err)
	}
	// Only canonical names are histories: 01.json is not number 1.
	must(t, os.WriteFile(filepath.Join(alice.st.Home, "imports", "01.json"), file("Odd"), 0o600))
	for _, info := range alice.Imported() {
		if info.Title == "Odd" {
			t.Errorf("listed %+v", info)
		}
	}
}

// fileMsg returns the file message of a chat with the given file name.
func fileMsg(t *testing.T, c *client, key, name string) *ViewMsg {
	t.Helper()
	msgs, _ := c.Messages(key)
	for _, m := range msgs {
		if m.Msg.File != nil && m.Msg.File.Name == name {
			return m
		}
	}
	t.Fatalf("no file message %q", name)
	return nil
}

// sendFile sends a file with the given name and contents.
func sendFile(t *testing.T, c *client, key, name, text string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	must(t, os.WriteFile(path, []byte(text), 0o600))
	must(t, c.SendFile(key, path))
}

// itemOf returns the index of the message with the given seq.
func itemOf(t *testing.T, h *History, seq uint64) int {
	t.Helper()
	for i, it := range h.Messages {
		if it.Seq == seq {
			return i
		}
	}
	t.Fatalf("no message #%d", seq)
	return -1
}

// export --files writes a ZIP: history.json first, with "path" on the
// file messages whose file is in the local copy, then those files,
// stored, in seq order. Imported again, the files land in
// imports/<n>.files/<i>.
func TestExportZipRoundTrip(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	sendFile(t, alice, ka, "notes.txt", "some notes")
	sendFile(t, alice, ka, "photo:1.jpg", "not a photo")
	sendFile(t, alice, ka, "later.txt", "never downloaded")
	must(t, bob.Sync())
	notes := fileMsg(t, bob, kb, "notes.txt")
	photo := fileMsg(t, bob, kb, "photo:1.jpg")
	for _, m := range []*ViewMsg{photo, notes} {
		_, err := bob.GetFile(kb, m)
		must(t, err)
	}
	var buf bytes.Buffer
	n, err := bob.ExportChatZip(kb, &buf)
	must(t, err)
	if n != 2 {
		t.Errorf("%d files written", n)
	}
	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	must(t, err)
	var names []string
	for _, f := range zr.File {
		names = append(names, f.Name)
	}
	notesPath := fmt.Sprintf("files/%d-notes.txt", notes.Seq)
	photoPath := fmt.Sprintf("files/%d-photo_1.jpg", photo.Seq)
	if strings.Join(names, " ") != "history.json "+notesPath+" "+photoPath {
		t.Fatalf("entries %q", names)
	}
	for _, f := range zr.File[1:] {
		if f.Method != zip.Store {
			t.Errorf("%s: method %d", f.Name, f.Method)
		}
	}
	if got := zr.File[1].Modified.UnixMilli(); got/1000 != int64(notes.Msg.TS)/1000 {
		t.Errorf("modified %d, ts %d", got, notes.Msg.TS)
	}
	rc, err := zr.File[0].Open()
	must(t, err)
	data, err := io.ReadAll(rc)
	must(t, err)
	if !strings.Contains(string(data), `"size": 10,
    "path": "`+notesPath+`"`) && !strings.Contains(string(data), `"size":10,"path":"`+notesPath+`"`) {
		t.Errorf("history.json:\n%s", data)
	}
	if strings.Count(string(data), `"path"`) != 2 {
		t.Errorf("paths in history.json:\n%s", data)
	}
	if plain, _ := bob.ExportChat(kb); strings.Contains(string(plain), `"path"`) {
		t.Error("a plain export names paths")
	}

	path := filepath.Join(t.TempDir(), "chat.zip")
	must(t, os.WriteFile(path, buf.Bytes(), 0o600))
	other := open(t, srv, t.TempDir())
	num, h, files, err := other.ImportFile(path)
	must(t, err)
	if files != 2 || h.Title != "Alice" {
		t.Errorf("imported %d with %d files: %q", num, files, h.Title)
	}
	stored, err := os.ReadFile(filepath.Join(other.st.Home, "imports", strconv.Itoa(num)+".json"))
	must(t, err)
	if !bytes.Equal(stored, data) {
		t.Error("the stored history differs from history.json")
	}
	h, err = other.ImportedHistory(num) // import only counts the messages
	must(t, err)
	for m, want := range map[*ViewMsg]string{notes: "some notes", photo: "not a photo"} {
		i := itemOf(t, h, m.Seq)
		p := other.ImportedFile(num, i, m.Msg.File.Size)
		if p != filepath.Join(other.st.Home, "imports", strconv.Itoa(num)+".files", strconv.Itoa(i)) {
			t.Errorf("file of #%d at %q", m.Seq, p)
		}
		if got, _ := os.ReadFile(p); string(got) != want {
			t.Errorf("file of #%d holds %q", m.Seq, got)
		}
	}
	later := fileMsg(t, bob, kb, "later.txt")
	if p := other.ImportedFile(num, itemOf(t, h, later.Seq), later.Msg.File.Size); p != "" {
		t.Errorf("a file not exported is at %q", p)
	}
	// A plain history file still imports as before, after the ZIP.
	jsonPath := filepath.Join(t.TempDir(), "chat.json")
	plain, err := bob.ExportChat(kb)
	must(t, err)
	must(t, os.WriteFile(jsonPath, plain, 0o600))
	if n2, _, files, err := other.ImportFile(jsonPath); err != nil || n2 != num+1 || files != 0 {
		t.Errorf("plain import: %d %d %v", n2, files, err)
	}
}

// writeZip writes a ZIP from its entries, in order; an entry with crc
// set is written raw with that CRC-32.
type zipEntry struct {
	name    string
	data    string
	deflate bool
	crc     uint32
	raw     bool // written raw with crc, also when it is 0
}

func writeZip(t *testing.T, entries []zipEntry) string {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, en := range entries {
		var w io.Writer
		var err error
		switch {
		case en.crc != 0 || en.raw:
			w, err = zw.CreateRaw(&zip.FileHeader{Name: en.name, Method: zip.Store, CRC32: en.crc,
				CompressedSize64: uint64(len(en.data)), UncompressedSize64: uint64(len(en.data))})
		case en.deflate:
			w, err = zw.CreateHeader(&zip.FileHeader{Name: en.name, Method: zip.Deflate})
		default:
			w, err = zw.CreateHeader(&zip.FileHeader{Name: en.name, Method: zip.Store})
		}
		must(t, err)
		_, err = w.Write([]byte(en.data))
		must(t, err)
	}
	must(t, zw.Close())
	path := filepath.Join(t.TempDir(), "history.zip")
	must(t, os.WriteFile(path, buf.Bytes(), 0o600))
	return path
}

// A ZIP from elsewhere: a file is taken only from the first entry its
// path names, of the message's size and with a matching CRC-32; path is
// never a path on this device; other messages stay without their file.
func TestImportZipChecks(t *testing.T) {
	srv := fakeserver.New(testInvite)
	c := open(t, srv, t.TempDir())
	file := func(seq int, path string, size int) string {
		return fmt.Sprintf(`{"seq":%d,"ts":1,"server_ts":1,"author":"Bob","type":"file","file":{"name":"f","mime":"","size":%d,"path":%s}}`, seq, size, path)
	}
	history := `{"format":"freesia-history","version":1,"exported":1,"title":"Bob","kind":"direct","messages":[` +
		file(1, `"files/missing"`, 3) + "," +
		file(2, `"files/short"`, 5) + "," +
		file(3, `"files/crc"`, 3) + "," +
		file(4, `"../../x"`, 4) + "," +
		file(5, `7`, 3) + "," +
		file(6, `"files/dup"`, 3) + "," +
		file(7, `"files/deflate"`, 6) + "," +
		file(8, `"/etc/passwd"`, 4) + "," +
		file(10, `"files/dup"`, 3) + "," + // an entry serves the first message only
		file(11, `"files/short"`, 4) + "," +
		file(12, `"files/zero-crc"`, 3) + "," +
		`{"seq":9,"ts":1,"server_ts":1,"author":"Bob","type":"text","text":"hi"}]}`
	path := writeZip(t, []zipEntry{
		{name: "files/short", data: "four"},
		{name: "files/crc", data: "abc", crc: 0xdeadbeef},
		{name: "../../x", data: "evil"},
		{name: "files/dup", data: "one"},
		{name: "files/dup", data: "two"},
		{name: "files/deflate", data: "packed", deflate: true},
		{name: "/etc/passwd", data: "root"},
		{name: "files/unused", data: "ignored"},
		{name: "files/zero-crc", data: "abc", raw: true},
		{name: "history.json", data: history, deflate: true},
		{name: "history.json", data: "not the first"},
	})
	n, h, files, err := c.ImportFile(path)
	must(t, err)
	if h.Count != 12 || files != 4 {
		t.Fatalf("%d messages, %d files", h.Count, files)
	}
	h, err = c.ImportedHistory(n) // import only counts the messages
	must(t, err)
	want := map[uint64]string{4: "evil", 6: "one", 7: "packed", 8: "root"}
	for i, it := range h.Messages {
		if it.File == nil {
			continue
		}
		p := c.ImportedFile(n, i, it.File.Size)
		got, _ := os.ReadFile(p)
		if string(got) != want[it.Seq] || (p == "") != (want[it.Seq] == "") {
			t.Errorf("#%d: %q holds %q", it.Seq, p, got)
		}
	}
	// Nothing outside imports/<n>.files.
	var written []string
	filepath.WalkDir(filepath.Dir(c.st.Home), func(p string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			written = append(written, p)
		}
		return nil
	})
	fdir := filepath.Join(c.st.Home, "imports", strconv.Itoa(n)+".files")
	for _, p := range written {
		if !strings.HasPrefix(p, fdir+string(filepath.Separator)) && p != filepath.Join(c.st.Home, "imports", strconv.Itoa(n)+".json") && p != path {
			t.Errorf("wrote %s", p)
		}
	}
	entries, _ := os.ReadDir(fdir)
	if len(entries) != 4 {
		t.Errorf("%d files kept", len(entries))
	}

	// A ZIP without history.json, and a history.json over the limit.
	if _, _, _, err := c.ImportFile(writeZip(t, []zipEntry{{name: "other.json", data: history}})); err == nil || !strings.Contains(err.Error(), "history.json") {
		t.Errorf("no history.json: %v", err)
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.CreateRaw(&zip.FileHeader{Name: "history.json", Method: zip.Store, UncompressedSize64: uint64(maxHistoryFile) + 1, CompressedSize64: 2})
	must(t, err)
	w.Write([]byte("{}"))
	must(t, zw.Close())
	big := filepath.Join(t.TempDir(), "big.zip")
	must(t, os.WriteFile(big, buf.Bytes(), 0o600))
	if _, _, _, err := c.ImportFile(big); err == nil || !strings.Contains(err.Error(), "256 MiB") {
		t.Errorf("history.json over the limit: %v", err)
	}
	// history.json with a CRC-32 field of 0 is checked too.
	if _, _, _, err := c.ImportFile(writeZip(t, []zipEntry{{name: "history.json", data: history, raw: true}})); err == nil || !strings.Contains(err.Error(), "damaged") {
		t.Errorf("history.json with a zero CRC-32: %v", err)
	}
	if list := c.Imported(); len(list) != 1 {
		t.Errorf("listed %d histories", len(list))
	}
}

// A chat deleted on the server is kept once as an imported history
// marked deleted, on the device that deleted it and on the other; the
// downloaded files move into it; the chat's records stay.
func TestDeletedChatKept(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.SendText(ka, "bye"))
	sendFile(t, alice, ka, "notes.txt", "some notes")
	must(t, bob.Sync())
	notes := fileMsg(t, bob, kb, "notes.txt")
	_, err := bob.GetFile(kb, notes)
	must(t, err)
	// A server time no reader accepts: the message is kept with the latest
	// one it does.
	for i, r := range bob.st.Chats[kb].Records {
		if strings.Contains(r.Text, "bye") {
			bob.st.Chats[kb].Records[i].TS = maxHistoryTime + 1
		}
	}

	// written after Alice's last sync: the deletion catches up first
	must(t, bob.SendText(kb, "last words"))
	must(t, alice.Delete(ka))
	if n := alice.st.Chats[ka].Archived; n != 1 {
		t.Errorf("Alice kept it as %d", n)
	}
	h, err := alice.ImportedHistory(1)
	must(t, err)
	if !h.Deleted || len(h.Messages) == 0 {
		t.Errorf("Alice's history %+v", h)
	}
	if !slices.ContainsFunc(h.Messages, func(it HistoryItem) bool { return it.Text == "last words" }) {
		t.Error("Alice's history lacks the message written before the deletion")
	}

	must(t, bob.Sync())
	cs := bob.st.Chats[kb]
	if cs.Deleted == "" || cs.Archived != 1 || !bob.warned("kept as imported history 1") {
		t.Fatalf("deleted %q, archived %d", cs.Deleted, cs.Archived)
	}
	h, err = bob.ImportedHistory(1)
	must(t, err)
	if !h.Deleted || h.Title != "Alice" {
		t.Errorf("Bob's history %+v", h)
	}
	if !slices.ContainsFunc(h.Messages, func(it HistoryItem) bool { return it.Text == "bye" && it.ServerTS == maxHistoryTime }) {
		t.Error("the message with a late time was not kept")
	}
	i := itemOf(t, h, notes.Seq)
	if h.Messages[i].File.Path == "" {
		t.Error("no path in the kept history")
	}
	if got, _ := os.ReadFile(bob.ImportedFile(1, i, notes.Msg.File.Size)); string(got) != "some notes" {
		t.Errorf("kept file holds %q", got)
	}
	if _, err := os.Stat(filepath.Join(bob.st.Home, "files", kb)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the local copy stays: %v", err)
	}
	if len(texts(bob, kb)) != 2 {
		t.Error("the chat's records were dropped")
	}
	if alice.ImportedFile(1, i, notes.Msg.File.Size) != "" {
		t.Error("Alice kept a file she never downloaded")
	}
	// Once only, also after a restart.
	must(t, bob.Sync())
	again := open(t, srv, bob.st.Home)
	must(t, again.Sync())
	if list := again.Imported(); len(list) != 1 || again.st.Chats[kb].Archived != 1 {
		t.Errorf("kept again: %d histories", len(list))
	}
	// A chat deleted before this version is kept on the next sync.
	again.st.Chats[kb].Archived = 0
	must(t, again.Sync())
	if n := again.st.Chats[kb].Archived; n != 2 || !again.warned("was deleted on the server") {
		t.Errorf("an older deletion kept as %d", n)
	}
}

// If the state cannot be saved after a deleted chat's history was
// stored, the stored history goes, the local copies stay, and it is
// kept on the next sync.
func TestDeletedChatSaveFails(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	sendFile(t, alice, ka, "notes.txt", "some notes")
	must(t, bob.Sync())
	notes := fileMsg(t, bob, kb, "notes.txt")
	local, err := bob.GetFile(kb, notes)
	must(t, err)
	must(t, alice.Delete(ka))
	// The chat's state is written through <id>.json.tmp: a folder there
	// makes saving fail.
	block := filepath.Join(bob.st.Home, "chats", kb+".json.tmp")
	must(t, os.Mkdir(block, 0o700))
	bob.Sync()
	if n := bob.st.Chats[kb].Archived; n != 0 || !bob.warned("tried again") {
		t.Errorf("archived %d with the state unsaved", n)
	}
	if list := bob.Imported(); len(list) != 0 {
		t.Errorf("%d histories left", len(list))
	}
	if _, err := os.Stat(bob.importFilesDir(1)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("files left: %v", err)
	}
	if got, _ := os.ReadFile(local); string(got) != "some notes" {
		t.Error("the local copy went")
	}
	must(t, os.Remove(block))
	must(t, bob.Sync())
	h, err := bob.ImportedHistory(1)
	must(t, err)
	if got, _ := os.ReadFile(bob.ImportedFile(1, itemOf(t, h, notes.Seq), notes.Msg.File.Size)); string(got) != "some notes" || bob.st.Chats[kb].Archived != 1 {
		t.Errorf("kept on the next sync: %q", got)
	}
}

// An imported history can be deleted: its files go, an archive that
// named it is detached, and a deleted chat it kept stays out of the list.
func TestDeleteImported(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.SendText(ka, "hi"))
	sendFile(t, alice, ka, "notes.txt", "some notes")
	must(t, bob.Sync())
	notes := fileMsg(t, bob, kb, "notes.txt")
	_, err := bob.GetFile(kb, notes)
	must(t, err)
	must(t, alice.Delete(ka))
	must(t, bob.Sync())
	if bob.st.Chats[kb].Archived != 1 {
		t.Fatalf("not kept: %d", bob.st.Chats[kb].Archived)
	}
	// another history, attached to a chat
	data, err := bob.ExportChat(kb)
	must(t, err)
	n2, _, err := bob.ImportHistory(data)
	must(t, err)
	kc, _ := connect(t, bob, alice, "Alice again", "Bob again")
	_, err = bob.AttachArchive(kc, n2)
	must(t, err)

	title, err := bob.DeleteImported(1)
	must(t, err)
	if title != "Alice" {
		t.Errorf("title %q", title)
	}
	if _, err := bob.ImportedHistory(1); err == nil {
		t.Error("history 1 is still there")
	}
	if _, err := os.Stat(bob.importFilesDir(1)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("its files stay: %v", err)
	}
	// the chat's own messages are gone as well, on disk too; who joined stays
	if hits, err := bob.Search("hi", ""); err != nil || len(hits) != 0 {
		t.Errorf("search still finds %d messages (%v)", len(hits), err)
	}
	if raw, err := os.ReadFile(filepath.Join(bob.st.Home, "chats", kb+".json")); err != nil || strings.Contains(string(raw), "notes.txt") {
		t.Errorf("the messages are still on disk (%v)", err)
	}
	if !bob.Joined(kb) {
		t.Error("the contact's join is forgotten")
	}
	if a := bob.st.Chats[kb].Archived; a != -1 {
		t.Errorf("the deleted chat now names %d", a)
	}
	for _, c := range bob.ChatList() {
		if c.Key == kb && c.Archived != -1 { // chats leaves out a deleted chat with Archived set
			t.Error("the deleted chat would be listed again")
		}
	}
	must(t, bob.Sync())
	if len(bob.Imported()) != 1 {
		t.Errorf("kept again after deletion: %+v", bob.Imported())
	}
	_, err = bob.DeleteImported(n2)
	must(t, err)
	if bob.st.Chats[kc].Archive != 0 {
		t.Error("the archive stays attached")
	}
	if _, err := bob.DeleteImported(n2); err == nil {
		t.Error("deleted twice")
	}
	// the state on disk agrees
	again := open(t, srv, bob.st.Home)
	if again.st.Chats[kc].Archive != 0 || again.st.Chats[kb].Archived != -1 {
		t.Error("not saved")
	}
}

// Deleting the history of a deleted group erases what was written there,
// but not who its members were: the group can still be recreated.
func TestDeleteImportedGroupKeepsMembers(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ab, _ := connect(t, alice, bob, "Bob", "Alice")
	g, err := alice.CreateGroup("Team")
	must(t, err)
	must(t, alice.InviteToGroup(g, ab))
	must(t, bob.Sync())
	_, err = bob.AcceptInvitation(bob.Invitations()[0].ID, "")
	must(t, err)
	must(t, alice.Sync())
	must(t, alice.SendText(g, "swordfish"))
	must(t, alice.Delete(g))
	_, err = alice.DeleteImported(alice.st.Chats[g].Archived)
	must(t, err)
	if hits, err := alice.Search("swordfish", ""); err != nil || len(hits) != 0 {
		t.Errorf("search still finds %d messages (%v)", len(hits), err)
	}
	if raw, err := os.ReadFile(filepath.Join(alice.st.Home, "chats", g+".json")); err != nil || strings.Contains(string(raw), "swordfish") {
		t.Errorf("the message is still on disk (%v)", err)
	}
	res, err := alice.RecreateGroup(g, nil, "", "")
	must(t, err)
	if len(res.Invited) != 1 || res.Invited[0].Title != "Bob" {
		t.Errorf("invited %+v, skipped %q", res.Invited, res.Skipped)
	}
}

// Signing out erases the home's copy of the account; signing in again
// brings the chats back from the server.
func TestSignOut(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	must(t, bob.SendText(ka, "hello"))
	sendFile(t, bob, ka, "a.txt", "aaa")
	must(t, alice.Sync())
	_, err := alice.GetFile(ka, fileMsg(t, alice, ka, "a.txt"))
	must(t, err)
	data, err := alice.ExportChat(ka)
	must(t, err)
	_, _, err = alice.ImportHistory(data)
	must(t, err)
	key := alice.AccountKey()
	home := alice.st.Home

	must(t, alice.SignOut())
	must(t, alice.Close())
	for _, f := range []string{"account.json", "imports"} {
		if _, err := os.Stat(filepath.Join(home, f)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s stays: %v", f, err)
		}
	}
	for _, d := range []string{"chats", "files"} {
		if entries, _ := os.ReadDir(filepath.Join(home, d)); len(entries) != 0 {
			t.Errorf("%s/ is not empty: %d entries", d, len(entries))
		}
	}
	back := open(t, srv, home)
	if back.HasAccount() {
		t.Fatal("still signed in")
	}
	must(t, back.SignIn(key))
	if got := texts(back, ka); len(got) != 1 {
		t.Errorf("history after signing in again: %v", got)
	}
}

// The local copy of a chat's files can be dropped; they come back from
// the server on request.
func TestDropLocalFiles(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	sendFile(t, alice, ka, "a.txt", "aaa")
	sendFile(t, alice, ka, "b.txt", "bbbbb")
	must(t, bob.Sync())
	for _, name := range []string{"a.txt", "b.txt"} {
		_, err := bob.GetFile(kb, fileMsg(t, bob, kb, name))
		must(t, err)
	}
	// a home moved with tar from a Mac
	must(t, os.WriteFile(filepath.Join(bob.st.Home, "files", kb, "._x"), []byte("\x00\x05\x16\x07"), 0o600))
	if l := bob.LocalFiles(""); len(l) != 1 || l[0].Files != 2 || l[0].Bytes != 8 || l[0].Chat != kb {
		t.Fatalf("local files %+v", l)
	}
	d, kept, err := bob.DropLocalFiles(kb)
	must(t, err)
	if d.Files != 2 || d.Bytes != 8 || kept != 0 {
		t.Errorf("dropped %+v, kept %d", d, kept)
	}
	if l := bob.LocalFiles(kb); len(l) != 0 {
		t.Errorf("after dropping %+v", l)
	}
	path, err := bob.GetFile(kb, fileMsg(t, bob, kb, "a.txt"))
	must(t, err)
	if got, _ := os.ReadFile(path); string(got) != "aaa" {
		t.Errorf("downloaded again: %q", got)
	}
	// files deleted on the server exist only here: they stay, later ones go
	must(t, alice.FreeFiles(ka))
	sendFile(t, alice, ka, "c.txt", "c")
	must(t, bob.Sync())
	_, err = bob.GetFile(kb, fileMsg(t, bob, kb, "c.txt"))
	must(t, err)
	d, kept, err = bob.DropLocalFiles(kb)
	must(t, err)
	if d.Files != 1 || kept != 1 {
		t.Errorf("after the files were freed on the server: dropped %+v, kept %d", d, kept)
	}
	if got, _ := os.ReadFile(path); string(got) != "aaa" {
		t.Errorf("the only copy: %q", got)
	}
	// a deleted chat whose history is not kept yet keeps its files
	bob.st.Chats[kb].Deleted, bob.st.Chats[kb].Archived = "notfound", 0
	if _, _, err := bob.DropLocalFiles(kb); err == nil {
		t.Error("the only copy was dropped")
	}
}

// On a slow link an answer holds one part of a file: a lost connection
// loses the whole answer.
func TestPartsBatch(t *testing.T) {
	if n := partsBatch(100 * time.Millisecond); n != 4 {
		t.Errorf("after a quick answer: %d parts", n)
	}
	if n := partsBatch(20 * time.Second); n != 1 {
		t.Errorf("after a slow answer: %d parts", n)
	}
}

// A download that loses its connection keeps its parts; the next one
// asks only for the rest.
func TestDownloadResumes(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	big := make([]byte, 5*proto.PartSize+1234) // 6 parts: gets of 1, 4 and 1
	for i := range big {
		big[i] = byte(i * 7)
	}
	sendFile(t, alice, ka, "big.bin", string(big))
	must(t, bob.Sync())
	vm := fileMsg(t, bob, kb, "big.bin")
	srv.GetsBeforeDrop = 3 // two gets are answered, the third is lost
	if _, err := bob.GetFile(kb, vm); err == nil {
		t.Fatal("the download did not fail")
	}
	part := bob.localFile(kb, vm) + ".part"
	if _, err := os.Stat(part); err != nil {
		t.Fatalf("the parts were not kept: %v", err)
	}
	if l := bob.LocalFiles(kb); len(l) != 0 {
		t.Errorf("a download not finished counts as a local file: %+v", l)
	}
	gets := 0
	srv.GetsBeforeDrop = 1000
	path, err := bob.GetFile(kb, vm)
	must(t, err)
	gets = 1000 - srv.GetsBeforeDrop
	if got, _ := os.ReadFile(path); !bytes.Equal(got, big) {
		t.Error("the file differs")
	}
	if !bob.warned("5 of 6 parts are already here") {
		t.Errorf("no resume note: %v", bob.warnings)
	}
	if gets > 2 {
		t.Errorf("%d gets to finish: the start was read again", gets)
	}
	for _, f := range []string{part, part + ".json"} {
		if _, err := os.Stat(f); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s stays: %v", f, err)
		}
	}
	// A file that turns out missing starts over next time.
	sendFile(t, alice, ka, "gone.bin", string(big))
	must(t, bob.Sync())
	gone := fileMsg(t, bob, kb, "gone.bin")
	srv.GetsBeforeDrop = 2
	_, err = bob.GetFile(kb, gone)
	srv.GetsBeforeDrop = 0
	if err == nil {
		t.Fatal("the download did not fail")
	}
	must(t, alice.FreeFiles(ka))
	if _, err := bob.GetFile(kb, gone); !errors.Is(err, ErrFileUnavailable) {
		t.Fatalf("after the files were deleted: %v", err)
	}
	if _, err := os.Stat(bob.localFile(kb, gone) + ".part"); !errors.Is(err, os.ErrNotExist) {
		t.Error("the parts of a missing file stay")
	}
}

// After accepting a replaced chat, the old chat's history can be shown
// above the new one: it becomes an imported history attached to it.
func TestAttachChatHistory(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.SendText(ka, "old times"))
	sendFile(t, alice, ka, "old.txt", "old file")
	must(t, bob.Sync())
	_, err := bob.GetFile(kb, fileMsg(t, bob, kb, "old.txt"))
	must(t, err)
	keyText, err := alice.NewContact("Bob", "text", ka)
	must(t, err)
	nk, err := bob.AddContact(keyText, "", "text", ReplaceAccept)
	must(t, err)
	if got := bob.ReplacedChat(nk); got != kb {
		t.Fatalf("ReplacedChat = %q, want %q", got, kb)
	}
	if got := bob.ReplacedChat(kb); got != "" {
		t.Errorf("the old chat replaces %q", got)
	}
	n, err := bob.AttachChatHistory(nk, kb)
	must(t, err)
	an, h, err := bob.Archive(nk)
	must(t, err)
	if an != n || h.Deleted {
		t.Errorf("archive %d %+v", an, h)
	}
	found := false
	for i, it := range h.Messages {
		if it.Text == "old times" {
			found = true
		}
		if it.File != nil && it.File.Name == "old.txt" {
			if got, _ := os.ReadFile(bob.ImportedFile(n, i, it.File.Size)); string(got) != "old file" {
				t.Errorf("the archive's file holds %q", got)
			}
		}
	}
	if !found {
		t.Error("the old messages are not in the archive")
	}
	// the old chat keeps its own copy
	if l := bob.LocalFiles(kb); len(l) != 1 {
		t.Errorf("the old chat's files: %+v", l)
	}
	if _, err := bob.AttachChatHistory(nk, nk); err == nil {
		t.Error("a chat above itself")
	}
}

// A server of a newer protocol version, and a chat entry of an unknown
// kind, are reported once as needing a newer client.
func TestNewerVersionNoted(t *testing.T) {
	srv := fakeserver.New(testInvite)
	srv.Version = wire.Version + 1
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	connect(t, alice, bob, "Bob", "Alice")
	must(t, alice.Sync())
	n := 0
	for _, w := range alice.warnings {
		if strings.Contains(w, "needs a newer version of freesia-cli") {
			n++
		}
	}
	if n != 1 {
		t.Errorf("told %d times: %v", n, alice.warnings)
	}

	srv2 := fakeserver.New(testInvite)
	carol := newClient(t, srv2, "Carol")
	must(t, carol.change(Change{Op: OpRaw, Text: `{"secret":"` + ijson.B64(fcrypto.Random(32)) + `","server":"wss://example.org/x","kind":"channel","created":1}`}))
	must(t, carol.Sync())
	carol.ChatList()
	if !carol.warned("a chat of a kind this version does not know") {
		t.Errorf("no note: %v", carol.warnings)
	}
}

// deadServer is a server that is gone: every connection fails.
type deadServer struct{}

func (deadServer) Dial(context.Context, string, chan<- struct{}) (wire.Conn, error) {
	return nil, errors.New("connection refused")
}

// The one-failure rule (plan, section 1): with the server gone, a device
// keeps its full history, messages and downloaded files, and a failed
// sync takes nothing away.
func TestHistoryWithoutTheServer(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	must(t, bob.SendText(kb, "one"))
	must(t, alice.SendText(ka, "two"))
	sendFile(t, bob, kb, "a.txt", "file body")
	must(t, alice.Sync())
	path, err := alice.GetFile(ka, fileMsg(t, alice, ka, "a.txt"))
	must(t, err)
	want := texts(alice, ka)
	home := alice.st.Home
	must(t, alice.Close())

	gone := open(t, nil, home)
	gone.Engine.dialer = deadServer{}
	if err := gone.Sync(); err == nil {
		t.Fatal("a sync with the server gone succeeded")
	}
	if got := texts(gone, ka); !slices.Equal(got, want) || len(got) != 2 {
		t.Fatalf("messages without the server: %v, had %v", got, want)
	}
	if b, err := os.ReadFile(path); err != nil || string(b) != "file body" {
		t.Fatalf("the downloaded file: %q %v", b, err)
	}
	if list := gone.ChatList(); len(list) != 1 || list[0].Key != ka {
		t.Fatalf("chat list: %+v", list)
	}
}

// A replaced chat is no longer a contact: no group secret is written into
// it, on either side (section "Replacing a Direct Chat").
func TestNoInvitationThroughAReplacedChat(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, kb := connect(t, alice, bob, "Bob", "Alice")
	keyText, err := alice.NewContact("Bob", "text", ka)
	must(t, err)
	nb, err := bob.AddContact(keyText, "", "text", ReplaceAccept)
	must(t, err)
	must(t, alice.Sync())
	na := ""
	for _, c := range alice.ChatList() {
		if c.Kind == proto.EntryDirect && c.Key != ka {
			na = c.Key
		}
	}
	for _, c := range []struct {
		e        *client
		old, cur string
	}{{alice, ka, na}, {bob, kb, nb}} {
		g, err := c.e.CreateGroup("G")
		must(t, err)
		if err := c.e.InviteToGroup(g, c.old); err == nil || !strings.Contains(Explain(err), "replaced") {
			t.Errorf("an invitation through the replaced chat: %v", err)
		}
		must(t, c.e.InviteToGroup(g, c.cur))
	}
}

// A folder that holds the user's own files is not taken as a home: signing
// out would delete its folders files, imports and chats (review 17). A new
// or empty folder is, and a home of this client stays one with other files
// added to it (a key saved there).
func TestHomeWithOtherFilesIsRefused(t *testing.T) {
	docs := t.TempDir()
	must(t, os.Mkdir(filepath.Join(docs, "files"), 0o700))
	must(t, os.WriteFile(filepath.Join(docs, "files", "taxes.pdf"), []byte("mine"), 0o600))
	if err := EnsureHome(docs); err == nil || !strings.Contains(err.Error(), "other files") {
		t.Fatalf("a folder with the user's files: %v", err)
	}
	if _, err := os.Stat(filepath.Join(docs, "chats")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the refused folder got chats: %v", err)
	}
	// a lone file named lock is no mark of a home either
	lone := t.TempDir()
	must(t, os.WriteFile(filepath.Join(lone, "lock"), nil, 0o600))
	must(t, os.WriteFile(filepath.Join(lone, "notes.txt"), []byte("mine"), 0o600))
	if err := EnsureHome(lone); err == nil {
		t.Error("a folder with a lone lock file was taken as a home")
	}
	if isDir(filepath.Join(lone, "chats")) {
		t.Error("chats was made in a folder that is not a home")
	}
	// another program's account.json is no mark of a home
	other := t.TempDir()
	must(t, os.WriteFile(filepath.Join(other, "account.json"), []byte(`{"user":"someone","theme":"dark"}`), 0o600))
	must(t, os.Mkdir(filepath.Join(other, "files"), 0o700))
	if err := EnsureHome(other); err == nil {
		t.Error("a folder with another program's account.json was taken as a home")
	}
	empty := t.TempDir()
	must(t, os.WriteFile(filepath.Join(empty, ".DS_Store"), nil, 0o600))
	for _, home := range []string{empty, filepath.Join(t.TempDir(), "new")} {
		unlock, err := Lock(home)
		must(t, err)
		unlock()
		must(t, os.WriteFile(filepath.Join(home, "a.key"), []byte("key"), 0o600))
		must(t, EnsureHome(home))
	}
}

// Signing out deletes what this client wrote, nothing else in its folders
// (review 17): a home made in a folder that held the user's files before.
func TestSignOutKeepsOtherFiles(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice := newClient(t, srv, "Alice")
	bob := newClient(t, srv, "Bob")
	ka, _ := connect(t, alice, bob, "Bob", "Alice")
	sendFile(t, bob, ka, "a.txt", "aaa")
	must(t, alice.Sync())
	_, err := alice.GetFile(ka, fileMsg(t, alice, ka, "a.txt"))
	must(t, err)
	data, err := alice.ExportChat(ka)
	must(t, err)
	_, _, err = alice.ImportHistory(data)
	must(t, err)
	home := alice.st.Home
	mine := []string{"files/taxes.pdf", "imports/holiday.jpg", "chats/notes.txt"}
	for _, f := range mine {
		must(t, os.WriteFile(filepath.Join(home, f), []byte("mine"), 0o600))
	}
	must(t, alice.SignOut())
	must(t, alice.Close())
	for _, f := range mine {
		if _, err := os.Stat(filepath.Join(home, f)); err != nil {
			t.Errorf("%s: %v", f, err)
		}
	}
	for _, d := range []string{"chats", "files", "imports"} {
		entries, _ := os.ReadDir(filepath.Join(home, d))
		if len(entries) != 1 {
			var names []string
			for _, e := range entries {
				names = append(names, e.Name())
			}
			t.Errorf("%s holds %v", d, names)
		}
	}
}

// The streaming reader of history files (review 18) refuses and accepts
// what the reader of one JSON tree did.
func TestScanHistoryEdges(t *testing.T) {
	const ok = `"format":"freesia-history","version":1`
	msg := `{"seq":1,"ts":0,"server_ts":0,"type":"text","text":"a"}`
	for _, c := range []struct {
		in, err string
		n       int
	}{
		{`{` + ok + `,"messages":[` + msg + `]}`, "", 1},
		{`{"messages":[` + msg + `,` + msg + `,5,{"seq":-1}],` + ok + `,"title":{"x":[1]}}`, "", 2},
		{`{` + ok + `,"messages":[` + msg + `],"messages":[]}`, "", 0},
		{`{` + ok + `,"messages":[]} x`, "not a Freesia history", 0},
		{`{` + ok + `,"messages":[` + msg + `}`, "not a Freesia history", 0},
		{`{` + ok + `,"messages":{"a":[1]}}`, "not a list", 0},
		{`{` + ok + `}`, "not a list", 0},
		{`{"format":"freesia-history","version":2,"messages":[]}`, "version", 0},
		{`[` + msg + `]`, "not a Freesia history", 0},
	} {
		h, err := parseHistory([]byte(c.in))
		switch {
		case c.err == "" && err != nil:
			t.Errorf("%s: %v", c.in, err)
		case c.err != "" && (err == nil || !strings.Contains(err.Error(), c.err)):
			t.Errorf("%s: %v, want %q", c.in, err, c.err)
		case c.err == "" && (len(h.Messages) != c.n || h.Count != c.n):
			t.Errorf("%s: %d messages, count %d, want %d", c.in, len(h.Messages), h.Count, c.n)
		}
	}
}

// historyFiles gives the file messages under the index a reader of the
// whole history sees (sorted by seq), also when the messages are out of
// order, some are skipped, or the member is given twice (review 18).
func TestHistoryFilesIndex(t *testing.T) {
	f := func(seq int, path string) string {
		return `{"seq":` + strconv.Itoa(seq) + `,"ts":0,"server_ts":0,"type":"file","file":{"name":"x","mime":"","size":1,"path":"` + path + `"}}`
	}
	txt := func(seq int) string {
		return `{"seq":` + strconv.Itoa(seq) + `,"ts":0,"server_ts":0,"type":"text","text":"t"}`
	}
	data := []byte(`{"format":"freesia-history","version":1,"messages":[` + f(9, "first") + `],"messages":[` +
		strings.Join([]string{txt(5), f(3, "a"), `{"seq":-1}`, f(7, "b"), txt(1), f(3, "c"), txt(4)}, ",") + `]}`)
	full, err := parseHistory(data)
	must(t, err)
	_, files, err := historyFiles(data)
	must(t, err)
	var want, got []string
	for i, it := range full.Messages {
		if it.File != nil {
			want = append(want, strconv.Itoa(i)+":"+it.File.Path)
		}
	}
	for _, it := range files {
		got = append(got, strconv.Itoa(it.item)+":"+it.file.Path)
	}
	if strings.Join(got, " ") != strings.Join(want, " ") {
		t.Errorf("files %v, want %v", got, want)
	}
}
