package engine

import (
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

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
	for name, want := range map[string]string{"Dr. O'Neil": "Dr. O'Neil", "": `""`, "\u3164\u200b ": "\"\u3164\u200b \"", "Al （you）": `"Al （you）"`, "a\"b\\": `"a\"b\\"`} {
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
