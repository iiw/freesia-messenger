// Package integration runs the client against a real Freesia server.
// The tests are skipped unless FREESIA_SERVER and FREESIA_INVITE are
// set, for example by server/scripts/dev.sh.
package integration

import (
	"bytes"
	"crypto/rand"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/engine"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

func env(t *testing.T) (string, string) {
	server, invite := os.Getenv("FREESIA_SERVER"), os.Getenv("FREESIA_INVITE")
	if server == "" || invite == "" {
		t.Skip("FREESIA_SERVER and FREESIA_INVITE are not set")
	}
	return server, invite
}

func open(t *testing.T, home string) *engine.Engine {
	t.Helper()
	st, err := engine.LoadState(home)
	if err != nil {
		t.Fatal(err)
	}
	e := engine.New(st, logDialer{t})
	e.Timeout = 60 * time.Second
	e.Warn = func(m string) { t.Logf("warn: %s", m) }
	t.Cleanup(func() { e.Close() })
	return e
}

func newAccount(t *testing.T, name string) *engine.Engine {
	t.Helper()
	server, invite := env(t)
	e := open(t, t.TempDir())
	if err := e.CreateAccount(server, invite, name); err != nil {
		t.Fatalf("create %s: %v", name, err)
	}
	return e
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func connect(t *testing.T, a, b *engine.Engine, titleAtA string) (string, string) {
	t.Helper()
	key, err := a.NewContact(titleAtA, proto.ViaText, "")
	must(t, err)
	kb, err := b.AddContact(key, "", proto.ViaText, engine.ReplaceAsk)
	must(t, err)
	must(t, a.Sync())
	k, err := proto.ParseKey(key)
	must(t, err)
	return engine.ChatKey(k.Secret), kb
}

func texts(e *engine.Engine, key string) []string {
	msgs, _ := e.Messages(key)
	var out []string
	for _, m := range msgs {
		if m.Msg.Type == proto.TypeText {
			s := m.Author + ": " + m.Msg.Body
			if m.Warning != "" {
				s += " !" + m.Warning
			}
			out = append(out, s)
		}
	}
	return out
}

func TestTwoAccounts(t *testing.T) {
	alice := newAccount(t, "Alice")
	bob := newAccount(t, "Bob")
	ka, kb := connect(t, alice, bob, "Bob")
	if bob.Title(kb) != "Alice" {
		t.Errorf("Bob's title: %q", bob.Title(kb))
	}
	must(t, alice.SendText(ka, "hello Bob"))
	must(t, bob.Sync())
	must(t, bob.SendText(kb, "hi Alice"))
	must(t, alice.Sync())
	if got := strings.Join(texts(alice, ka), "|"); got != "Alice (you): hello Bob|Bob: hi Alice" {
		t.Errorf("Alice sees %q", got)
	}
	if got := strings.Join(texts(bob, kb), "|"); got != "Alice: hello Bob|Bob (you): hi Alice" {
		t.Errorf("Bob sees %q", got)
	}

	// A file of several parts.
	data := make([]byte, 3_200_000)
	rand.Read(data)
	path := filepath.Join(t.TempDir(), "big.bin")
	must(t, os.WriteFile(path, data, 0o600))
	must(t, alice.SendFile(ka, path))
	must(t, bob.Sync())
	msgs, _ := bob.Messages(kb)
	vm, err := bob.FindFile(kb, fmt.Sprint(msgs[len(msgs)-1].Seq))
	must(t, err)
	if proto.Parts(vm.Msg.File.Size) != 4 {
		t.Errorf("parts: %d", proto.Parts(vm.Msg.File.Size))
	}
	local, err := bob.GetFile(kb, vm)
	must(t, err)
	got, err := os.ReadFile(local)
	must(t, err)
	if !bytes.Equal(got, data) {
		t.Fatal("the downloaded file differs")
	}

	// Reconnect: Bob drops his connections, Alice writes meanwhile.
	bob.Close()
	must(t, alice.SendText(ka, "while you were away"))
	must(t, bob.Sync())
	if got := texts(bob, kb); len(got) != 3 || !strings.HasSuffix(got[2], "while you were away") {
		t.Errorf("after reconnect Bob sees %q", got)
	}

	// Live delivery through the subscription.
	must(t, alice.SendText(ka, "live"))
	deadline := time.Now().Add(10 * time.Second)
	for len(texts(bob, kb)) < 4 && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
		bob.HandleEvents()
	}
	if got := texts(bob, kb); len(got) != 4 {
		t.Errorf("live record not delivered: %q", got)
	}

	// A second device of Alice gets everything from the account key.
	alice2 := open(t, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	if got := texts(alice2, ka); len(got) != 4 {
		t.Errorf("second device sees %q", got)
	}
}

func TestGroupOfThree(t *testing.T) {
	alice := newAccount(t, "Alice")
	bob := newAccount(t, "Bob")
	carol := newAccount(t, "Carol")
	ab, _ := connect(t, alice, bob, "Bob")
	ac, _ := connect(t, alice, carol, "Carol")
	connect(t, bob, carol, "Carol")
	g, err := alice.CreateGroup("Friends")
	must(t, err)
	must(t, alice.InviteToGroup(g, ab))
	must(t, alice.InviteToGroup(g, ac))
	for _, e := range []*engine.Engine{bob, carol} {
		must(t, e.Sync())
		invs := e.Invitations()
		if len(invs) != 1 {
			t.Fatalf("invitations: %+v", invs)
		}
		_, err := e.AcceptInvitation(invs[0].ID, "")
		must(t, err)
	}
	must(t, alice.Sync())
	must(t, alice.SendText(g, "welcome"))
	must(t, carol.SendText(g, "thanks"))
	must(t, bob.Sync())
	got := texts(bob, g)
	want := "Alice: welcome|Carol: thanks"
	if strings.Join(got, "|") != want {
		t.Errorf("Bob sees %q, want %q", got, want)
	}
	members := 0
	bobLines, err := bob.MemberLines(g)
	must(t, err)
	for _, line := range bobLines {
		if strings.Contains(line, ": member") {
			members++
		}
	}
	if members != 3 {
		t.Errorf("members at Bob: %v", bobLines)
	}
	must(t, bob.LeaveGroup(g))
	must(t, alice.Sync())
	aliceLines, err := alice.MemberLines(g)
	must(t, err)
	lines := strings.Join(aliceLines, "\n")
	if !strings.Contains(lines, "\"Bob\": left") {
		t.Errorf("Bob's leave not seen:\n%s", lines)
	}
	must(t, alice.Delete(g))
	must(t, carol.Sync())
	if carol.Chat(g).Deleted == "" {
		t.Error("Carol did not see the group deleted")
	}
}

// Answers through a real server: a reply, a quote and reactions, taken
// back too, in a direct chat and a group, live and on a second device.
func TestAnswers(t *testing.T) {
	alice := newAccount(t, "Alice")
	bob := newAccount(t, "Bob")
	ka, kb := connect(t, alice, bob, "Bob")
	g, err := alice.CreateGroup("Friends")
	must(t, err)
	must(t, alice.InviteToGroup(g, ka))
	must(t, bob.Sync())
	_, err = bob.AcceptInvitation(bob.Invitations()[0].ID, "")
	must(t, err)
	last := func(e *engine.Engine, key string) *engine.ViewMsg {
		msgs, _ := e.Messages(key)
		return msgs[len(msgs)-1]
	}
	for _, chat := range [][2]string{{ka, kb}, {g, g}} {
		at, bt := chat[0], chat[1]
		must(t, alice.SendText(at, "Dinner at 7. Shall I buy bread?"))
		must(t, bob.Sync())
		seq := last(bob, bt).Seq
		ref := fmt.Sprint(seq)
		_, err := bob.SendReply(bt, ref, "see you")
		must(t, err)
		_, err = bob.SendQuote(bt, ref, "Shall I buy bread?", "yes")
		must(t, err)
		for _, r := range []struct {
			emoji string
			on    bool
		}{{"👍", true}, {"❤️", true}, {"👍", false}} {
			_, _, sent, err := bob.SendReaction(bt, ref, r.emoji, r.on)
			must(t, err)
			if !sent {
				t.Errorf("%v was not sent", r)
			}
		}
		must(t, alice.Sync())
		alice2 := open(t, t.TempDir())
		must(t, alice2.SignIn(alice.AccountKey()))
		for _, e := range []*engine.Engine{alice, alice2} {
			vm, err := e.FindMessage(at, ref)
			must(t, err)
			if len(vm.Reactions) != 1 || vm.Reactions[0].Emoji != "❤️" || vm.Reactions[0].Author != "Bob" {
				t.Errorf("reactions: %+v", vm.Reactions)
			}
			quote, err := e.FindMessage(at, fmt.Sprint(seq+2))
			must(t, err)
			if quote.Original.Seq != seq || quote.Msg.Fragment != "Shall I buy bread?" || quote.Original.Author != "Alice (you)" || quote.Warning != "" {
				t.Errorf("the quote: %+v", quote)
			}
		}
	}
}
