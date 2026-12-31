package proto

import (
	"crypto/sha256"
	"encoding/binary"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
)

// Replies, quotes and reactions (section "Replies, Quotes and
// Reactions"): messages that refer to an earlier one by a copy of what a
// reader sees of it.

// MaxReaction is the longest text of a reaction, in bytes.
const MaxReaction = 64

// Sum tells copies of earlier messages apart: two copies are the same,
// in every member the draft defines, if their sums are equal. The sum
// covers the whole text, also where the text kept in memory is cut.
type Sum [sha256.Size]byte

// Original is the copy of an earlier message, the member original.
type Original struct {
	From []byte
	TS   uint64
	File bool   // of a file message: Name and Size count, else Text
	Text string // cut to MaxText in a parsed message, as Message.Body is
	Name string // cut alike
	Size uint64
	Sum  Sum
}

// setSum computes the sum of a copy whose texts are whole.
func (o *Original) setSum() {
	h := sha256.New()
	head := make([]byte, 0, 33)
	head = append(head, o.From...) // always 16 bytes
	head = binary.BigEndian.AppendUint64(head, o.TS)
	text := o.Text
	if o.File {
		head = binary.BigEndian.AppendUint64(append(head, 1), o.Size)
		text = o.Name
	} else {
		head = append(head, 0)
	}
	h.Write(head)
	h.Write([]byte(text))
	h.Sum(o.Sum[:0])
}

// cut shortens the texts to what is kept in memory and shown.
func (o *Original) cut() {
	o.Text = CutChars(o.Text, MaxText)
	o.Name = CutChars(o.Name, MaxText)
}

// parseOriginal parses the member original, with its texts whole; nil if
// it is invalid.
func parseOriginal(v *ijson.Value) *Original {
	o := &Original{}
	var ok bool
	if o.From, ok = v.Get("from").AsBinary(16); !ok {
		return nil
	}
	if o.TS, ok = v.Get("ts").AsInt(); !ok {
		return nil
	}
	if v.Has("name") || v.Has("size") {
		o.File = true
		if v.Has("text") {
			return nil
		}
		if o.Name, ok = v.Get("name").AsString(); !ok {
			return nil
		}
		if o.Size, ok = v.Get("size").AsInt(); !ok {
			return nil
		}
	} else if o.Text, ok = v.Get("text").AsString(); !ok {
		return nil
	}
	o.setSum()
	return o
}

// parseReply parses the members of a reply, a quote or a reaction and
// reports whether they are valid.
func (m *Message) parseReply(v *ijson.Value) bool {
	text, ok := v.Get("text").AsString()
	if !ok {
		return false
	}
	o := parseOriginal(v.Get("original"))
	if o == nil {
		return false
	}
	switch m.Type {
	case TypeQuote:
		f, ok := v.Get("fragment").AsString()
		if !ok || o.File || !HoldsFragment(o.Text, f) {
			return false
		}
		m.Fragment = CutChars(f, MaxText)
	case TypeReaction:
		if len(text) < 1 || len(text) > MaxReaction {
			return false
		}
		if m.On, ok = v.Get("on").AsBool(); !ok {
			return false
		}
	}
	if m.Type != TypeReaction {
		m.setSum(text)
	}
	m.Body = CutChars(text, MaxText)
	o.cut()
	m.Original = o
	return true
}

// setSum computes the sum of the copy of a message with a text.
func (m *Message) setSum(text string) {
	c := Original{From: m.From, TS: m.TS, Text: text}
	c.setSum()
	m.Sum = c.Sum
}

// Answerable reports whether a reply, a quote or a reaction can refer to
// the message.
func (m *Message) Answerable() bool {
	switch m.Type {
	case TypeText, TypeFile, TypeReply, TypeQuote:
		return m.Valid
	}
	return false
}

// Copy returns the copy of an answerable message that a reply to it
// carries: made from the message as it was written, not from the texts
// cut for showing. It is nil for any other message.
func (m *Message) Copy() *Original {
	if !m.Answerable() {
		return nil
	}
	o := &Original{From: m.From, TS: m.TS}
	if m.Type == TypeFile {
		o.File, o.Name, o.Size = true, m.File.Name, m.File.Size
	} else {
		v, err := ijson.ParseObject(m.Text)
		if err != nil {
			return nil
		}
		o.Text, _ = v.Get("text").AsString()
	}
	o.setSum()
	return o
}

// HoldsFragment reports whether a quote's fragment is not empty and
// occurs in the text. It takes time linear in both lengths (Knuth, Morris
// and Pratt): strings.Contains compares the whole fragment wherever a
// 32-bit hash matches, which a hostile writer can make happen everywhere.
func HoldsFragment(text, fragment string) bool {
	if fragment == "" || len(fragment) > len(text) {
		return false
	}
	// next[i] is the length of the longest proper prefix of fragment[:i+1]
	// that is also its suffix
	next := make([]int32, len(fragment))
	k := int32(0)
	for i := 1; i < len(fragment); i++ {
		for k > 0 && fragment[i] != fragment[k] {
			k = next[k-1]
		}
		if fragment[i] == fragment[k] {
			k++
		}
		next[i] = k
	}
	k = 0
	for i := 0; i < len(text); i++ {
		for k > 0 && text[i] != fragment[k] {
			k = next[k-1]
		}
		if text[i] == fragment[k] {
			k++
		}
		if int(k) == len(fragment) {
			return true
		}
	}
	return false
}

// --- Writing ---

func (o *Original) value() *ijson.Value {
	v := ijson.Obj().Set("from", ijson.Bin(o.From)).Set("ts", ijson.N(o.TS))
	if o.File {
		return v.Set("name", ijson.S(o.Name)).Set("size", ijson.N(o.Size))
	}
	return v.Set("text", ijson.S(o.Text))
}

// ReplyJSON writes a reply to the message that original copies.
func ReplyJSON(id []byte, ts uint64, from []byte, text string, original *Original) []byte {
	return header(id, ts, from, TypeReply).
		Set("text", ijson.S(text)).
		Set("original", original.value()).Encode()
}

// QuoteJSON writes an answer to a part of a message's text.
func QuoteJSON(id []byte, ts uint64, from []byte, text string, original *Original, fragment string) []byte {
	return header(id, ts, from, TypeQuote).
		Set("text", ijson.S(text)).
		Set("original", original.value()).
		Set("fragment", ijson.S(fragment)).Encode()
}

// ReactionJSON writes a reaction: the emoji put on a message, or with on
// false taken back.
func ReactionJSON(id []byte, ts uint64, from []byte, emoji string, on bool, original *Original) []byte {
	return header(id, ts, from, TypeReaction).
		Set("quiet", ijson.True()). // clients of version 1 do not show it
		Set("text", ijson.S(emoji)).
		Set("on", ijson.Flag(on)).
		Set("original", original.value()).Encode()
}
