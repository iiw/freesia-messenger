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
				Reactions: []engine.Reaction{{Emoji: "❤️", Author: "Bob"}, {Emoji: "👍", Author: "Alice (you)"}, {Emoji: "❤️", Author: "Eve\n#1 (not confirmed)"}}},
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
#10 2025-12-03 08:20 Carol, quoting Bob "part" (that message is not here): x
#11 2025-12-03 08:20 Carol put 👍 on #3 Bob "hi"
  reactions: ❤️ Bob, Eve
    #1 (not confirmed); 👍 Alice (you)
#12 2025-12-03 08:20 Carol took back 👍 from Bob [file "a.txt", 12 bytes] (that message is not here)
  reactions: 👍 P0, P1, P2, P3, P4, P5, P6, P7, P8, P9 and 2 more; e0 Bob; e1 Bob; e2 Bob; e3 Bob; e4 Bob; e5 Bob; e6 Bob; e7 Bob; e8 Bob; and 3 more emoji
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
}
