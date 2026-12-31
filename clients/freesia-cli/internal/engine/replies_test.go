package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// pair makes two clients with a direct chat.
func pair(t testing.TB) (srv *fakeserver.Server, alice, bob *client, ka, kb string) {
	srv = fakeserver.New(testInvite)
	alice, bob = newClient(t, srv, "Alice"), newClient(t, srv, "Bob")
	ka, kb = connect(t, alice, bob, "Bob", "Alice")
	return
}

// inject stores a message in a chat as its other side's client would, in
// a group with the tags of the secrets given.
func inject(srv *fakeserver.Server, chat, msg []byte, group bool, secrets ...[]byte) {
	k := fcrypto.BoxKeys(chat)
	text := msg
	if group {
		m, _ := proto.ParseMessage(msg)
		var tags []proto.TagEntry
		for _, s := range secrets {
			ak := fcrypto.AuthKey(s, k.ID)
			id, tag := fcrypto.TagID(ak, m.From), fcrypto.Tag(ak, msg)
			tags = append(tags, proto.TagEntry{ID: id[:], Tag: tag[:]})
		}
		text = proto.GroupRecordJSON(msg, tags)
	}
	srv.Inject(k.ID, fcrypto.Seal(k, fcrypto.Pad(text)))
}

// numberOf returns the #number of the message with a text.
func numberOf(t testing.TB, c *client, key, text string) string {
	t.Helper()
	msgs, _ := c.Messages(key)
	for _, m := range msgs {
		if m.Msg.Body == text || m.Msg.File != nil && m.Msg.File.Name == text {
			return fmt.Sprint(m.Seq)
		}
	}
	t.Fatalf("no message %q", text)
	return ""
}

// standing lists the reactions on the message with a number, as
// "emoji author".
func standing(t testing.TB, c *client, key, ref string) []string {
	t.Helper()
	m, err := c.FindMessage(key, ref)
	must(t, err)
	out := []string{}
	for _, r := range m.Reactions {
		out = append(out, r.Emoji+" "+r.Author)
	}
	return out
}

// The history of the test vectors, and the reactions that stand after it.
func TestStandingVectors(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "spec", "test-vectors.json"))
	must(t, err)
	var v struct {
		Replies struct {
			History  []string
			Standing []struct {
				Seq        *uint64
				From, Text string
			}
		}
	}
	must(t, json.Unmarshal(data, &v))
	_, alice, _, ka, _ := pair(t)
	cs := alice.st.Chats[ka]
	cs.Records = nil
	for i, text := range v.Replies.History {
		cs.Records = append(cs.Records, StoredRecord{Seq: uint64(i + 1), Text: text})
	}
	msgs, _ := alice.Messages(ka)
	if len(msgs) != len(v.Replies.History) || len(msgs) < 9 {
		t.Fatalf("%d messages", len(msgs))
	}
	var got, want []string
	line := func(seq uint64, from, text string) string { return fmt.Sprint(seq, " ", from, " ", text) }
	last := map[string]*ViewMsg{}
	for _, m := range msgs {
		for _, r := range m.Reactions {
			// the vectors name the sender, a Reaction its author as shown
			got = append(got, line(m.Seq, r.Author, r.Emoji))
		}
		if m.Msg.Type == proto.TypeReaction && m.Original.Seq == 0 {
			last[line(0, m.Author, m.Msg.Body)] = m
		}
	}
	for k, m := range last {
		if m.Msg.On {
			got = append(got, k)
		}
	}
	authors := map[string]string{}
	for _, m := range msgs {
		authors[ijson.B64(m.Msg.From)] = m.Author
	}
	// neither sender is the user's: two others wrote, and are told apart
	// only by who is the third participant
	for _, s := range v.Replies.Standing {
		seq := uint64(0)
		if s.Seq != nil {
			seq = *s.Seq
		}
		a := authors[s.From]
		if s.Seq != nil && s.From != ijson.B64(msgs[0].Msg.From) {
			a += " (a third participant)"
		}
		want = append(want, line(seq, a, s.Text))
	}
	slices.Sort(got)
	slices.Sort(want)
	if len(want) < 4 || !slices.Equal(got, want) {
		t.Errorf("standing:\n got %q\nwant %q", got, want)
	}
}

