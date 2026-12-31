package main

import (
	"encoding/json"
	"errors"
	"flag"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/engine"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

// writeAccount makes a home that holds an account, for commands that
// need no server.
func writeAccount(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	data, err := json.Marshal(map[string]any{
		"master": make([]byte, 64),
		"server": "wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "account.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	return home
}

// quiet sends the command's output to nowhere for the rest of the test.
func quiet(t *testing.T) {
	t.Helper()
	null, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	stdout, stderr := os.Stdout, os.Stderr
	os.Stdout, os.Stderr = null, null
	t.Cleanup(func() {
		os.Stdout, os.Stderr = stdout, stderr
		null.Close()
	})
}

// A command whose final save fails exits with an error.
func TestFailedFinalSave(t *testing.T) {
	home := writeAccount(t)
	quiet(t)
	if code := run([]string{"--home", home, "key"}); code != 0 {
		t.Fatalf("key exits with %d", code)
	}
	// The state is written through account.json.tmp: a folder there
	// makes the save fail.
	if err := os.Mkdir(filepath.Join(home, "account.json.tmp"), 0o700); err != nil {
		t.Fatal(err)
	}
	if code := run([]string{"--home", home, "key"}); code == 0 {
		t.Error("key exits with 0 although the state was not saved")
	}
}

func TestParse(t *testing.T) {
	cases := []struct {
		args []string
		pos  []string
		all  bool
		to   []string
	}{
		{nil, nil, false, nil},
		{[]string{"a", "b"}, []string{"a", "b"}, false, nil},
		{[]string{"--all", "a"}, []string{"a"}, true, nil},
		{[]string{"a", "--all"}, []string{"a"}, true, nil},
		{[]string{"a", "--to", "x", "b", "-to=y"}, []string{"a", "b"}, false, []string{"x", "y"}},
		{[]string{"a", "--", "--all", "-x"}, []string{"a", "--all", "-x"}, false, nil},
		{[]string{"--all", "--", "-x", "-y"}, []string{"-x", "-y"}, true, nil},
		// ids that begin with a dash
		{[]string{"-Ab3_x", "--all"}, []string{"-Ab3_x"}, true, nil},
		{[]string{"a", "--b3_xYz", "b"}, []string{"a", "--b3_xYz", "b"}, false, nil},
		{[]string{"a", "--to", "-Ab3_x"}, []string{"a"}, false, []string{"-Ab3_x"}},
		{[]string{"--all"}, nil, true, nil}, // an option first, an id second
		{[]string{"--all", "-Ab3_x"}, []string{"-Ab3_x"}, true, nil},
		{[]string{"--to", "x", "-Ab3_x", "b", "--all"}, []string{"-Ab3_x", "b"}, true, []string{"x"}},
	}
	defer func() { knownID = func(string) bool { return false } }()
	knownID = func(id string) bool { return slices.Contains([]string{"-Ab3_x", "--b3_xYz", "--all"}, id) }
	for _, c := range cases {
		fs := flag.NewFlagSet("test", flag.ContinueOnError)
		all := fs.Bool("all", false, "")
		var to stringList
		fs.Var(&to, "to", "")
		pos, err := parse(fs, c.args)
		if err != nil {
			t.Errorf("%q: %v", c.args, err)
			continue
		}
		if !slices.Equal(pos, c.pos) || *all != c.all || !slices.Equal(to, c.to) {
			t.Errorf("%q: pos %q all %v to %q", c.args, pos, *all, to)
		}
	}
	fs := flag.NewFlagSet("test", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Int("n", 0, "")
	if pos, err := parse(fs, []string{"--n", "-Ab3_x"}); err == nil {
		t.Errorf("an id was taken for a number: %q", pos)
	}
	for _, bad := range []string{"--nope", "-x", "-Ab3_y"} {
		if _, err := parse(fs, []string{"a", bad}); err == nil {
			t.Errorf("the unknown flag %s was taken", bad)
		}
	}
	if _, err := parse(fs, []string{"a", "--help"}); !errors.Is(err, flag.ErrHelp) {
		t.Errorf("--help: %v", err)
	}
}

// Output that cannot be written, here to a file open for reading only as
// to one on a full disk: a key does not count as shown, nor a message as
// read, and the command fails. The line that confirms work done does not
// make it fail.
func TestOutputNotWritten(t *testing.T) {
	quiet(t)
	home := writeAccount(t)
	null := os.Stdout
	ro, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer ro.Close()
	os.Stdout = ro
	if code := run([]string{"--home", home, "key"}); code == 0 {
		t.Error("key exits with 0 although the key was not printed")
	}
	*stdout = output{}
	if err := keySaver("", true)([]byte("key")); err == nil {
		t.Error("a new account key that was not printed counts as saved")
	}
	stdout.err = nil
	done(false, "sent")
	if stdout.err != nil {
		t.Error("a line that confirms work done made the command fail")
	}

	srv := fakeserver.New("K7M2Q-9XWTR-4HD8N-PB3VF")
	open := func(name string) *engine.Engine {
		st, err := engine.LoadState(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		e := engine.New(st, srv)
		if err := e.CreateAccount("wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR", "K7M2Q-9XWTR-4HD8N-PB3VF", name); err != nil {
			t.Fatal(err)
		}
		return e
	}
	alice, bob := open("Alice"), open("Bob")
	key, err := alice.NewContact("Bob", proto.ViaText, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := bob.AddContact(key, "Alice", proto.ViaText, engine.ReplaceAsk); err != nil {
		t.Fatal(err)
	}
	ka, _ := alice.Resolve("Bob")
	kb, _ := bob.Resolve("Alice")
	if err := alice.SendText(ka, "hello"); err != nil {
		t.Fatal(err)
	}
	unread := func() int { return bob.ChatList()[0].Unread }
	if err := cmdRead(bob, []string{"Alice"}); err == nil || unread() != 1 {
		t.Errorf("read: %v, %d unread", err, unread())
	}
	*stdout = output{}
	if _, err := alice.CreateGroup("Garden"); err != nil {
		t.Fatal(err)
	}
	if err := cmdGroup(alice, []string{"recreate", "Garden"}); err != nil || stdout.err != nil {
		t.Errorf("the group was recreated, but the command failed: %v, %v", err, stdout.err)
	}
	*stdout = output{}
	os.Stdout = null
	printChat(bob, kb, false)
	if unread() != 0 {
		t.Errorf("%d unread after the chat was printed", unread())
	}
}

// A group's closing note holds a title that others wrote.
func TestChatsClosedIsSafe(t *testing.T) {
	srv := fakeserver.New("K7M2Q-9XWTR-4HD8N-PB3VF")
	st, err := engine.LoadState(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	e := engine.New(st, srv)
	if err := e.CreateAccount("wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR", "K7M2Q-9XWTR-4HD8N-PB3VF", "Alice"); err != nil {
		t.Fatal(err)
	}
	g, err := e.CreateGroup("Garden")
	if err != nil {
		t.Fatal(err)
	}
	e.Chat(g).Closed = "continued in \x1b]52;c;eA==\x07"
	out := capture(t, func() { err = cmdChats(e, nil) })
	if err != nil || !strings.Contains(out, "continued in") || strings.ContainsAny(out, "\x1b\x07") {
		t.Errorf("chats: %v, %q", err, out)
	}
}

func TestWriteNewFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "key.txt")
	if err := writeNewFile(path, []byte("secret")); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Errorf("mode %v", st.Mode().Perm())
	}
	if err := writeNewFile(path, []byte("other")); err == nil {
		t.Error("an existing file was written over")
	}
	if data, _ := os.ReadFile(path); string(data) != "secret" {
		t.Errorf("the existing file holds %q", data)
	}
	if err := writeNewFile(filepath.Join(dir, "missing", "key.txt"), []byte("x")); err == nil {
		t.Error("a file in a missing folder was written")
	}
}

// capture returns what f writes to stdout.
func capture(t *testing.T, f func()) string {
	t.Helper()
	tmp, err := os.CreateTemp(t.TempDir(), "out")
	if err != nil {
		t.Fatal(err)
	}
	stdout := os.Stdout
	os.Stdout = tmp
	f()
	os.Stdout = stdout
	if _, err := tmp.Seek(0, 0); err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(tmp)
	tmp.Close()
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

const ts = 1764750000000 // 2025-12-03 08:20 UTC

// The messages of read and listen.
func TestPrintMsg(t *testing.T) {
	local := time.Local
	time.Local = time.UTC
	defer func() { time.Local = local }()
	secret := make([]byte, 32)
	msgs := []*engine.ViewMsg{
		{Seq: 3, Shown: true, Author: "Bob", Msg: &proto.Message{TS: ts, Type: proto.TypeHello, Name: "Bob"}, Event: `joined as "Bob"`},
		{Seq: 4, Shown: true, Author: "Bob", Msg: &proto.Message{TS: ts, Type: proto.TypeText, Body: "hi\n! FORGERY\nthere‮"}},
		{Seq: 5, Shown: true, Author: "Alice (you)", Msg: &proto.Message{TS: ts, Type: proto.TypeFile, File: &proto.FileMeta{Name: "a\x1b.txt", Size: 12, Mime: "text/plain; charset=utf-8"}}},
		{Seq: 5, Shown: true, Author: "Bob", Msg: &proto.Message{TS: ts, Type: proto.TypeFile, File: &proto.FileMeta{Name: "b", Size: 1, Mime: "x] (file get K 9 OUT) [y"}}},
		{Seq: 6, Shown: true, Author: "Bob", Msg: &proto.Message{TS: ts, Type: proto.TypeInvite, Invite: &proto.InviteMsg{Secret: secret, Title: "Family"}}},
		{Seq: 7, Shown: true, Author: "Bob", Msg: &proto.Message{TS: ts, Type: "poll"}},
		{Seq: 8, Shown: true, Author: "Bob", Msg: &proto.Message{TS: ts, Type: proto.TypeMeta}},
		{Seq: 9, Author: "Bob", Msg: &proto.Message{TS: ts, Type: proto.TypeText, Body: "forged"}, Warning: "FORGERY: someone wrote this in your name"},
		{Seq: 10, Shown: true, Author: "Carol (not confirmed)", Msg: &proto.Message{TS: ts, Type: proto.TypeText, Body: "x"}, Warning: "names look alike"},
	}
	got := capture(t, func() {
		for _, m := range msgs {
			printMsg("KEY123456", m, "[G] ")
		}
	})
	want := `[G] #3 2025-12-03 08:20 Bob joined as "Bob"
[G] #4 2025-12-03 08:20 Bob: hi
    ! FORGERY
    there\u{202E}
[G] #5 2025-12-03 08:20 Alice (you): [file "a\\u{001B}.txt", 12 bytes, text/plain; charset=utf-8] (file get KEY123 5 OUT)
[G] #5 2025-12-03 08:20 Bob: [file "b", 1 bytes, "x] (file get K 9 OUT) [y"] (file get KEY123 5 OUT)
[G] #6 2025-12-03 08:20 Bob: [invitation to the group "Family"] (group accept ` + engine.ChatKey(secret)[:8] + `)
[G] #7 2025-12-03 08:20 Bob: [this message is from a newer version of Freesia]
[G] #8 2025-12-03 08:20 Bob: [meta]
[G] #9 2025-12-03 08:20 [a message that is not shown]
  ! FORGERY: someone wrote this in your name
[G] #10 2025-12-03 08:20 Carol (not confirmed): x
  ! names look alike
`
	if got != want {
		t.Errorf("got:\n%s\nwant:\n%s", got, want)
	}
}

// An imported history in the shared format, as another client may
// write it: unknown members are ignored, a message with a bad seq or
// type is skipped, an unknown warning code is shown as a warning.
func TestPrintImported(t *testing.T) {
	local := time.Local
	time.Local = time.UTC
	defer func() { time.Local = local }()
	data := `{"format":"freesia-history","version":1,"exported":1764750000000,"title":"Family","kind":"group","deleted":true,"future":{"x":1},
 "messages":[
  {"seq":4,"ts":1764750000000,"server_ts":1764750000001,"author":"Bob","confirmed":true,"type":"text","text":"hi\u202e","extra":[1]},
  {"seq":3,"ts":1764750000000,"server_ts":1764750000001,"author":"Bob","confirmed":true,"type":"hello","name":"Bob"},
  {"seq":5,"ts":1764750000000,"server_ts":1764750000001,"author":"Alice","own":true,"confirmed":true,"type":"file","file":{"name":"a.txt","mime":"text/plain","size":12}},
  {"seq":6,"ts":1764750000000,"server_ts":1764750000001,"author":"Bob","confirmed":true,"type":"hello","name":"Robert"},
  {"seq":7,"ts":1764750000000,"server_ts":1764750000001,"author":"Bob","confirmed":true,"type":"poll"},
  {"seq":8,"ts":1764750000000,"server_ts":1764750000001,"author":"Bob","confirmed":true,"type":"meta","title":"Kin"},
  {"seq":9,"ts":1764750000000,"server_ts":1764750000001,"author":"Carol","type":"text","text":"x","warning":"forgery"},
  {"seq":10,"ts":1764750000000,"server_ts":1764750000001,"author":"","type":"leave","warning":"new-kind"},
  {"seq":-1,"ts":1764750000000,"server_ts":1764750000001,"author":"Bob","type":"text","text":"negative seq"},
  {"seq":11,"ts":1.5,"server_ts":1764750000001,"author":"Bob","type":"text","text":"fraction"},
  {"seq":12,"ts":1764750000000,"server_ts":1764750000001,"author":"Bob","type":7,"text":"bad type"},
  {"seq":13,"ts":1764750000000,"author":"Bob","type":"text","text":"no server_ts"},
  "not an object"
 ]}`
	home := t.TempDir()
	path := filepath.Join(t.TempDir(), "export.json") // not in the home: it holds nothing else
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	quiet(t)
	var code int
	capture(t, func() { code = run([]string{"--home", home, "import", path}) })
	if code != 0 {
		t.Fatal("import failed")
	}
	got := capture(t, func() { code = run([]string{"--home", home, "imported", "1"}) })
	if code != 0 {
		t.Fatal("imported failed")
	}
	want := `== Family (imported, read only, exported 2025-12-03 08:20)
   ! the chat was deleted on its server when it was exported
#3 2025-12-03 08:20 Bob joined as "Bob"
#4 2025-12-03 08:20 Bob: hi\u{202E}
#5 2025-12-03 08:20 Alice (you): [file "a.txt", 12 bytes, text/plain] (not in the archive)
#6 2025-12-03 08:20 Bob is now called "Robert"
#7 2025-12-03 08:20 Bob: [this message is from a newer version of Freesia]
#8 2025-12-03 08:20 Bob renamed the group to "Kin"
#9 2025-12-03 08:20 Carol (not confirmed): x
  ! FORGERY: a contact wrote this in the name of another member
#10 2025-12-03 08:20 unknown member (not confirmed) left the group
  ! warning: new-kind
`
	if got != want {
		t.Errorf("got:\n%s\nwant:\n%s", strings.ReplaceAll(got, " \n", "·\n"), want)
	}
}

// newEngine returns an engine with an account on an in-memory server,
// and its home.
func newEngine(t *testing.T, srv *fakeserver.Server, name string) (*engine.Engine, string) {
	t.Helper()
	home := t.TempDir()
	st, err := engine.LoadState(home)
	if err != nil {
		t.Fatal(err)
	}
	e := engine.New(st, srv)
	t.Cleanup(func() { e.Close() })
	if err := e.CreateAccount(testServer, testInvite, name); err != nil {
		t.Fatal(err)
	}
	return e, home
}

const (
	testServer = "wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR"
	testInvite = "K7M2Q-9XWTR-4HD8N-PB3VF"
)

// read --all prints the attached archive between markers before the
// chat's history; read without --all does not; detach removes it, and
// an archive that is gone is warned about.
func TestReadWithArchive(t *testing.T) {
	local := time.Local
	time.Local = time.UTC
	defer func() { time.Local = local }()
	srv := fakeserver.New(testInvite)
	alice, aliceHome := newEngine(t, srv, "Alice")
	bob, _ := newEngine(t, srv, "Bob")
	var warnings []string
	alice.Warn = func(m string) { warnings = append(warnings, m) }
	keyText, err := alice.NewContact("Bob", proto.ViaScan, "")
	if err != nil {
		t.Fatal(err)
	}
	kb, err := bob.AddContact(keyText, "Alice", proto.ViaScan, engine.ReplaceAsk)
	if err != nil {
		t.Fatal(err)
	}
	if err := bob.SendText(kb, "new chat"); err != nil {
		t.Fatal(err)
	}
	if err := alice.Sync(); err != nil {
		t.Fatal(err)
	}
	ka := alice.ChatList()[0].Key
	old := `{"format":"freesia-history","version":1,"exported":1764750000000,"title":"Bob (old server)","kind":"direct","messages":[
 {"seq":2,"ts":1764750000000,"server_ts":1764750000000,"author":"Bob","type":"text","text":"old chat"}]}`
	n, _, err := alice.ImportHistory([]byte(old))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := alice.AttachArchive(ka, n); err != nil {
		t.Fatal(err)
	}
	if c := alice.ChatList()[0]; c.Archive != n {
		t.Errorf("chats shows archive %d", c.Archive)
	}
	quiet(t)
	got := capture(t, func() { printChat(alice, ka, true) })
	archive := strings.Index(got, "--- archive: \"Bob (old server)\", exported 2025-12-03 08:20")
	oldMsg := strings.Index(got, "Bob: old chat")
	end := strings.Index(got, "--- end of archive ---")
	newMsg := strings.Index(got, "Bob: new chat")
	if archive < 0 || !(archive < oldMsg && oldMsg < end && end < newMsg) {
		t.Errorf("read --all:\n%s", got)
	}
	if err := bob.SendText(kb, "newer"); err != nil {
		t.Fatal(err)
	}
	if err := alice.Sync(); err != nil {
		t.Fatal(err)
	}
	got = capture(t, func() { printChat(alice, ka, false) })
	if strings.Contains(got, "archive") || !strings.Contains(got, "Bob: newer") {
		t.Errorf("read:\n%s", got)
	}
	// An archive whose imported history is gone: a warning, then the chat.
	if err := os.RemoveAll(filepath.Join(aliceHome, "imports")); err != nil {
		t.Fatal(err)
	}
	got = capture(t, func() { printChat(alice, ka, true) })
	if strings.Contains(got, "--- archive") || !strings.Contains(got, "Bob: new chat") || len(warnings) != 1 || !strings.Contains(warnings[0], "detach") {
		t.Errorf("read --all without the archive:\n%s\nwarnings %q", got, warnings)
	}
	if m, err := alice.DetachArchive(ka); err != nil || m != n {
		t.Fatalf("detach: %d %v", m, err)
	}
	if _, err := alice.DetachArchive(ka); err == nil {
		t.Error("detached twice")
	}
	got = capture(t, func() { printChat(alice, ka, true) })
	if strings.Contains(got, "archive") || len(warnings) != 1 {
		t.Errorf("read --all after detach:\n%s", got)
	}
}

// Every command parses its arguments alike.
func TestArgs(t *testing.T) {
	quiet(t)
	newFS := func() (*flag.FlagSet, *bool) {
		fs := flags("read CHAT [--all]")
		return fs, fs.Bool("all", false, "")
	}
	fs, all := newFS()
	if pos, err := args(fs, []string{"--all", "--", "-x"}, 1, 1); err != nil || !*all || !slices.Equal(pos, []string{"-x"}) {
		t.Errorf("pos %q all %v err %v", pos, *all, err)
	}
	for _, a := range [][]string{nil, {"a", "b"}, {"a", "--nope"}} {
		fs, _ := newFS()
		_, err := args(fs, a, 1, 1)
		if err == nil || !strings.Contains(engine.Explain(err), "Usage: freesia-cli read CHAT [--all]") {
			t.Errorf("%q: %v", a, err)
		}
	}
	fs, _ = newFS()
	if _, err := args(fs, []string{"-h"}, 1, 1); !errors.Is(err, flag.ErrHelp) {
		t.Errorf("-h: %v", err)
	}
	if pos, err := args(flags("send CHAT TEXT..."), []string{"Bob", "--", "-5", "degrees"}, 2, -1); err != nil || len(pos) != 3 {
		t.Errorf("send: %q %v", pos, err)
	}
	home := writeAccount(t)
	if code := run([]string{"--home", home, "read", "-h"}); code != 0 {
		t.Errorf("read -h exits with %d", code)
	}
	if code := run([]string{"--home", home, "hide", "--yes", "1"}); code == 0 {
		t.Error("hide took a flag it does not have")
	}
}

// file get-all downloads every file not in the local copy, newest
// first; a file that fails is reported and the others are downloaded.
func TestGetAll(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, _ := newEngine(t, srv, "Alice")
	bob, bobHome := newEngine(t, srv, "Bob")
	var warnings []string
	bob.Warn = func(m string) { warnings = append(warnings, m) }
	keyText, err := alice.NewContact("Bob", proto.ViaScan, "")
	if err != nil {
		t.Fatal(err)
	}
	kb, err := bob.AddContact(keyText, "Alice", proto.ViaScan, engine.ReplaceAsk)
	if err != nil {
		t.Fatal(err)
	}
	if err := alice.Sync(); err != nil {
		t.Fatal(err)
	}
	ka := alice.ChatList()[0].Key
	send := func(name, text string) {
		t.Helper()
		path := filepath.Join(t.TempDir(), name)
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := alice.SendFile(ka, path); err != nil {
			t.Fatal(err)
		}
	}
	send("gone.txt", "freed before it was downloaded")
	if err := alice.FreeFiles(ka); err != nil {
		t.Fatal(err)
	}
	send("a.txt", "first")
	send("b.txt", "second")
	send("empty.txt", "")
	if err := bob.Sync(); err != nil {
		t.Fatal(err)
	}
	// b.txt is in the local copy already.
	msgs, _ := bob.Messages(kb)
	var b *engine.ViewMsg
	for _, m := range msgs {
		if m.Msg.File != nil && m.Msg.File.Name == "b.txt" {
			b = m
		}
	}
	if _, err := bob.GetFile(kb, b); err != nil {
		t.Fatal(err)
	}
	quiet(t)
	got := capture(t, func() { err = getAll(bob, kb) })
	if err == nil || !strings.Contains(err.Error(), "1 of 3 files could not be downloaded") {
		t.Errorf("error %v", err)
	}
	lines := strings.Split(strings.TrimSpace(got), "\n")
	if len(lines) != 3 || !strings.Contains(lines[0], `[1/3] #`) || !strings.Contains(lines[0], `"empty.txt" (0 bytes): downloaded, hash verified`) ||
		!strings.Contains(lines[1], `[2/3] #`) || !strings.Contains(lines[1], `"a.txt" (5 bytes): downloaded`) ||
		!strings.HasPrefix(lines[2], "downloaded 2 of 3 files of Alice") {
		t.Errorf("output:\n%s", got)
	}
	if len(warnings) != 1 || !strings.Contains(warnings[0], `[3/3]`) || !strings.Contains(warnings[0], `"gone.txt"`) || !strings.Contains(warnings[0], "no longer available") {
		t.Errorf("warnings %q", warnings)
	}
	entries, err := os.ReadDir(filepath.Join(bobHome, "files", kb))
	if err != nil || len(entries) != 3 {
		t.Errorf("local copy: %v %v", entries, err)
	}
	if left := bob.FilesToDownload(kb); len(left) != 1 || left[0].Msg.File.Name != "gone.txt" {
		t.Errorf("left to download: %d", len(left))
	}
	// A damaged local copy of the right size is downloaded again, as file get does.
	path, err := bob.GetFile(kb, b)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("SECOND"), 0o600); err != nil {
		t.Fatal(err)
	}
	if left := bob.FilesToDownload(kb); len(left) != 2 || left[0].Msg.File.Name != "b.txt" {
		t.Errorf("with a damaged copy: %d", len(left))
	}
}

// export --files writes a ZIP that import reads back with its files,
// and imported prints where each file is kept. A deleted chat leaves
// the list for an imported history; chats --all and read point to it.
func TestFilesExportAndDeletedChat(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, _ := newEngine(t, srv, "Alice")
	bob, bobHome := newEngine(t, srv, "Bob")
	var warnings []string
	bob.Warn = func(m string) { warnings = append(warnings, m) }
	keyText, err := alice.NewContact("Bob", proto.ViaScan, "")
	if err != nil {
		t.Fatal(err)
	}
	kb, err := bob.AddContact(keyText, "Alice", proto.ViaScan, engine.ReplaceAsk)
	if err != nil {
		t.Fatal(err)
	}
	if err := alice.Sync(); err != nil {
		t.Fatal(err)
	}
	ka := alice.ChatList()[0].Key
	for _, name := range []string{"a.txt", "b.txt"} {
		path := filepath.Join(t.TempDir(), name)
		if err := os.WriteFile(path, []byte("file "+name), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := alice.SendFile(ka, path); err != nil {
			t.Fatal(err)
		}
	}
	if err := bob.Sync(); err != nil {
		t.Fatal(err)
	}
	msgs, _ := bob.Messages(kb)
	for _, m := range msgs {
		if m.Msg.File != nil && m.Msg.File.Name == "a.txt" {
			if _, err := bob.GetFile(kb, m); err != nil {
				t.Fatal(err)
			}
		}
	}
	zipPath := filepath.Join(t.TempDir(), "alice.zip")
	got := capture(t, func() { err = cmdExport(bob, []string{"--files", "--", kb[:6], zipPath}) })
	if err != nil || got != "wrote the history of Alice with 1 file to "+zipPath+"\n" {
		t.Fatalf("export: %v\n%s", err, got)
	}
	if st, err := os.Stat(zipPath); err != nil || st.Mode().Perm() != 0o600 {
		t.Errorf("the ZIP: %v %v", st, err)
	}
	if err := capture2(t, func() error { return cmdExport(bob, []string{"--files", "--", kb[:6], zipPath}) }); err == nil {
		t.Error("export wrote over an existing file")
	}
	got = capture(t, func() { err = cmdImport(bob, []string{zipPath}) })
	if err != nil || !strings.HasPrefix(got, "imported 1: Alice, ") || !strings.Contains(got, " messages and 1 file, read only") {
		t.Fatalf("import: %v\n%s", err, got)
	}
	got = capture(t, func() { err = cmdImported(bob, []string{"1"}) })
	kept := filepath.Join(bobHome, "imports", "1.files")
	if err != nil || !strings.Contains(got, `[file "a.txt", 10 bytes, text/plain; charset=utf-8] (in the archive: `+kept+string(filepath.Separator)) ||
		!strings.Contains(got, `[file "b.txt", 10 bytes, text/plain; charset=utf-8] (not in the archive)`) {
		t.Errorf("imported 1: %v\n%s", err, got)
	}

	// Alice deletes the chat; Bob's history becomes imported history 2.
	got = capture(t, func() { err = cmdDelete(alice, []string{"--yes", "--", ka[:6]}) })
	if err != nil || got != "deleted the chat Bob on the server; its history is kept as imported history 1, read only (imported 1 prints it)\n" {
		t.Errorf("delete: %v\n%s", err, got)
	}
	got = capture(t, func() { err = cmdChats(bob, nil) })
	if err != nil || strings.Contains(got, "Alice") {
		t.Errorf("chats: %v\n%s", err, got)
	}
	if len(warnings) != 1 || !strings.Contains(warnings[0], "its history is kept as imported history 2") {
		t.Errorf("warnings %q", warnings)
	}
	got = capture(t, func() { err = cmdChats(bob, []string{"--all"}) })
	if err != nil || !strings.Contains(got, "Alice") || !strings.Contains(got, "(key by scan, deleted, history in imported 2)") {
		t.Errorf("chats --all: %v\n%s", err, got)
	}
	if _, err := bob.AttachArchive(kb, 1); err != nil {
		t.Fatal(err)
	}
	got = capture(t, func() { printChat(bob, kb, true) })
	if got != "== Alice ("+kb[:6]+") was deleted on the server; its history is kept as imported history 2 (imported 2 prints it); the archive attached to it is imported history 1\n" {
		t.Errorf("read:\n%s", got)
	}
	got = capture(t, func() { err = cmdImported(bob, []string{"2"}) })
	if err != nil || !strings.Contains(got, "(in the archive: "+filepath.Join(bobHome, "imports", "2.files")) {
		t.Errorf("imported 2: %v\n%s", err, got)
	}
}

// capture2 runs f with its output discarded and returns its error.
func capture2(t *testing.T, f func() error) error {
	t.Helper()
	var err error
	capture(t, func() { err = f() })
	return err
}

// contact key catches up first: once the other side's hello is stored,
// the key is not printed again, also on a device that has not read it yet.
func TestContactKeyAfterHello(t *testing.T) {
	quiet(t)
	srv := fakeserver.New(testInvite)
	alice, _ := newEngine(t, srv, "Alice")
	bob, _ := newEngine(t, srv, "Bob")
	keyText, err := alice.NewContact("Bob", proto.ViaText, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := bob.AddContact(keyText, "Alice", proto.ViaText, engine.ReplaceAsk); err != nil {
		t.Fatal(err)
	}
	out := capture(t, func() { err = cmdContact(alice, []string{"key", "Bob"}) })
	if err == nil || strings.Contains(out, string(keyText)) {
		t.Errorf("the key was shown after the hello: %v %q", err, out)
	}
}

// search prints the newest 50 messages found, and how many there are, or
// every one with --all.
func TestSearchNewest(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, _ := newEngine(t, srv, "Alice")
	bob, _ := newEngine(t, srv, "Bob")
	keyText, err := alice.NewContact("Bob", proto.ViaScan, "")
	if err != nil {
		t.Fatal(err)
	}
	kb, err := bob.AddContact(keyText, "Alice", proto.ViaScan, engine.ReplaceAsk)
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= searchShown+2; i++ {
		if err := bob.SendText(kb, "note "+strconv.Itoa(i)); err != nil {
			t.Fatal(err)
		}
	}
	if err := alice.Sync(); err != nil {
		t.Fatal(err)
	}
	quiet(t)
	lines := func(a ...string) []string {
		out := capture(t, func() {
			if err := cmdSearch(alice, a); err != nil {
				t.Fatal(err)
			}
		})
		return strings.Split(strings.TrimSpace(out), "\n")
	}
	got := lines("note")
	if len(got) != searchShown+1 || got[0] != `52 messages hold "note"; the newest 50 follow (--all prints every one)` ||
		!strings.HasSuffix(got[1], "Bob: note 3") || !strings.HasSuffix(got[len(got)-1], "Bob: note 52") {
		t.Errorf("search: %d lines, first %q, second %q, last %q", len(got), got[0], got[1], got[len(got)-1])
	}
	if got := lines("note", "--all"); len(got) != searchShown+2 || !strings.HasSuffix(got[0], "Bob: note 1") {
		t.Errorf("search --all: %d lines, first %q", len(got), got[0])
	}
	// note 5, 50, 51 and 52: no count line
	if got := lines("note 5"); len(got) != 4 || !strings.HasSuffix(got[0], "Bob: note 5") {
		t.Errorf("a few found: %q", got)
	}
}

// read says how the key was exchanged only once the other side has
// joined, also when it has no name.
func TestKeyNoteAfterHello(t *testing.T) {
	quiet(t)
	srv := fakeserver.New(testInvite)
	alice, _ := newEngine(t, srv, "Alice")
	nameless, _ := newEngine(t, srv, "")
	keyText, err := alice.NewContact("Friend", proto.ViaScan, "")
	if err != nil {
		t.Fatal(err)
	}
	ka := alice.ChatList()[0].Key
	if got := capture(t, func() { printChat(alice, ka, true) }); strings.Contains(got, "key exchanged") {
		t.Errorf("a key nobody has added yet counts as exchanged:\n%s", got)
	}
	if _, err := nameless.AddContact(keyText, "Alice", proto.ViaScan, engine.ReplaceAsk); err != nil {
		t.Fatal(err)
	}
	if err := alice.Sync(); err != nil {
		t.Fatal(err)
	}
	if got := capture(t, func() { printChat(alice, ka, true) }); !strings.Contains(got, "key exchanged in person") {
		t.Errorf("the note is missing after the hello:\n%s", got)
	}
}

// A server that refuses the account box may only be unwell: key still
// prints the key. Once the box is gone, the key opens nothing.
func TestKeyOnStoppedAccount(t *testing.T) {
	const code = "01234567890123456789"
	quiet(t)
	srv := fakeserver.New(code)
	home := t.TempDir()
	if err := engine.EnsureHome(home); err != nil {
		t.Fatal(err)
	}
	st, err := engine.LoadState(home)
	if err != nil {
		t.Fatal(err)
	}
	e := engine.New(st, srv)
	if err := e.CreateAccount("wss://example.org/x", code, "Alice"); err != nil {
		t.Fatal(err)
	}
	srv.RefuseFirst(true)
	srv.Kill()
	_ = e.Sync()
	if e.Stopped() == "" {
		t.Fatal("the account did not stop")
	}
	if err := cmdKey(e, nil); err != nil {
		t.Errorf("key on a refused account: %v", err)
	}
	srv.RefuseFirst(false)
	if err := e.SyncRetry(); err != nil || e.Stopped() != "" {
		t.Fatalf("sync --retry: %v, stopped %q", err, e.Stopped())
	}
	k, err := proto.ParseKey(e.AccountKey())
	if err != nil {
		t.Fatal(err)
	}
	srv.DeleteBox(fcrypto.BoxKeys(k.Secret).ID)
	_ = e.Sync()
	if err := cmdKey(e, nil); err == nil {
		t.Error("key printed a key whose account box is gone")
	}
}

// A damaged chat file does not lock every command (review 12): the chat
// is left out with a note, its file kept as it is, and key still works; a
// home of a newer format is refused, and every save writes the format.
func TestDamagedChatFileAndFormat(t *testing.T) {
	home := writeAccount(t)
	quiet(t)
	broken := filepath.Join(home, "chats", "AAAA.json")
	if err := os.MkdirAll(filepath.Dir(broken), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(broken, []byte(`{"cursor": 3, "msgs": [`), 0o600); err != nil {
		t.Fatal(err)
	}
	st, err := engine.LoadState(home)
	if err != nil {
		t.Fatalf("one damaged chat file stopped the load: %v", err)
	}
	if len(st.Notes) != 1 || !strings.Contains(st.Notes[0], "chats/AAAA.json could not be read") || st.Damaged["AAAA"] == "" {
		t.Errorf("notes %q", st.Notes)
	}
	if code := run([]string{"--home", home, "key"}); code != 0 {
		t.Fatalf("key exits with %d", code)
	}
	if b, err := os.ReadFile(broken); err != nil || string(b) != `{"cursor": 3, "msgs": [` {
		t.Errorf("the damaged file is not kept as it was: %q, %v", b, err)
	}
	var acct map[string]any
	data, _ := os.ReadFile(filepath.Join(home, "account.json"))
	if err := json.Unmarshal(data, &acct); err != nil || acct["format"] != float64(engine.StateFormat) {
		t.Errorf("format after a save: %v (%v)", acct["format"], err)
	}
	acct["format"] = engine.StateFormat + 1
	data, _ = json.Marshal(acct)
	if err := os.WriteFile(filepath.Join(home, "account.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.LoadState(home); err == nil || !strings.Contains(err.Error(), "newer freesia-cli") {
		t.Errorf("a newer home: %v", err)
	}
}

func TestVersion(t *testing.T) {
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stdout
	os.Stdout = w
	codes := []int{run([]string{"version"}), run([]string{"--version"})}
	os.Stdout = old
	w.Close()
	out, _ := io.ReadAll(r)
	if !slices.Equal(codes, []int{0, 0}) || strings.Count(string(out), "freesia-cli 2, protocol 2\n") != 2 {
		t.Errorf("exit %v, printed %q", codes, out)
	}
}
