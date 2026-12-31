package main

import (
	"fmt"
	"strings"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/engine"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

// How much of an earlier message is shown with an answer to it, in
// characters. When the message is not on this device, its copy is all
// there is, and is shown whole.
const (
	excerptShown  = 80
	fragmentShown = 200
)

// The most emoji listed under a message, and the most names with each:
// anyone in a group can put thousands.
const (
	emojiShown  = 10
	peopleShown = 10
)

// oneLine makes a text of others fit into a line, at most limit
// characters of it, in quotation marks.
func oneLine(s string, limit int) string {
	cut := proto.CutChars(s, limit)
	more := ""
	if len(cut) < len(s) {
		more = "…"
	}
	return quoted(cut + more)
}

// about names the message an answer refers to: its number, its author and
// what it says, or the fragment quoted from it.
func about(o *engine.OriginalView, fragment string) string {
	excerpt, part := excerptShown, fragmentShown
	number, missing := fmt.Sprintf("#%d ", o.Seq), ""
	if o.Seq == 0 {
		excerpt, part = proto.MaxText, proto.MaxText
		number, missing = "", " (that message is not here)"
	}
	var says string
	switch {
	case fragment != "" && o.Seq == 0 && fragment != o.Text:
		says = oneLine(fragment, part) + " of " + oneLine(o.Text, excerpt)
	case fragment != "":
		says = oneLine(fragment, part)
	case o.File:
		says = fmt.Sprintf("[file %s, %d bytes]", oneLine(o.Original.Name, excerpt), o.Size)
	default:
		says = oneLine(o.Text, excerpt)
	}
	return number + engine.SafeText(o.Author) + " " + says + missing
}

// nameText is a name or a title in a line of output, which it cannot
// pass for another part of.
func nameText(s string) string { return engine.SafeText(engine.ShowName(s)) }

// quoted is a text of others in quotation marks in a line of output.
func quoted(s string) string { return engine.SafeText(engine.Quoted(s)) }

// chatName is the title of a chat in a line of output: anyone in a group can
// change the group's.
func chatName(e *engine.Engine, key string) string { return nameText(e.Title(key)) }

// aboutMsg is about for a message of a chat.
func aboutMsg(m *engine.ViewMsg, fragment string) string {
	return about(&engine.OriginalView{Seq: m.Seq, Author: m.Author, Original: m.Msg.Copy()}, fragment)
}

// emojiText is the text of a reaction in a line of output.
func emojiText(s string) string { return engine.SafeText(engine.ShowEmoji(s)) }

// answerLine is the line of a reply, a quote or a reaction whose number,
// time and author are in head.
func answerLine(head string, m *engine.ViewMsg) string {
	switch m.Msg.Type {
	case proto.TypeReply:
		return head + ", in reply to " + about(m.Original, "") + ": " + engine.SafeText(m.Msg.Body)
	case proto.TypeQuote:
		return head + ", quoting " + about(m.Original, m.Msg.Fragment) + ": " + engine.SafeText(m.Msg.Body)
	}
	if m.Msg.On {
		return head + " put " + emojiText(m.Msg.Body) + " on " + about(m.Original, "")
	}
	return head + " took back " + emojiText(m.Msg.Body) + " from " + about(m.Original, "")
}

// printReactions prints the reactions that stand on a message, each emoji
// with the people who put it, on a line that no text can imitate: the
// further lines of a text begin with four spaces.
func printReactions(m *engine.ViewMsg) {
	if len(m.Reactions) == 0 {
		return
	}
	var order []string
	people := map[string][]string{}
	for _, r := range m.Reactions {
		if people[r.Emoji] == nil {
			order = append(order, r.Emoji)
		}
		people[r.Emoji] = append(people[r.Emoji], engine.SafeText(r.Author))
	}
	var parts []string
	for _, e := range order[:min(len(order), emojiShown)] {
		who := people[e]
		names := strings.Join(who[:min(len(who), peopleShown)], ", ")
		if n := len(who) - peopleShown; n > 0 {
			names += fmt.Sprintf(" (and %d more)", n) // no name has brackets without quotation marks
		}
		parts = append(parts, emojiText(e)+" "+names)
	}
	if n := len(order) - emojiShown; n > 0 {
		parts = append(parts, fmt.Sprintf("and %d more emoji", n))
	}
	fmt.Fprintf(stdout, "  reactions: %s\n", strings.Join(parts, "; "))
}

// doneAnswer prints the line that says what an answer in a chat did: sent
// or, while it waits, queued, and what it refers to.
func doneAnswer(e *engine.Engine, key, queued, sent, what string) {
	if e.Queued(key) {
		done(true, "%s %s in %s is queued", queued, what, chatName(e, key))
		return
	}
	done(false, "%s %s in %s", sent, what, chatName(e, key))
}

func cmdSendReply(e *engine.Engine, a []string) error {
	pos, err := args(flags("send-reply CHAT MSG TEXT..."), a, 3, -1)
	if err != nil {
		return err
	}
	key, err := e.Resolve(pos[0])
	if err != nil {
		return err
	}
	to, err := e.SendReply(key, pos[1], strings.Join(pos[2:], " "))
	if err != nil {
		return err
	}
	doneAnswer(e, key, "the reply to", "replied to", aboutMsg(to, ""))
	return nil
}

func cmdSendQuote(e *engine.Engine, a []string) error {
	fs := flags("send-quote CHAT MSG --fragment FRAGMENT TEXT...")
	fragment := fs.String("fragment", "", "the part of the message to answer, exactly as it is written there")
	pos, err := args(fs, a, 2, -1)
	if err != nil {
		return err
	}
	usage := "Usage: freesia-cli " + fs.Name()
	if *fragment == "" {
		return engine.Advise("--fragment is needed", usage+"; send-reply answers a whole message.")
	}
	if len(pos) < 3 {
		return engine.Advise("wrong number of arguments", usage)
	}
	key, err := e.Resolve(pos[0])
	if err != nil {
		return err
	}
	to, err := e.SendQuote(key, pos[1], *fragment, strings.Join(pos[2:], " "))
	if err != nil {
		return err
	}
	doneAnswer(e, key, "the answer that quotes", "quoted", aboutMsg(to, *fragment))
	return nil
}

func cmdSendReaction(e *engine.Engine, a []string) error {
	fs := flags("send-reaction CHAT MSG EMOJI [--remove]")
	removeIt := fs.Bool("remove", false, "take the emoji back")
	pos, err := args(fs, a, 3, 3)
	if err != nil {
		return err
	}
	key, err := e.Resolve(pos[0])
	if err != nil {
		return err
	}
	to, emoji, sent, err := e.SendReaction(key, pos[1], pos[2], !*removeIt)
	if err != nil {
		return err
	}
	emoji = emojiText(emoji)
	what := aboutMsg(to, "")
	switch {
	case !sent && e.Queued(key):
		done(false, "your %s is on %s already, or waits in the send queue", emoji, what)
	case !sent:
		done(false, "your %s is on %s already", emoji, what)
	case *removeIt:
		doneAnswer(e, key, "taking back "+emoji+" from", "took back "+emoji+" from", what)
	default:
		doneAnswer(e, key, "putting "+emoji+" on", "put "+emoji+" on", what)
	}
	return nil
}