func TestRepliesInDirectChat(t *testing.T) {
	_, alice, bob, ka, kb := pair(t)
	must(t, alice.SendText(ka, "Hi! Dinner at 7. Shall I buy bread?"))
	must(t, bob.Sync())
	n := numberOf(t, bob, kb, "Hi! Dinner at 7. Shall I buy bread?")
	_, err := bob.SendReply(kb, "#"+n, "See you at 7")
	must(t, err)
	_, err = bob.SendQuote(kb, n, "Shall I buy bread?", "Yes, please")
	must(t, err)
	bob.MarkRead(kb)
	must(t, alice.Sync())
	if got := alice.unread(ka); got != 2 {
		t.Errorf("%d unread", got)
	}
	msgs, _ := alice.Messages(ka)
	r, q := msgs[len(msgs)-2], msgs[len(msgs)-1]
	for _, m := range []*ViewMsg{r, q} {
		if o := m.Original; o == nil || fmt.Sprint(o.Seq) != n || o.Author != "Alice (you)" || !o.Own || o.Text != "Hi! Dinner at 7. Shall I buy bread?" {
			t.Errorf("the original of %q: %+v", m.Msg.Body, o)
		}
	}
	if r.Msg.Type != proto.TypeReply || r.Msg.Body != "See you at 7" || q.Msg.Fragment != "Shall I buy bread?" {
		t.Errorf("%s %q, %q", r.Msg.Type, r.Msg.Body, q.Msg.Fragment)
	}
	// an answer to an answer copies its text only, and a reaction to it
	// stands until it is taken back
	quoted := fmt.Sprint(q.Seq)
	_, err = alice.SendReply(ka, quoted, "Done")
	must(t, err)
	if o := lastMsg(alice, ka).Original; o.Text != "Yes, please" || o.Seq != q.Seq || o.Author != "Bob" {
		t.Errorf("the original of an answer to an answer: %+v", o)
	}
	put := func(emoji string, on, want bool) {
		t.Helper()
		_, _, sent, err := alice.SendReaction(ka, quoted, emoji, on)
		must(t, err)
		if sent != want {
			t.Errorf("%s %v: sent %v", emoji, on, sent)
		}
	}
	put("👍", true, true)
	put("\u2764", true, true) // sent in its full form
	put("👍", true, false)     // there already
	must(t, bob.Sync())
	if got := standing(t, bob, kb, quoted); !slices.Equal(got, []string{"👍 Alice", "\u2764\uFE0F Alice"}) {
		t.Errorf("Bob sees %q", got)
	}
	if m := lastMsg(bob, kb); !m.Msg.Quiet || m.Original.Author != "Bob (you)" {
		t.Errorf("the reaction: quiet %v, on a message of %q", m.Msg.Quiet, m.Original.Author)
	}
	put("👍", false, true)
	if _, _, _, err := alice.SendReaction(ka, quoted, "👍", false); err == nil || Advice(err) != "Your reactions on it: \u2764\uFE0F" {
		t.Errorf("taken back twice: %v, %q", err, Advice(err))
	}
	must(t, bob.Sync())
	if got := standing(t, bob, kb, quoted); !slices.Equal(got, []string{"\u2764\uFE0F Alice"}) {
		t.Errorf("Bob sees %q", got)
	}
	if got := bob.unread(kb); got != 4 { // the answer and three reactions
		t.Errorf("%d unread at Bob", got)
	}
}

