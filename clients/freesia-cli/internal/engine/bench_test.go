package engine

import (
	"fmt"
	"testing"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

// longGroup makes a trio whose group holds n text messages by Bob and
// Carol, each tagged as their clients tag it, read by Alice.
func longGroup(b *testing.B, n int) *trio {
	tr := makeTrio(b)
	g := tr.group
	gk := fcrypto.BoxKeys(tr.alice.st.Chats[g].Secret)
	type writer struct {
		me      []byte
		secrets [][]byte
	}
	var ws []writer
	for _, w := range []struct {
		c      *client
		chats  []string
		tagged []string
	}{{tr.bob, []string{tr.ba, tr.bc}, nil}, {tr.carol, []string{tr.ca, tr.cb}, nil}} {
		en := w.c.entry(g)
		secrets := [][]byte{en.Self}
		for _, k := range w.chats {
			secrets = append(secrets, w.c.st.Chats[k].Secret)
		}
		ws = append(ws, writer{en.Me, secrets})
	}
	for i := range n {
		w := ws[i%len(ws)]
		msg := proto.TextJSON(randomID(), 1, w.me, fmt.Sprintf("message %d", i))
		var tags []proto.TagEntry
		for _, s := range w.secrets {
			ak := fcrypto.AuthKey(s, gk.ID)
			id := fcrypto.TagID(ak, w.me)
			tg := fcrypto.Tag(ak, msg)
			tags = append(tags, proto.TagEntry{ID: id[:], Tag: tg[:]})
		}
		tr.srv.Inject(gk.ID, fcrypto.Seal(gk, fcrypto.Pad(proto.GroupRecordJSON(msg, tags))))
	}
	must(b, tr.alice.Sync())
	if msgs, _ := tr.alice.Messages(g); len(msgs) < n {
		b.Fatalf("%d messages", len(msgs))
	}
	return tr
}

// BenchmarkGroupView measures one check of a group's tags over a long
// history, and the work of the read command apart from the network:
// finding the chat, its title and its messages. Each command starts
// with no view kept, as a new process does.
func BenchmarkGroupView(b *testing.B) {
	for _, n := range []int{1000, 10000} {
		tr := longGroup(b, n)
		g := tr.group
		b.Run(fmt.Sprintf("view/%d", n), func(b *testing.B) {
			for b.Loop() {
				tr.alice.groupView(g)
			}
		})
		b.Run(fmt.Sprintf("read/%d", n), func(b *testing.B) {
			for b.Loop() {
				clear(tr.alice.views)
				key, err := tr.alice.Resolve("Family")
				must(b, err)
				tr.alice.Title(key)
				tr.alice.Messages(key)
			}
		})
	}
}
