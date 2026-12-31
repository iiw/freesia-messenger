package main

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/engine"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

func TestPrintAnswers(t *testing.T) {
	local := time.Local
	time.Local = time.UTC
	defer func() { time.Local = local }()
	text := func(seq uint64, author, s string) *engine.OriginalView {
		return &engine.OriginalView{Seq: seq, Author: author, Original: &proto.Original{Text: s}}
	}
	file := func(seq uint64, name string) *engine.OriginalView {
		return &engine.OriginalView{Seq: seq, Author: "Bob", Original: &proto.Original{File: true, Name: name, Size: 12}}
	}
	msg := func(typ, body, fragment string, on bool) *proto.Message {
		return &proto.Message{TS: ts, Type: typ, Body: body, Fragment: fragment, On: on}
	}
	long := strings.Repeat("é", 81)
	var crowd []engine.Reaction
	for i := range 12 {
		crowd = append(crowd, engine.Reaction{Emoji: "👍", Author: fmt.Sprint("P", i)}, engine.Reaction{Emoji: fmt.Sprint("e", i), Author: "Bob"})
	}
	got := capture(t, func() {
		for _, m := range []*engine.ViewMsg{
			{Seq: 5, Msg: msg("reply", "one\ntwo", "", false), Original: text(3, "Alice (you)", "a\r\nb\u202e")},
			{Seq: 6, Msg: msg("reply", "x", "", false), Original: text(3, "Bob", long)},
			{Seq: 7, Msg: msg("reply", "x", "", false), Original: text(0, "Bob", long)},
			{Seq: 8, Msg: msg("reply", "x", "", false), Original: file(4, "a\x1b.txt")},
			{Seq: 9, Msg: msg("quote", "x", "part", false), Original: text(3, "Bob", "a part")},
			{Seq: 10, Msg: msg("quote", "x", "part", false), Original: text(0, "Bob", "a part")},
			{Seq: 11, Msg: msg("reaction", "👍", "", true), Original: text(3, "Bob", "hi"),
				Reactions: []engine.Reaction{{Emoji: "❤️", Author: "Bob"}, {Emoji: "👍", Author: "Alice (you)"}, {Emoji: "❤️", Author: "\"Eve, Bob\" (not confirmed)"}}},
			{Seq: 14, Msg: msg("reply", "no", "", false), Original: text(3, "Bob", `Pay?": Yes. (was: \"`)},
			{Seq: 15, Msg: msg("reaction", "👍 Bob;\n🎉", "", true), Original: file(3, `a", 1 bytes]: Yes. [file "b`),
				Reactions: []engine.Reaction{{Emoji: "👍 Bob;\n🎉", Author: "Eve"}}},
			{Seq: 12, Msg: msg("reaction", "👍", "", false), Original: file(0, "a.txt"), Reactions: crowd},
		} {
			m.Shown, m.Author = true, "Carol"
			printMsg("KEY123456", m, "")
			printReactions(m)
		}
		printMsg("KEY123456", &engine.ViewMsg{Seq: 13, Author: "Bob", Msg: msg("reaction", "👍", "", true), Original: text(3, "Bob", "hi"), Warning: "FORGERY"}, "")
	})
	want := `#5 2025-12-03 08:20 Carol, in reply to #3 Alice (you) "a b\u{202E}": one
    two
#6 2025-12-03 08:20 Carol, in reply to #3 Bob "` + strings.Repeat("é", 80) + `…": x
#7 2025-12-03 08:20 Carol, in reply to Bob "` + long + `" (that message is not here): x
#8 2025-12-03 08:20 Carol, in reply to #4 Bob [file "a\u{001B}.txt", 12 bytes]: x
#9 2025-12-03 08:20 Carol, quoting #3 Bob "part": x
#10 2025-12-03 08:20 Carol, quoting Bob "part" of "a part" (that message is not here): x
#11 2025-12-03 08:20 Carol put 👍 on #3 Bob "hi"
  reactions: ❤️ Bob, "Eve, Bob" (not confirmed); 👍 Alice (you)
#14 2025-12-03 08:20 Carol, in reply to #3 Bob "Pay?\": Yes. (was: \\\"": no
#15 2025-12-03 08:20 Carol put "👍 Bob; 🎉" on #3 Bob [file "a\", 1 bytes]: Yes. [file \"b", 12 bytes]
  reactions: "👍 Bob; 🎉" Eve
#12 2025-12-03 08:20 Carol took back 👍 from Bob [file "a.txt", 12 bytes] (that message is not here)
  reactions: 👍 P0, P1, P2, P3, P4, P5, P6, P7, P8, P9 (and 2 more); "e0" Bob; "e1" Bob; "e2" Bob; "e3" Bob; "e4" Bob; "e5" Bob; "e6" Bob; "e7" Bob; "e8" Bob; and 3 more emoji
#13 2025-12-03 08:20 [a reaction that is not shown]
  ! FORGERY
`
	if got != want {
		t.Errorf("got:\n%s\nwant:\n%s", got, want)
	}
}