func TestReplyRefusals(t *testing.T) {
	srv, alice, _, ka, _ := pair(t)
	must(t, alice.SendText(ka, "Hello, world"))
	n := numberOf(t, alice, ka, "Hello, world")
	path, _ := patternFile(t, "a.bin", 10, 1)
	must(t, alice.SendFile(ka, path))
	f := numberOf(t, alice, ka, "a.bin")
	_, _, _, err := alice.SendReaction(ka, n, "👍", true)
	must(t, err)
	reaction := fmt.Sprint(lastMsg(alice, ka).Seq)
	// JSON writes each of these characters with six bytes
	huge := strings.Repeat("\u0001", 174_700)
	inject(srv, alice.st.Chats[ka].Secret, proto.TextJSON(randomID(), 1, randomID(), huge), false)
	must(t, alice.Sync())
	long := fmt.Sprint(lastMsg(alice, ka).Seq)
	puts := srv.Puts
	reply := func(ref, text string) error { _, err := alice.SendReply(ka, ref, text); return err }
	quoted := func(ref, fragment string) error { _, err := alice.SendQuote(ka, ref, fragment, "x"); return err }
	react := func(ref, emoji string) error { _, _, _, err := alice.SendReaction(ka, ref, emoji, true); return err }
	for _, c := range []struct {
		err  error
		want string
	}{
		{reply("1", "x"), "#1 takes no answer"}, // a hello
		{reply(reaction, "x"), "takes no answer"},
		{reply("999", "x"), "no message #999"},
		{reply("abc", "x"), "not the number of a message"},
		{reply("-1", "x"), "not the number of a message"},
		{reply("", "x"), "not the number of a message"},
		{reply(n, strings.Repeat("x", proto.MaxText+1)), "too long"},
		{reply(n, "\xff"), "not valid UTF-8"},
		{reply(long, "x"), "#" + long + " is too long to be answered"},
		{react(long, "👍"), "#" + long + " is too long to be answered"},
		{quoted(n, ""), "the fragment is empty"},
		{quoted(n, "hello"), "does not hold the fragment"},
		{quoted(f, "a.bin"), "is a file"},
		{react(n, "ok"), "not one emoji"},
		{react(n, "👍👍"), "not one emoji"},
		{react(n, ""), "the emoji is empty"},
	} {
		if c.err == nil || !strings.Contains(c.err.Error(), c.want) {
			t.Errorf("got %v, want %q", c.err, c.want)
		}
	}
	if srv.Puts != puts || len(alice.acct().Outbox) != 0 {
		t.Errorf("%d records sent, %d wait", srv.Puts-puts, len(alice.acct().Outbox))
	}
	must(t, reply(f, "thanks"))
	if o := lastMsg(alice, ka).Original; !o.File || o.Original.Name != "a.bin" || o.Size != 10 || fmt.Sprint(o.Seq) != f {
		t.Errorf("the original of an answer to a file: %+v", o)
	}
	must(t, alice.Hide(ka))
	if err := reply(n, "x"); err == nil || !strings.Contains(err.Error(), "hid") {
		t.Errorf("an answer in a hidden chat: %v", err)
	}
}

// An original sent twice with the same text at the same time is the
// first one, and only an earlier message is one.
func TestOriginalIsTheEarliest(t *testing.T) {
	srv, alice, bob, ka, kb := pair(t)
	secret, me := alice.st.Chats[ka].Secret, bob.entry(kb).Me
	first := proto.TextJSON(randomID(), 7, me, "same")
	m, err := proto.ParseMessage(first)
	must(t, err)
	inject(srv, secret, proto.ReplyJSON(randomID(), 8, me, "too early", m.Copy()), false)
	inject(srv, secret, proto.ReactionJSON(randomID(), 8, me, "👎", true, m.Copy()), false)
	inject(srv, secret, first, false)
	inject(srv, secret, proto.TextJSON(randomID(), 7, me, "same"), false)
	inject(srv, secret, proto.ReplyJSON(randomID(), 8, me, "in time", m.Copy()), false)
	inject(srv, secret, proto.ReactionJSON(randomID(), 8, me, "👍", true, m.Copy()), false)
	must(t, alice.Sync())
	msgs, _ := alice.Messages(ka)
	msgs = slices.Delete(msgs[len(msgs)-6:], 1, 2)
	if msgs[0].Original.Seq != 0 || msgs[3].Original.Seq != msgs[1].Seq || len(msgs[1].Reactions) != 1 || len(msgs[2].Reactions) != 0 {
		t.Errorf("originals %d and %d of %d, reactions %v and %v", msgs[0].Original.Seq, msgs[3].Original.Seq, msgs[1].Seq, msgs[1].Reactions, msgs[2].Reactions)
	}
	// the user's reaction counts for both: they have one copy
	for i, want := range []bool{true, false} {
		if _, _, sent, err := alice.SendReaction(ka, fmt.Sprint(msgs[1+i].Seq), "🎉", true); err != nil || sent != want {
			t.Errorf("reaction %d: sent %v, %v", i, sent, err)
		}
	}
}

