package proto

import (
	"bytes"
	"errors"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
)

// Chat entry kinds.
const (
	EntryDirect = "direct"
	EntryGroup  = "group"
)

// Via values.
const (
	ViaScan = "scan"
	ViaText = "text"
)

// Blob is the account blob (section "Blob"). Members this version does
// not know are kept in extra and written back unchanged.
type Blob struct {
	Rev    uint64
	Name   string
	Invite string
	Chats  []*ChatEntry
	Moved  bool
	extra  []ijson.Member
}

// ChatEntry is one entry of the blob's chats. An entry that is invalid,
// or of an unknown kind, has Usable false and is written back as it was.
type ChatEntry struct {
	Usable   bool
	Raw      *ijson.Value // the entry as read; nil for a new entry
	Secret   []byte
	Server   string
	Me       []byte
	Title    string
	Kind     string
	Via      string // direct chats
	Created  uint64
	Gen      uint64
	Owner    []byte // creator of a group
	Self     []byte // groups
	Left     bool
	Replaces []byte // direct chats, optional
}

var blobKnown = map[string]bool{"v": true, "rev": true, "name": true, "invite": true, "chats": true, "moved": true}

var entryKnown = map[string]bool{
	"secret": true, "server": true, "me": true, "title": true, "kind": true, "via": true,
	"created": true, "gen": true, "owner": true, "self": true, "left": true, "replaces": true,
}

// ErrBlob is returned for a plaintext that is not a valid blob of v 1.
var ErrBlob = errors.New("not a valid blob")

// ParseBlob parses a blob JSON text. Only a blob with v equal to 1 is
// valid; invalid chat entries do not make the blob invalid.
func ParseBlob(text []byte) (*Blob, error) {
	v, err := ijson.ParseObject(text)
	if err != nil {
		return nil, ErrBlob
	}
	if ver, ok := v.Get("v").AsInt(); !ok || ver != 1 {
		return nil, ErrBlob
	}
	b := &Blob{}
	var ok bool
	if b.Rev, ok = v.Get("rev").AsInt(); !ok {
		return nil, ErrBlob
	}
	if b.Name, ok = v.Get("name").AsString(); !ok {
		return nil, ErrBlob
	}
	if b.Invite, ok = v.Get("invite").AsString(); !ok {
		return nil, ErrBlob
	}
	chats := v.Get("chats")
	if chats == nil || chats.Kind != ijson.Array {
		return nil, ErrBlob
	}
	if m := v.Get("moved"); m != nil {
		if b.Moved, ok = m.AsBool(); !ok {
			return nil, ErrBlob
		}
	}
	for _, m := range v.O {
		if !blobKnown[m.Name] {
			b.extra = append(b.extra, ijson.Member{Name: m.Name, Value: m.Value})
		}
	}
	for _, c := range chats.A {
		b.Chats = append(b.Chats, parseEntry(c))
	}
	return b, nil
}

func parseEntry(v *ijson.Value) *ChatEntry {
	e := &ChatEntry{Raw: v}
	if v.Kind != ijson.Object {
		return e
	}
	var ok bool
	if e.Secret, ok = v.Get("secret").AsBinary(32); !ok {
		e.Secret = nil
		return e
	}
	if e.Kind, ok = v.Get("kind").AsString(); !ok {
		return e
	}
	if e.Server, ok = v.Get("server").AsString(); !ok || !ValidAddress(e.Server) {
		return e
	}
	if e.Me, ok = v.Get("me").AsBinary(16); !ok {
		return e
	}
	if e.Title, ok = v.Get("title").AsString(); !ok {
		return e
	}
	if e.Created, ok = v.Get("created").AsInt(); !ok {
		return e
	}
	if e.Gen, ok = v.Get("gen").AsInt(); !ok {
		return e
	}
	if l := v.Get("left"); l != nil {
		if e.Left, ok = l.AsBool(); !ok {
			return e
		}
	}
	switch e.Kind {
	case EntryDirect:
		if e.Via, ok = v.Get("via").AsString(); !ok {
			return e
		}
		if r := v.Get("replaces"); r != nil {
			if e.Replaces, ok = r.AsBinary(32); !ok {
				return e
			}
		}
	case EntryGroup:
		if e.Self, ok = v.Get("self").AsBinary(32); !ok {
			return e
		}
		if o := v.Get("owner"); o != nil {
			if e.Owner, ok = o.AsBinary(32); !ok {
				return e
			}
		}
	default:
		return e
	}
	e.Usable = true
	return e
}

