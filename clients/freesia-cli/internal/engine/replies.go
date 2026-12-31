package engine

import (
	"bytes"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/emoji"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

// Replies, quotes and reactions (section "Replies, Quotes and
// Reactions"). Each carries a copy of the message it refers to; the
// original itself is found by comparing copies.

// OriginalView is the message a reply, a quote or a reaction refers to,
// as its copy tells it.
type OriginalView struct {
	Seq    uint64 // the original's number; 0 if it is not in this chat
	Own    bool   // it names the user as its author
	Name   string // the name of its author alone; "" if no name is known
	Author string // the author as shown, with decorations such as " (you)"
	*proto.Original
}

// Reaction is an emoji that stands on a message: put, and not taken back.
type Reaction struct {
	Emoji  string
	Own    bool
	Author string // as shown, a mark that it is not confirmed included
}

// standKey tells reactions apart that do not replace each other.
type standKey struct {
	from, emoji string
	original    proto.Sum
}

// originals finds, while a chat's messages are read in order of seq, the
// originals of its replies, quotes and reactions, and the reactions that
// stand in the end.
type originals struct {
	first map[proto.Sum]*ViewMsg // the earliest message with a copy
	refs  []*ViewMsg             // the messages with an original
	stand map[standKey]*ViewMsg  // the reaction that put the emoji
}

func newOriginals() *originals {
	return &originals{first: map[proto.Sum]*ViewMsg{}, stand: map[standKey]*ViewMsg{}}
}

// add takes the next message, valid where it was found. counts is false
// for one that changes nothing in its group: a forgery, or a message of a
// contested sender.
func (o *originals) add(vm *ViewMsg, counts bool) {
	m := vm.Msg
	if m.Original != nil {
		vm.Original = &OriginalView{Original: m.Original}
		if to := o.first[m.Original.Sum]; to != nil {
			vm.Original.Seq = to.Seq
		}
		o.refs = append(o.refs, vm)
	}
	if m.Type == proto.TypeReaction && counts {
		k := standKey{string(m.From), m.Body, m.Original.Sum}
		if m.On {
			o.stand[k] = vm
		} else {
			delete(o.stand, k)
		}
	}
	if m.Answerable() && o.first[m.Sum] == nil {
		o.first[m.Sum] = vm
	}
}

// finish names the authors of the originals, as name gives them now that
// every message is read, and lists the standing reactions with the
// messages they are on. It is called once the authors of the messages
// are known.
func (o *originals) finish(name func(from []byte) (name, author string, own bool)) {
	for _, vm := range o.refs {
		v := vm.Original
		v.Name, v.Author, v.Own = name(v.From)
		m := vm.Msg
		if m.Type != proto.TypeReaction || o.stand[standKey{string(m.From), m.Body, m.Original.Sum}] != vm {
			continue
		}
		if to := o.first[m.Original.Sum]; to != nil && to.Seq < vm.Seq {
			author := vm.Author
			if vm.WarnCode == WarnThirdParticipant {
				author += " (a third participant)"
			}
			to.Reactions = append(to.Reactions, Reaction{Emoji: m.Body, Own: vm.Own, Author: author})
		}
	}
}

// FindMessage returns the message of a chat with the number that read
// prints, with or without the #.
func (e *Engine) FindMessage(key, ref string) (*ViewMsg, error) {
	seq, err := strconv.ParseUint(strings.TrimPrefix(ref, "#"), 10, 64)
	if err != nil {
		return nil, Advise(fmt.Sprintf("%q is not the number of a message", ref), "Use the number that read prints before the message, without its #.")
	}
	msgs, _ := e.Messages(key)
	for _, m := range msgs {
		if m.Seq == seq && m.Shown {
			return m, nil
		}
	}
	return nil, Advise(fmt.Sprintf("no message #%d in this chat", seq), "read CHAT --all prints the messages with their numbers.")
}

// original catches up with a chat the user can write to and finds the
// message of the given number, with the copy of it for an answer.
func (e *Engine) original(key, ref string) (*ViewMsg, *proto.Original, error) {
	if err := e.Sync(); err != nil {
		e.warnErr(err)
	}
	if err := e.writable(key); err != nil {
		return nil, nil, err
	}
	vm, err := e.FindMessage(key, ref)
	if err != nil {
		return nil, nil, err
	}
	o := vm.Msg.Copy()
	if o == nil {
		return nil, nil, fmt.Errorf("#%d takes no answer and no reaction: only texts, files, replies and quotes do", vm.Seq)
	}
	return vm, o, nil
}

// errRecordSize is returned for a message longer than the largest record.
var errRecordSize = errors.New("the message is longer than the largest record")

// postAnswer sends a message that refers to vm.
func (e *Engine) postAnswer(key, typ string, vm *ViewMsg, build func(id []byte, ts uint64, me []byte) []byte) error {
	err := e.post(key, typ, build)
	if errors.Is(err, errRecordSize) {
		return withAdvice(fmt.Errorf("#%d is too long to be answered: an answer carries a whole copy of it, and %w", vm.Seq, err),
			"Send a message of your own instead.")
	}
	return err
}

// SendReply answers the message with the number ref, which it returns.
// Its errors are those of SendText.
func (e *Engine) SendReply(key, ref, text string) (*ViewMsg, error) {
	if err := checkMessage(text); err != nil {
		return nil, err
	}
	vm, o, err := e.original(key, ref)
	if err != nil {
		return nil, err
	}
	return vm, e.postAnswer(key, proto.TypeReply, vm, func(id []byte, ts uint64, me []byte) []byte {
		return proto.ReplyJSON(id, ts, me, text, o)
	})
}

// SendQuote answers a part of the text of the message with the number
// ref, which it returns.
func (e *Engine) SendQuote(key, ref, fragment, text string) (*ViewMsg, error) {
	if err := checkMessage(text); err != nil {
		return nil, err
	}
	if fragment == "" {
		return nil, errors.New("the fragment is empty")
	}
	// bytes cut inside a character are in the text too, but not as sent
	if err := checkText(fragment); err != nil {
		return nil, fmt.Errorf("the fragment cannot be sent: %w", err)
	}
	vm, o, err := e.original(key, ref)
	if err != nil {
		return nil, err
	}
	if o.File {
		return nil, Advise(fmt.Sprintf("#%d is a file: only a part of a text can be quoted", vm.Seq), "Answer it with send-reply.")
	}
	if !proto.HoldsFragment(o.Text, fragment) {
		return nil, Advise(fmt.Sprintf("#%d does not hold the fragment %s", vm.Seq, Quoted(fragment)),
			"Copy it exactly as it is written there, capital letters and spaces included. "+
				"What read adds is not in the message: the four spaces before a further line, and a space in place of a tab.")
	}
	return vm, e.postAnswer(key, proto.TypeQuote, vm, func(id []byte, ts uint64, me []byte) []byte {
		return proto.QuoteJSON(id, ts, me, text, o, fragment)
	})
}

// SendReaction puts an emoji on the message with the number ref, or with
// on false takes it back. It returns the message and the emoji in its
// full form; sent is false when the emoji is there already.
func (e *Engine) SendReaction(key, ref, text string, on bool) (vm *ViewMsg, full string, sent bool, err error) {
	if text == "" {
		return nil, "", false, errors.New("the emoji is empty")
	}
	full, ok := emoji.Qualify(text)
	if !ok {
		if on {
			return nil, "", false, Advise(Quoted(text)+" is not one emoji",
				"Give exactly one emoji of Unicode Emoji "+emoji.Version+" or older.")
		}
		full = text // maybe a newer one, put by another client of the user
	}
	vm, o, err := e.original(key, ref)
	if err != nil {
		return nil, "", false, err
	}
	mine := e.ownReactions(key, o.Sum)
	// another client may have put it in another form than the full one
	if slices.Contains(mine, text) {
		full = text
	} else if i := slices.IndexFunc(mine, func(r string) bool { f, _ := emoji.Qualify(r); return f == full }); i >= 0 {
		full = mine[i]
	}
	stands := slices.Contains(mine, full)
	switch {
	case on && stands:
		return vm, full, false, nil
	case !on && !stands:
		advice := "You have no reaction on it."
		if len(mine) > 0 {
			for i, r := range mine {
				mine[i] = ShowEmoji(r)
			}
			advice = "Your reactions on it: " + strings.Join(mine, " ")
		}
		if e.Queued(key) {
			advice += " What waits in the send queue counts."
		}
		return nil, "", false, Advise(fmt.Sprintf("your %s is not on #%d", ShowEmoji(full), vm.Seq), advice)
	}
	return vm, full, true, e.postAnswer(key, proto.TypeReaction, vm, func(id []byte, ts uint64, me []byte) []byte {
		return proto.ReactionJSON(id, ts, me, full, on, o)
	})
}

// ownReactions lists the user's emoji on the message with the copy sum,
// once everything that waits in the send queue is stored.
func (e *Engine) ownReactions(key string, sum proto.Sum) []string {
	var mine []string
	msgs, _ := e.Messages(key)
	for _, m := range msgs {
		if m.Msg.Answerable() && m.Msg.Sum == sum { // the earliest: the original
			for _, r := range m.Reactions {
				if r.Own {
					mine = append(mine, r.Emoji)
				}
			}
			break
		}
	}
	me := e.myMe(key)
	for _, it := range e.acct().Outbox {
		if it.Chat != key || it.Purpose != PurposeMsg {
			continue
		}
		m := e.queuedMessage(it)
		if m == nil || !m.Valid || m.Type != proto.TypeReaction || !bytes.Equal(m.From, me) || m.Original.Sum != sum {
			continue
		}
		mine = remove(mine, m.Body)
		if m.On {
			mine = append(mine, m.Body)
		}
	}
	return mine
}

// queuedMessage opens a queued record of a messages box; nil if it holds
// no message.
func (e *Engine) queuedMessage(it *OutItem) *proto.Message {
	text, err := openText(fcrypto.BoxKeys(e.st.Chats[it.Chat].Secret), it.Record)
	if err != nil {
		return nil
	}
	if e.isGroup(it.Chat) {
		if g, err := proto.ParseGroupRecord(text); err == nil {
			return g.Msg
		}
		return nil
	}
	if m, err := proto.ParseMessage(text); err == nil {
		return m
	}
	return nil
}

// shortFrom is how a sender without a known name is told apart.
func shortFrom(from []byte) string { return ijson.B64(from)[:6] }