// Reactions that wait in the queue count: one already waiting is not sent
// again, and one can be taken back before it is stored. They are stored in
// order.
func TestQueuedReactions(t *testing.T) {
	srv, alice, bob, ka, kb := pair(t)
	must(t, alice.SendText(ka, "Hello"))
	n := numberOf(t, alice, ka, "Hello")
	box := fcrypto.BoxKeys(alice.st.Chats[ka].Secret).ID
	refuse := true
	srv.RefusePut = func(b [32]byte) string {
		if refuse && b == box {
			return "limit"
		}
		return ""
	}
	react := func(emoji string, on bool) bool {
		t.Helper()
		_, _, sent, err := alice.SendReaction(ka, n, emoji, on)
		must(t, err)
		return sent
	}
	if !react("👍", true) || react("👍", true) || !react("👍", false) || !react("🎉", true) || !react("❤️", true) || react("🎉", true) {
		t.Error("what waits in the queue does not count")
	}
	if got := len(alice.acct().Outbox); got != 4 {
		t.Fatalf("%d records wait", got)
	}
	// also once the program starts again
	home := alice.st.Home
	must(t, alice.Close())
	alice = open(t, srv, home)
	if react("🎉", true) {
		t.Error("a waiting reaction was sent again")
	}
	if _, _, _, err := alice.SendReaction(ka, n, "👍", false); err == nil {
		t.Error("a reaction was taken back twice")
	}
	refuse = false
	alice.retryHeld(func(*OutItem) bool { return true })
	must(t, alice.Sync())
	must(t, bob.Sync())
	if got := standing(t, bob, kb, n); !slices.Equal(got, []string{"🎉 Alice", "❤️ Alice"}) {
		t.Errorf("Bob sees %q", got)
	}
}

// In a group, a forged reaction, or one of a contested sender, changes
// nothing, and only its warning is shown; one that is not confirmed
// stands and is marked.
func TestReactionsInGroup(t *testing.T) {
	tr := makeTrio(t)
	g, secret := tr.group, tr.alice.st.Chats[tr.group].Secret
	must(t, tr.alice.SendText(g, "Hello"))
	must(t, tr.bob.Sync())
	n := numberOf(t, tr.bob, g, "Hello")
	_, _, _, err := tr.bob.SendReaction(g, n, "👍", true)
	must(t, err)
	m, err := tr.bob.FindMessage(g, n)
	must(t, err)
	copied := m.Msg.Copy()
	bobMe := tr.bob.entry(g).Me
	must(t, tr.carol.Sync())
	if got := standing(t, tr.carol, g, n); !slices.Equal(got, []string{"👍 Bob"}) {
		t.Fatalf("Carol sees %q", got)
	}
	// Alice, a contact of Carol's, takes it back in Bob's name: a forgery
	before := tr.carol.unread(g)
	inject(tr.srv, secret, proto.ReactionJSON(randomID(), 2, bobMe, "👍", false, copied), true, tr.alice.st.Chats[tr.ac].Secret)
	must(t, tr.carol.Sync())
	if got := standing(t, tr.carol, g, n); !slices.Equal(got, []string{"👍 Bob"}) {
		t.Errorf("after a forgery Carol sees %q", got)
	}
	f := lastMsg(tr.carol, g)
	if f.Shown || !strings.Contains(f.Warning, "FORGERY: Alice") {
		t.Errorf("the forgery: shown %v, warning %q", f.Shown, f.Warning)
	}
	if _, err := tr.carol.SendReply(g, fmt.Sprint(f.Seq), "x"); err == nil || !strings.Contains(err.Error(), "no message #") {
		t.Errorf("an answer to what is not shown: %v", err)
	}
	if got := tr.carol.unread(g) - before; got != 1 {
		t.Errorf("the warning adds %d to the unread count", got)
	}
	// in Bob's own name at Bob
	must(t, tr.bob.Sync())
	if f := lastMsg(tr.bob, g); f.Shown || f.WarnCode != WarnForgeryOwnName {
		t.Errorf("at Bob: shown %v, %q", f.Shown, f.Warning)
	}
	if got := standing(t, tr.bob, g, n); !slices.Equal(got, []string{"👍 Bob (you)"}) {
		t.Errorf("Bob sees %q", got)
	}
	// without a tag nobody is confirmed: it counts, marked
	inject(tr.srv, secret, proto.ReactionJSON(randomID(), 2, bobMe, "🎉", true, copied), true)
	must(t, tr.carol.Sync())
	if got := standing(t, tr.carol, g, n); !slices.Equal(got, []string{"👍 Bob", "🎉 Bob (not confirmed)"}) {
		t.Errorf("Carol sees %q", got)
	}
	inject(tr.srv, secret, proto.ReactionJSON(randomID(), 2, bobMe, "👍", false, copied), true)
	must(t, tr.carol.Sync())
	if got := standing(t, tr.carol, g, n); !slices.Equal(got, []string{"🎉 Bob (not confirmed)"}) {
		t.Errorf("Carol sees %q", got)
	}
	// the original's author goes by the contact's title, or the name in the
	// group, without a mark
	mallory := randomID()
	inject(tr.srv, secret, proto.HelloJSON(randomID(), 1, mallory, "Mallory"), true)
	for _, from := range [][]byte{bobMe, mallory, tr.carol.entry(g).Me, make([]byte, 16)} {
		inject(tr.srv, secret, proto.ReplyJSON(randomID(), 1, mallory, "so", &proto.Original{From: from, TS: 1, Text: "never written"}), true)
	}
	must(t, tr.carol.RenameContact(tr.cb, "Robert"))
	msgs, _ := tr.carol.Messages(g)
	var authors []string
	for _, m := range msgs[len(msgs)-4:] {
		authors = append(authors, m.Original.Author)
	}
	if want := []string{"Robert", "Mallory", "Carol (you)", "unknown member AAAAAA"}; !slices.Equal(authors, want) {
		t.Errorf("authors %q, want %q", authors, want)
	}
}