// Value builds the JSON value of the entry: known members in the
// draft's order, then the members this version does not know.
func (e *ChatEntry) Value() *ijson.Value {
	if !e.Usable {
		return e.Raw.Clone()
	}
	o := ijson.Obj().
		Set("secret", ijson.Bin(e.Secret)).
		Set("server", ijson.S(e.Server)).
		Set("me", ijson.Bin(e.Me)).
		Set("title", ijson.S(e.Title)).
		Set("kind", ijson.S(e.Kind))
	if e.Kind == EntryDirect {
		o.Set("via", ijson.S(e.Via))
	}
	o.Set("created", ijson.N(e.Created)).Set("gen", ijson.N(e.Gen))
	if e.Owner != nil {
		o.Set("owner", ijson.Bin(e.Owner))
	}
	if e.Self != nil {
		o.Set("self", ijson.Bin(e.Self))
	}
	if e.Left {
		o.Set("left", ijson.True())
	}
	if e.Replaces != nil {
		o.Set("replaces", ijson.Bin(e.Replaces))
	}
	if e.Raw != nil {
		for _, m := range e.Raw.O {
			if !entryKnown[m.Name] {
				o.O = append(o.O, ijson.Member{Name: m.Name, Value: m.Value.Clone()})
			}
		}
	}
	return o
}

// Clone returns a deep copy of the entry.
func (e *ChatEntry) Clone() *ChatEntry {
	c := *e
	c.Raw = e.Raw.Clone()
	c.Secret = bytes.Clone(e.Secret)
	c.Me = bytes.Clone(e.Me)
	c.Owner = bytes.Clone(e.Owner)
	c.Self = bytes.Clone(e.Self)
	c.Replaces = bytes.Clone(e.Replaces)
	return &c
}

// Encode writes the blob with v 1.
func (b *Blob) Encode() []byte {
	chats := ijson.Arr()
	for _, c := range b.Chats {
		chats.A = append(chats.A, c.Value())
	}
	o := ijson.Obj().
		Set("v", ijson.N(1)).
		Set("rev", ijson.N(b.Rev)).
		Set("name", ijson.S(b.Name)).
		Set("invite", ijson.S(b.Invite)).
		Set("chats", chats)
	if b.Moved {
		o.Set("moved", ijson.True())
	}
	for _, m := range b.extra {
		o.O = append(o.O, ijson.Member{Name: m.Name, Value: m.Value.Clone()})
	}
	return o.Encode()
}

// Clone returns a deep copy of the blob.
func (b *Blob) Clone() *Blob {
	c := *b
	c.Chats = make([]*ChatEntry, len(b.Chats))
	for i, e := range b.Chats {
		c.Chats[i] = e.Clone()
	}
	c.extra = make([]ijson.Member, len(b.extra))
	for i, m := range b.extra {
		c.extra[i] = ijson.Member{Name: m.Name, Value: m.Value.Clone()}
	}
	return &c
}

// Find returns the entry that counts for a chat secret: the first entry
// with that secret, or nil. The caller checks Usable.
func (b *Blob) Find(secret []byte) *ChatEntry {
	for _, e := range b.Chats {
		if e.Secret != nil && bytes.Equal(e.Secret, secret) {
			return e
		}
	}
	return nil
}

// Entries returns the usable entries that count: for each secret, the
// first one.
func (b *Blob) Entries() []*ChatEntry {
	var out []*ChatEntry
	seen := map[string]bool{}
	for _, e := range b.Chats {
		if e.Secret == nil || seen[string(e.Secret)] {
			continue
		}
		seen[string(e.Secret)] = true
		if e.Usable {
			out = append(out, e)
		}
	}
	return out
}

// ParseEntry parses one chat entry from its JSON text.
func ParseEntry(text []byte) (*ChatEntry, error) {
	v, err := ijson.ParseObject(text)
	if err != nil {
		return nil, err
	}
	return parseEntry(v), nil
}

// NewBlob returns the first blob of an account.
func NewBlob(name, invite string) *Blob {
	return &Blob{Rev: 1, Name: name, Invite: invite, Chats: []*ChatEntry{}}
}
