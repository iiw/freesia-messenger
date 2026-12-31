package proto

import (
	"encoding/binary"
	"errors"
	"strings"
	"unicode/utf16"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
)

// Message types.
const (
	TypeHello  = "hello"
	TypeText   = "text"
	TypeFile   = "file"
	TypeInvite = "invite"
	TypeMeta   = "meta"
	TypeLeave  = "leave"

	// since version 2 of the protocol
	TypeReply    = "reply"
	TypeQuote    = "quote"
	TypeReaction = "reaction"
)

// MaxThumb is the largest thumb, in bytes.
const MaxThumb = 32768

// The longest name of a person or of a direct chat, and the longest title
// of a group, in UTF-16 code units. The draft sets no limit: whoever writes
// the message chooses the length, and a view repeats a name with each
// message, so a name of 1 MB would fill the memory.
const (
	MaxTitle      = 64
	MaxGroupTitle = 100
)

// MaxText is the longest message text, in characters (code points), sent
// or shown; a longer one of others is cut. The PWA keeps the same limit
// (MAX_TEXT in its js/messages.js): each text is a key of its search
// index. The draft sets no limit.
const MaxText = 32768

// CutChars shortens s to at most limit characters (code points).
func CutChars(s string, limit int) string {
	n := 0
	for i := range s {
		if n++; n > limit {
			return strings.Clone(s[:i]) // without the rest in memory
		}
	}
	return s
}

// CutTitle shortens s to at most limit UTF-16 code units, at a rune boundary.
func CutTitle(s string, limit int) string {
	n := 0
	for i, r := range s {
		if n += utf16.RuneLen(r); n > limit {
			return strings.Clone(s[:i]) // without the rest in memory
		}
	}
	return s
}

// KnownType reports whether this version knows a message type.
func KnownType(t string) bool {
	switch t {
	case TypeHello, TypeText, TypeFile, TypeReply, TypeQuote, TypeReaction, TypeInvite, TypeMeta, TypeLeave:
		return true
	}
	return false
}

// AllowedIn reports whether a known type is allowed in a kind of chat.
func AllowedIn(t string, group bool) bool {
	switch t {
	case TypeHello, TypeText, TypeFile, TypeReply, TypeQuote, TypeReaction:
		return true
	case TypeInvite:
		return !group
	case TypeMeta, TypeLeave:
		return group
	}
	return false
}

// Message is a parsed message. Common members are always valid; Valid
// says whether the type-specific members of a known type are valid too.
type Message struct {
	Text  []byte // the exact JSON text
	ID    []byte
	TS    uint64
	From  []byte
	Type  string
	Quiet bool
	Valid bool

	Name   string     // hello
	Body   string     // text, reply, quote; reaction: the emoji
	Title  string     // meta
	File   *FileMeta  // file
	Invite *InviteMsg // invite

	Original *Original // reply, quote, reaction: the message it refers to
	Fragment string    // quote: the part of the original's text it answers
	On       bool      // reaction: put, not taken back

	// Sum is that of the copy a reply to this message carries, if the
	// message is Answerable.
	Sum Sum
}

// FileMeta holds the members of a file message.
type FileMeta struct {
	File  []byte
	Name  string
	Mime  string
	Size  uint64
	First uint64
	Last  uint64
	Skip  []uint64
	Hash  []byte
	Thumb []byte
}

// InviteMsg holds the members of an invite message.
type InviteMsg struct {
	Secret   []byte
	Server   string
	Title    string
	Replaces []byte
	Exclude  [][]byte
}

// ErrMessage is returned for a text that is not a message with valid
// common members.
var ErrMessage = errors.New("not a message")

// ParseMessage parses a message JSON text.
func ParseMessage(text []byte) (*Message, error) {
	v, err := ijson.ParseObject(text)
	if err != nil {
		return nil, ErrMessage
	}
	m := &Message{Text: text}
	var ok bool
	if m.ID, ok = v.Get("id").AsBinary(16); !ok {
		return nil, ErrMessage
	}
	if m.TS, ok = v.Get("ts").AsInt(); !ok {
		return nil, ErrMessage
	}
	if m.From, ok = v.Get("from").AsBinary(16); !ok {
		return nil, ErrMessage
	}
	if m.Type, ok = v.Get("type").AsString(); !ok {
		return nil, ErrMessage
	}
	if q := v.Get("quiet"); q != nil {
		if m.Quiet, ok = q.AsBool(); !ok {
			return nil, ErrMessage
		}
	}
	m.Valid = m.parseType(v)
	return m, nil
}