// A reply that cannot be sent any more is named with its text, a reaction
// with its emoji.
func TestUnsentAnswersAreNamed(t *testing.T) {
	srv, alice, bob, ka, kb := pair(t)
	must(t, alice.SendText(ka, "Hello"))
	n := numberOf(t, alice, ka, "Hello")
	box := fcrypto.BoxKeys(alice.st.Chats[ka].Secret).ID
	srv.RefusePut = func(b [32]byte) string {
		if b == box {
			return "limit"
		}
		return ""
	}
	_, err := alice.SendReply(ka, n, "a reply")
	must(t, err)
	_, err = alice.SendQuote(ka, n, "ell", "a quote")
	must(t, err)
	_, _, _, err = alice.SendReaction(ka, n, "👍", true)
	must(t, err)
	must(t, bob.Delete(kb))
	alice.Sync()
	for _, want := range []string{`"a reply"`, `"a quote"`, "the reaction 👍"} {
		if !alice.warned(want) {
			t.Errorf("no warning names %s", want)
		}
	}
}

// Search finds replies and quotes by their own text; the copies they
// carry and reactions are left out.
func TestSearchAnswers(t *testing.T) {
	_, alice, _, ka, _ := pair(t)
	must(t, alice.SendText(ka, "needle one"))
	n := numberOf(t, alice, ka, "needle one")
	_, err := alice.SendReply(ka, n, "a reply")
	must(t, err)
	_, err = alice.SendQuote(ka, n, "one", "needle two")
	must(t, err)
	_, _, _, err = alice.SendReaction(ka, n, "👍", true)
	must(t, err)
	for query, want := range map[string]int{"needle": 2, "REPLY": 1, "👍": 0} {
		if hits, err := alice.Search(query, ""); err != nil || len(hits) != want {
			t.Errorf("%q: %d hits, %v", query, len(hits), err)
		}
	}
}