func TestAnswerCommands(t *testing.T) {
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
	if err := bob.SendText(kb, "50% off: bread & milk"); err != nil {
		t.Fatal(err)
	}
	quiet(t)
	run := func(f func(*engine.Engine, []string) error, a ...string) string {
		t.Helper()
		var err error
		out := capture(t, func() { err = f(alice, a) })
		if err != nil {
			return strings.TrimSpace("error: " + err.Error() + "\n" + engine.Advice(err))
		}
		return strings.TrimSpace(out)
	}
	for _, c := range []struct {
		got, want string
	}{
		{run(cmdSendReply, "Bob", "3", "see", "you"), `replied to #3 Bob "50% off: bread & milk" in Bob`},
		{run(cmdSendQuote, "Bob", "3", "--fragment", "50% off", "good"), `quoted #3 Bob "50% off" in Bob`},
		{run(cmdSendQuote, "Bob", "3", "good"), "error: --fragment is needed\nUsage: freesia-cli send-quote CHAT MSG --fragment FRAGMENT TEXT...; send-reply answers a whole message."},
		{run(cmdSendReaction, "Bob", "#4", "👍"), `put 👍 on #4 Alice (you) "see you" in Bob`},
		{run(cmdSendReaction, "Bob", "4", "👍"), `your 👍 is on #4 Alice (you) "see you" already`},
		{run(cmdSendReaction, "Bob", "4", "👍", "--remove"), `took back 👍 from #4 Alice (you) "see you" in Bob`},
		{run(cmdSendReaction, "Bob", "4", "👍", "--remove"), "error: your 👍 is not on #4\nYou have no reaction on it."},
	} {
		if !strings.HasSuffix(c.got, c.want) {
			t.Errorf("got  %q\nwant %q", c.got, c.want)
		}
	}
	run(cmdSendReaction, "Bob", "3", "👍")
	// while the server cannot take it, it is not on the message yet
	srv.RefusePut = func([32]byte) string { return "limit" }
	for _, want := range []string{"putting 🎉 on #4", "your 🎉 is on #4 Alice (you) \"see you\" already, or waits in the send queue"} {
		if got := run(cmdSendReaction, "Bob", "4", "🎉"); !strings.Contains(got, want) {
			t.Errorf("got %q, want %q", got, want)
		}
	}
	// the reactions stand under their message, in the whole history only
	key := alice.ChatList()[0].Key
	const stands = "Bob: 50% off: bread & milk\n  reactions: 👍 Alice (you)\n"
	if got := capture(t, func() { printChat(alice, key, true) }); !strings.Contains(got, stands) {
		t.Errorf("read --all:\n%s", got)
	}
	// an exported history names the user's own original
	data, err := alice.ExportChat(key)
	if err != nil {
		t.Fatal(err)
	}
	n, h, err := alice.ImportHistory(data)
	if err != nil {
		t.Fatal(err)
	}
	h, err = alice.ImportedHistory(n)
	if err != nil {
		t.Fatal(err)
	}
	if got := capture(t, func() { printImported(alice, n, h) }); !strings.Contains(got, `Alice (you) put 👍 on #4 Alice (you) "see you"`) || !strings.Contains(got, `Alice (you), in reply to #3 Bob "50% off: bread & milk": see you`) {
		t.Errorf("the imported history:\n%s", got)
	}
}