func (m *Message) parseType(v *ijson.Value) bool {
	var ok bool
	switch m.Type {
	case TypeHello:
		m.Name, ok = v.Get("name").AsString()
		m.Name = CutTitle(m.Name, MaxTitle)
		return ok
	case TypeText:
		text, ok := v.Get("text").AsString()
		m.setSum(text)
		m.Body = CutChars(text, MaxText)
		return ok
	case TypeReply, TypeQuote, TypeReaction:
		return m.parseReply(v)
	case TypeMeta:
		m.Title, ok = v.Get("title").AsString()
		m.Title = CutTitle(m.Title, MaxGroupTitle)
		return ok
	case TypeLeave:
		return true
	case TypeFile:
		f := &FileMeta{}
		if f.File, ok = v.Get("file").AsBinary(16); !ok {
			return false
		}
		if f.Name, ok = v.Get("name").AsString(); !ok {
			return false
		}
		if f.Mime, ok = v.Get("mime").AsString(); !ok {
			return false
		}
		if f.Size, ok = v.Get("size").AsInt(); !ok {
			return false
		}
		if f.First, ok = v.Get("first").AsInt(); !ok {
			return false
		}
		if f.Last, ok = v.Get("last").AsInt(); !ok {
			return false
		}
		skip := v.Get("skip")
		if skip == nil || skip.Kind != ijson.Array {
			return false
		}
		f.Skip = []uint64{}
		for _, s := range skip.A {
			n, ok := s.AsInt()
			if !ok {
				return false
			}
			f.Skip = append(f.Skip, n)
		}
		if f.Hash, ok = v.Get("hash").AsBinary(32); !ok {
			return false
		}
		if t := v.Get("thumb"); t != nil {
			s, ok := t.AsString()
			if !ok {
				return false
			}
			b, err := ijson.DecodeB64(s, -1)
			if err != nil || len(b) > MaxThumb {
				return false
			}
			f.Thumb = b
		}
		if !f.valid() {
			return false
		}
		m.File = f
		c := Original{From: m.From, TS: m.TS, File: true, Name: f.Name, Size: f.Size}
		c.setSum()
		m.Sum = c.Sum
		return true
	case TypeInvite:
		inv := &InviteMsg{}
		if inv.Secret, ok = v.Get("secret").AsBinary(32); !ok {
			return false
		}
		if inv.Server, ok = v.Get("server").AsString(); !ok || !ValidAddress(inv.Server) {
			return false
		}
		if inv.Title, ok = v.Get("title").AsString(); !ok {
			return false
		}
		inv.Title = CutTitle(inv.Title, MaxGroupTitle)
		if r := v.Get("replaces"); r != nil {
			if inv.Replaces, ok = r.AsBinary(32); !ok {
				return false
			}
		}
		if x := v.Get("exclude"); x != nil {
			if x.Kind != ijson.Array {
				return false
			}
			for _, e := range x.A {
				b, ok := e.AsBinary(16)
				if !ok {
					return false
				}
				inv.Exclude = append(inv.Exclude, b)
			}
		}
		m.Invite = inv
		return true
	}
	return false
}

func (f *FileMeta) valid() bool {
	if f.First > f.Last {
		return false
	}
	allZero := f.Size == 0 && f.First == 0 && f.Last == 0
	allPos := f.Size > 0 && f.First > 0 && f.Last > 0
	if !allZero && !allPos {
		return false
	}
	prev := f.First
	for _, s := range f.Skip {
		if s <= prev || s >= f.Last {
			return false
		}
		prev = s
	}
	return true
}

// Parts returns the number of parts of a file of size bytes:
// ceil(size / 1000000).
func Parts(size uint64) uint64 { return (size + PartSize - 1) / PartSize }

// --- Writing messages ---

func header(id []byte, ts uint64, from []byte, typ string) *ijson.Value {
	return ijson.Obj().
		Set("id", ijson.Bin(id)).
		Set("ts", ijson.N(ts)).
		Set("from", ijson.Bin(from)).
		Set("type", ijson.S(typ))
}

// HelloJSON writes a hello message.
func HelloJSON(id []byte, ts uint64, from []byte, name string) []byte {
	return header(id, ts, from, TypeHello).Set("name", ijson.S(name)).Encode()
}

// TextJSON writes a text message.
func TextJSON(id []byte, ts uint64, from []byte, text string) []byte {
	return header(id, ts, from, TypeText).Set("text", ijson.S(text)).Encode()
}