func TestAnswersInHistoryFile(t *testing.T) {
	srv, alice, bob, ka, kb := pair(t)
	must(t, alice.SendText(ka, "Hello"))
	path, _ := patternFile(t, "a.bin", 10, 1)
	must(t, alice.SendFile(ka, path))
	must(t, bob.Sync())
	n, f := numberOf(t, bob, kb, "Hello"), numberOf(t, bob, kb, "a.bin")
	_, err := bob.SendReply(kb, f, "thanks")
	must(t, err)
	_, err = bob.SendQuote(kb, n, "ell", "what?")
	must(t, err)
	for _, on := range []bool{true, false} {
		_, _, _, err = bob.SendReaction(kb, n, "👍", on)
		must(t, err)
	}
	// an own original, with a time that JavaScript cannot hold
	bobMe := bob.entry(kb).Me
	late, err := proto.ParseMessage(proto.TextJSON(randomID(), maxHistoryTime+1, bobMe, "late"))
	must(t, err)
	inject(srv, bob.st.Chats[kb].Secret, proto.ReplyJSON(randomID(), 1, alice.entry(ka).Me, "so", late.Copy()), false)
	must(t, bob.Sync())
	data, err := bob.ExportChat(kb)
	must(t, err)
	h, err := ParseHistory(data)
	must(t, err)
	// two hellos, the six above and this one
	if len(h.Messages) != 9 || h.Messages[8].Original == nil || !h.Messages[8].Original.Own || h.Messages[8].Original.TS != maxHistoryTime {
		t.Fatalf("the last message: %s", data)
	}
	text, name, size := "Hello", "a.bin", uint64(10)
	want := []HistoryItem{
		{Type: "reply", Text: "thanks", Original: &HistoryOriginal{Author: "Alice", Name: &name, Size: &size}},
		{Type: "quote", Text: "what?", Fragment: "ell", Original: &HistoryOriginal{Author: "Alice", Text: &text}},
		{Type: "reaction", Text: "👍", On: true, Original: &HistoryOriginal{Author: "Alice", Text: &text}},
		{Type: "reaction", Text: "👍", Original: &HistoryOriginal{Author: "Alice", Text: &text}},
	}
	for i, w := range want {
		got := h.Messages[4+i]
		w.Seq, w.TS, w.ServerTS, w.Author, w.Own = got.Seq, got.TS, got.ServerTS, "Bob", true
		w.Original.TS = got.Original.TS
		if ref := fmt.Sprint(got.Original.Seq); i == 0 && ref != f || i > 0 && ref != n {
			t.Errorf("message %d: its original is #%s", i, ref)
		}
		w.Original.Seq = got.Original.Seq
		a, _ := json.Marshal(got)
		b, _ := json.Marshal(w)
		if string(a) != string(b) || got.Original.TS == 0 {
			t.Errorf("message %d:\n got %s\nwant %s", i, a, b)
		}
	}
	// what a reader skips
	item := func(rest string) string { return `{"seq":1,"ts":1,"server_ts":1,` + rest + `}` }
	for text, want := range map[string]int{
		item(`"type":"reply","text":"a","original":{"ts":1,"text":"b"}`):                               1,
		item(`"type":"reply","text":"a","original":{"ts":1,"name":"b","size":2,"seq":"x"}`):            1,
		item(`"type":"reply","text":"a","original":{"ts":1,"name":"b"}`):                               0,
		item(`"type":"reply","text":"a","original":{"text":"b"}`):                                      0,
		item(`"type":"reply","text":"a","original":null`):                                              0,
		item(`"type":"reply","text":"a"`):                                                              0,
		item(`"type":"reply","original":{"ts":1,"text":"b"}`):                                          0,
		item(`"type":"reaction","text":"👍","original":{"ts":1,"text":"b"},"on":"yes"`):                 1,
		item(`"type":"quote","text":"a","fragment":"b","original":{"ts":9000000000000000,"text":"b"}`): 0,
		item(`"type":"quote","text":"a","fragment":"b","original":{"ts":1,"text":"b"}`):                1,
		item(`"type":"quote","text":"a","original":{"ts":1,"text":"b"}`):                               0,
		item(`"type":"later","text":"a","original":7`):                                                 1,
	} {
		h, err := ParseHistory([]byte(`{"format":"freesia-history","version":1,"messages":[` + text + `]}`))
		if err != nil || len(h.Messages) != want {
			t.Errorf("%s: %v, %v", text, h, err)
		}
	}
}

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

// A kept history that was removed by hand is not looked for again: its
// number may be given to another one.
func TestOldArchiveGone(t *testing.T) {
	srv, home, ka, _, old, _ := oldArchive(t)
	must(t, os.Remove(filepath.Join(home, "imports", fmt.Sprint(old)+".json")))
	must(t, os.RemoveAll(filepath.Join(home, "imports", fmt.Sprint(old)+".files")))
	alice := open(t, srv, home)
	alice.keepAllDeleted()
	n, _, err := alice.ImportHistory([]byte(`{"format":"freesia-history","version":1,"title":"Work","messages":[]}`))
	must(t, err)
	alice.keepAllDeleted()
	if list := alice.Imported(); n != old || len(list) != 1 || list[0].N != n || list[0].Messages != 0 || alice.st.Chats[ka].Renewed != 0 {
		t.Errorf("imported histories: %+v", list)
	}
}

// Joining a group again while the leave still waits writes a hello after
// it: without one the user would be no member, and a new name of the group
// would change nothing.
func TestJoinWhileLeaveWaits(t *testing.T) {
	for name, before := range map[string]func(e *client, g string, key []byte){
		"leave": func(e *client, g string, key []byte) { must(t, e.LeaveGroup(g)) },
		"hello, leave": func(e *client, g string, key []byte) {
			must(t, e.SetName("Caroline"))
			must(t, e.LeaveGroup(g))
		},
		"leave, hello, leave": func(e *client, g string, key []byte) {
			must(t, e.LeaveGroup(g))
			_, err := e.JoinGroupKey(key)
			must(t, err)
			must(t, e.LeaveGroup(g))
		},
	} {
		t.Run(name, func(t *testing.T) { joinWhileLeaveWaits(t, before) })
	}
}