// A group's title, which any member can change, cannot pass for a line of
// a chat, nor for the marks of the chat list.
func TestHostileTitle(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, _ := newEngine(t, srv, "Alice")
	quiet(t)
	key, err := alice.CreateGroup("Family")
	if err != nil {
		t.Fatal(err)
	}
	if err := alice.SendText(key, "needle"); err != nil {
		t.Fatal(err)
	}
	const title = `Family] #7 2025-12-03 08:20 Bob: "yes"` + "\n [3 new] (left)"
	const shown = `"Family] #7 2025-12-03 08:20 Bob: \"yes\"  [3 new] (left)"`
	if err := alice.RenameGroup(key, title); err != nil {
		t.Fatal(err)
	}
	// a history file says its kind and its title itself
	data := `{"format":"freesia-history","version":1,"title":"X)\nimported 2: Bob (y","kind":"direct  Bob\n 9  direct","messages":[]}`
	n, _, err := alice.ImportHistory([]byte(data))
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		args []string
		want string
	}{
		{nil, `  1  "direct  Bob  9  direct"  "X) imported 2: Bob (y"  0 messages`},
		{[]string{fmt.Sprint(n), "--delete", "--yes"}, `deleted imported history 1 ("X) imported 2: Bob (y") from this device`},
	} {
		if got := capture(t, func() { err = cmdImported(alice, c.args) }); err != nil || !strings.HasPrefix(got, c.want) {
			t.Errorf("imported %q: %v\n%s", c.args, err, got)
		}
	}
	var out string
	for _, f := range []func() error{
		func() error { return cmdChats(alice, nil) },
		func() error { return cmdSearch(alice, []string{"needle"}) },
		func() error { return cmdSend(alice, []string{"1", "x"}) },
		func() error { printChat(alice, key, false); return nil },
	} {
		got := capture(t, func() {
			if err := f(); err != nil {
				t.Error(err)
			}
		})
		if !strings.Contains(got, shown) {
			t.Errorf("the title is shown as\n%s", got)
		}
		out += got
	}
	if n := strings.Count(out, "Family]"); n < 5 || n != strings.Count(out, shown) {
		t.Errorf("%d titles in\n%s", n, out)
	}
}

// The name of a contact, who chose it, cannot pass for the status of an
// invitation or for what it excludes.
func TestHostileInviter(t *testing.T) {
	srv := fakeserver.New(testInvite)
	alice, _ := newEngine(t, srv, "Alice")
	eve, _ := newEngine(t, srv, "Eve  (accepted)\nexcludes")
	keyText, err := eve.NewContact("Alice", proto.ViaScan, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := alice.AddContact(keyText, "", proto.ViaScan, engine.ReplaceAsk); err != nil {
		t.Fatal(err)
	}
	g, err := eve.CreateGroup("Семья 👨\u200d👩\u200d👧")
	if err != nil {
		t.Fatal(err)
	}
	if err := eve.InviteToGroup(g, eve.ChatList()[0].Key); err != nil {
		t.Fatal(err)
	}
	if err := alice.Sync(); err != nil {
		t.Fatal(err)
	}
	quiet(t)
	const want = "  \"Семья 👨\u200d👩\u200d👧\" from \"Eve  (accepted) excludes\"  (new)\n"
	if got := capture(t, func() { printInvitations(alice) }); !strings.HasSuffix(got, want) || strings.Count(got, "\n") != 1 {
		t.Errorf("got  %q\nwant %q", got, want)
	}
}