// MetaJSON writes a meta message.
func MetaJSON(id []byte, ts uint64, from []byte, title string) []byte {
	return header(id, ts, from, TypeMeta).Set("title", ijson.S(title)).Encode()
}

// LeaveJSON writes a leave message.
func LeaveJSON(id []byte, ts uint64, from []byte) []byte {
	return header(id, ts, from, TypeLeave).Encode()
}

// FileJSON writes a file message.
func FileJSON(id []byte, ts uint64, from []byte, f *FileMeta) []byte {
	skip := ijson.Arr()
	for _, s := range f.Skip {
		skip.A = append(skip.A, ijson.N(s))
	}
	o := header(id, ts, from, TypeFile).
		Set("file", ijson.Bin(f.File)).
		Set("name", ijson.S(f.Name)).
		Set("mime", ijson.S(f.Mime)).
		Set("size", ijson.N(f.Size)).
		Set("first", ijson.N(f.First)).
		Set("last", ijson.N(f.Last)).
		Set("skip", skip).
		Set("hash", ijson.Bin(f.Hash))
	if f.Thumb != nil {
		o.Set("thumb", ijson.Bin(f.Thumb))
	}
	return o.Encode()
}

// InviteJSON writes an invite message.
func InviteJSON(id []byte, ts uint64, from []byte, inv *InviteMsg) []byte {
	o := header(id, ts, from, TypeInvite).
		Set("secret", ijson.Bin(inv.Secret)).
		Set("server", ijson.S(inv.Server)).
		Set("title", ijson.S(inv.Title))
	if inv.Replaces != nil {
		o.Set("replaces", ijson.Bin(inv.Replaces))
	}
	if inv.Replaces != nil && len(inv.Exclude) > 0 {
		x := ijson.Arr()
		for _, e := range inv.Exclude {
			x.A = append(x.A, ijson.Bin(e))
		}
		o.Set("exclude", x)
	}
	return o.Encode()
}

// --- Group records ---

// GroupRecord is the plaintext of a record in a group's messages box.
type GroupRecord struct {
	Msg  *Message
	Auth *ijson.Value // object: b64u(tag_id) -> b64u(tag)
}

// ParseGroupRecord parses a group record. It fails when msg is not a
// string holding a message with valid common members or auth is not an
// object.
func ParseGroupRecord(text []byte) (*GroupRecord, error) {
	v, err := ijson.ParseObject(text)
	if err != nil {
		return nil, ErrMessage
	}
	s, ok := v.Get("msg").AsString()
	if !ok {
		return nil, ErrMessage
	}
	auth := v.Get("auth")
	if auth == nil || auth.Kind != ijson.Object {
		return nil, ErrMessage
	}
	m, err := ParseMessage([]byte(s))
	if err != nil {
		return nil, err
	}
	return &GroupRecord{Msg: m, Auth: auth}, nil
}

// LookupTag returns the tag stored under a tag identifier. ok is false
// when the member is absent; valid is false when it is present but not
// a valid 16-byte binary value.
func (g *GroupRecord) LookupTag(tagID []byte) (tag []byte, ok, valid bool) {
	v := g.Auth.Get(ijson.B64(tagID))
	if v == nil {
		return nil, false, false
	}
	b, good := v.AsBinary(16)
	return b, true, good
}

// TagEntry is one authorship tag to write.
type TagEntry struct {
	ID  []byte // 8 bytes
	Tag []byte // 16 bytes
}

// GroupRecordJSON writes a group record.
func GroupRecordJSON(msg []byte, tags []TagEntry) []byte {
	auth := ijson.Obj()
	for _, t := range tags {
		auth.Set(ijson.B64(t.ID), ijson.Bin(t.Tag))
	}
	return ijson.Obj().Set("msg", ijson.S(string(msg))).Set("auth", auth).Encode()
}

// --- File parts ---

// PartSize is the data length of every file part but the last.
const PartSize = 1000000

// FilePart builds the plaintext of a file part.
func FilePart(fileID []byte, number uint32, data []byte) []byte {
	out := make([]byte, 0, 20+len(data))
	out = append(out, fileID...)
	out = binary.BigEndian.AppendUint32(out, number)
	return append(out, data...)
}

// ParseFilePart splits a files-box plaintext. ok is false for a
// plaintext readers ignore: shorter than 21 bytes, or with more than
// PartSize bytes of data.
func ParseFilePart(p []byte) (fileID []byte, number uint32, data []byte, ok bool) {
	if len(p) < 21 || len(p)-20 > PartSize {
		return nil, 0, nil, false
	}
	return p[:16], binary.BigEndian.Uint32(p[16:20]), p[20:], true
}