func joinWhileLeaveWaits(t *testing.T, before func(e *client, g string, key []byte)) {
	tr := makeTrio(t)
	g := tr.group
	box := fcrypto.BoxKeys(tr.alice.st.Chats[g].Secret).ID
	refuse := true
	tr.srv.RefusePut = func(b [32]byte) string {
		if refuse && b == box {
			return "limit"
		}
		return ""
	}
	en := tr.carol.entry(g)
	key := (&proto.Key{Kind: proto.KindGroup, Server: en.Server, Secret: en.Secret}).Encode()
	before(tr.carol, g, key)
	_, err := tr.carol.JoinGroupKey(key)
	must(t, err)
	waiting := len(tr.carol.acct().Outbox)
	_, err = tr.carol.JoinGroupKey(key)
	must(t, err)
	if n := len(tr.carol.acct().Outbox); n != waiting {
		t.Errorf("joining twice queues %d records more", n-waiting)
	}
	must(t, tr.carol.RenameGroup(g, "Renamed"))
	refuse = false
	tr.carol.retryHeld(func(*OutItem) bool { return true })
	must(t, tr.carol.Sync())
	must(t, tr.bob.Sync())
	if title := tr.bob.Title(g); title != "Renamed" || !tr.bob.GroupView(g).IsMember(en.Me) {
		t.Errorf("Bob sees the title %q; Carol is a member: %v", title, tr.bob.GroupView(g).IsMember(en.Me))
	}
	// and leaving again after that is final
	refuse = true
	must(t, tr.carol.LeaveGroup(g))
	_, err = tr.carol.JoinGroupKey(key)
	must(t, err)
	must(t, tr.carol.LeaveGroup(g))
	refuse = false
	tr.carol.retryHeld(func(*OutItem) bool { return true })
	must(t, tr.carol.Sync())
	must(t, tr.bob.Sync())
	if tr.bob.GroupView(g).IsMember(en.Me) {
		t.Error("Carol left and is still a member")
	}
}

// A join cut off while the history was read leaves a chat without an
// entry: listen must not take its messages for read.
func TestListenAfterCutJoin(t *testing.T) {
	srv, alice, bob, ka, _ := pair(t)
	g, err := alice.CreateGroup("G")
	must(t, err)
	for i := range 150 {
		inject(srv, alice.st.Chats[g].Secret, proto.TextJSON(randomID(), uint64(i), alice.entry(g).Me, "m"), true)
	}
	must(t, alice.InviteToGroup(g, ka))
	must(t, bob.Sync())
	srv.GetsBeforeDrop = 2 // the second part of the history is cut off
	bob.AcceptInvitation(bob.Invitations()[0].ID, "")
	if cs := bob.st.Chats[g]; cs == nil || cs.Cursor == 0 || bob.entry(g) != nil {
		t.Fatal("the join was not cut off")
	}
	must(t, bob.Close())
	bob = open(t, srv, bob.st.Home)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	must(t, bob.Listen(ctx, func(key string, m *ViewMsg) error {
		if key == g {
			t.Errorf("printed #%d of a chat that is not joined", m.Seq)
		}
		return nil
	}, func(string, string) {}))
	// a deletion found now does not end in "no messages"
	bob.warnings = nil
	bob.chatGone(g, "the chat was deleted on the server")
	if cs := bob.st.Chats[g]; cs.Archived != 0 || bob.warned("no messages to keep") || !bob.warned("cannot be shown") {
		t.Errorf("a deleted chat without an entry: %d, %q", cs.Archived, bob.warnings)
	}
	bob.st.Chats[g].Deleted = ""
	_, err = bob.AcceptInvitation(bob.Invitations()[0].ID, "")
	must(t, err)
	if n := bob.unread(g); n != 150 {
		t.Errorf("%d of 150 messages are unread", n)
	}
}

// A name cannot pass for a mark or for several names.
func TestNamesThatImitate(t *testing.T) {
	tr := makeTrio(t)
	g, secret := tr.group, tr.alice.st.Chats[tr.group].Secret
	var refs []string
	for _, name := range []string{"Alice (you)", "Bob, Carol", "Mallory"} {
		from := randomID()
		inject(tr.srv, secret, proto.HelloJSON(randomID(), 1, from, name), true)
		text := proto.TextJSON(randomID(), 1, from, "from "+name)
		inject(tr.srv, secret, text, true)
		must(t, tr.alice.Sync())
		refs = append(refs, fmt.Sprint(lastMsg(tr.alice, g).Seq))
		m, err := proto.ParseMessage(text)
		must(t, err)
		inject(tr.srv, secret, proto.ReactionJSON(randomID(), 2, from, "👍", true, m.Copy()), true)
	}
	must(t, tr.alice.Sync())
	// a warning names one contact, whatever they call themselves
	must(t, tr.alice.RenameContact(tr.ab, "Bob, Carol"))
	inject(tr.srv, secret, proto.TextJSON(randomID(), 3, tr.carol.entry(g).Me, "x"), true, tr.alice.st.Chats[tr.ab].Secret)
	must(t, tr.alice.Sync())
	if m := lastMsg(tr.alice, g); m.Warning != `FORGERY: "Bob, Carol" wrote this in the name of another member` {
		t.Errorf("the warning: %s", m.Warning)
	}
	lines, err := tr.alice.MemberLines(g)
	must(t, err)
	if !strings.Contains(strings.Join(lines, "\n"), `"Bob": member, your contact "Bob, Carol" (`) {
		t.Errorf("the members: %q", lines)
	}
	for name, want := range map[string]string{"Dr. O'Neil": "Dr. O'Neil", "": `""`, "Al （you）": `"Al （you）"`, "a\"b\\": `"a\"b\\"`} {
		if got := ShowName(name); got != want {
			t.Errorf("ShowName(%q) = %s", name, got)
		}
	}
	for text, want := range map[string]string{"\u2764": "\u2764", "\u2764\uFE0F": "\u2764\uFE0F", "👍\uFE0F": "\"👍\uFE0F\"", "ok": `"ok"`} {
		if got := ShowEmoji(text); got != want {
			t.Errorf("ShowEmoji(%q) = %s", text, got)
		}
	}
	for i, want := range []string{`"Alice (you)"`, `"Bob, Carol"`, "Mallory"} {
		_, err := tr.alice.SendReply(g, refs[i], "x")
		must(t, err)
		if got := lastMsg(tr.alice, g).Original.Author; got != want {
			t.Errorf("the original's author: %s, want %s", got, want)
		}
		if got := standing(t, tr.alice, g, refs[i]); !slices.Equal(got, []string{"👍 " + want + " (not confirmed)"}) {
			t.Errorf("the reaction: %q", got)
		}
	}
}

// A reaction in a form this client would not send can still be taken back.
func TestTakeBackUnqualified(t *testing.T) {
	srv, alice, _, ka, _ := pair(t)
	must(t, alice.SendText(ka, "Hello"))
	m := lastMsg(alice, ka)
	for _, c := range []struct{ text, typed string }{{"\u2764", "\u2764"}, {"\u2764", "\u2764\uFE0F"}, {"👍\uFE0F\uFE0F", "👍"}, {"🎉 x", "🎉 x"}} {
		text := c.text
		inject(srv, alice.st.Chats[ka].Secret, proto.ReactionJSON(randomID(), 1, m.Msg.From, text, true, m.Msg.Copy()), false)
		must(t, alice.Sync())
		_, _, _, err := alice.SendReaction(ka, fmt.Sprint(m.Seq), "🎉", false)
		if want := "Your reactions on it: " + ShowEmoji(text); Advice(err) != want {
			t.Errorf("%q, want %q", Advice(err), want)
		}
		_, _, sent, err := alice.SendReaction(ka, fmt.Sprint(m.Seq), c.typed, false)
		must(t, err)
		if got := standing(t, alice, ka, fmt.Sprint(m.Seq)); !sent || len(got) != 0 {
			t.Errorf("left: %q", got)
		}
	}
	// of two forms, the one typed
	for _, text := range []string{"\u2764", "\u2764\uFE0F"} {
		inject(srv, alice.st.Chats[ka].Secret, proto.ReactionJSON(randomID(), 1, m.Msg.From, text, true, m.Msg.Copy()), false)
	}
	must(t, alice.Sync())
	_, _, _, err := alice.SendReaction(ka, fmt.Sprint(m.Seq), "\u2764\uFE0F", false)
	must(t, err)
	if got := standing(t, alice, ka, fmt.Sprint(m.Seq)); !slices.Equal(got, []string{"\u2764 Alice (you)"}) {
		t.Errorf("left: %q", got)
	}
}
