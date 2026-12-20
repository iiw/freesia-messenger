package proto

import (
	"errors"
	"fmt"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
)

// Key kinds.
const (
	KindAccount = "account"
	KindChat    = "chat"
	KindGroup   = "group"
)

// ErrNewerKey is returned for a key of a kind this version does not know.
var ErrNewerKey = errors.New("this key needs a newer version of Freesia")

// Key carries a server address and a secret (section "Keys").
type Key struct {
	Kind     string
	Server   string
	Secret   []byte
	Title    string // group only
	Replaces []byte // chat only, optional
}

// ParseKey parses and checks key text.
func ParseKey(text []byte) (*Key, error) {
	v, err := ijson.ParseObject(text)
	if err != nil {
		return nil, fmt.Errorf("key text: %w", err)
	}
	if m, ok := v.Get("freesia").AsInt(); !ok || m != 1 {
		return nil, errors.New("key text: not a Freesia key (format marker)")
	}
	k := &Key{}
	var ok bool
	if k.Kind, ok = v.Get("kind").AsString(); !ok {
		return nil, errors.New("key text: missing kind")
	}
	var n int
	switch k.Kind {
	case KindAccount:
		n = 64
	case KindChat, KindGroup:
		n = 32
	default:
		return nil, ErrNewerKey
	}
	if k.Server, ok = v.Get("server").AsString(); !ok || !ValidAddress(k.Server) {
		return nil, errors.New("key text: invalid server address")
	}
	if k.Secret, ok = v.Get("secret").AsBinary(n); !ok {
		return nil, errors.New("key text: invalid secret")
	}
	if k.Kind == KindGroup {
		if k.Title, ok = v.Get("title").AsString(); !ok {
			return nil, errors.New("key text: group key without title")
		}
	}
	if k.Kind == KindChat && v.Has("replaces") {
		if k.Replaces, ok = v.Get("replaces").AsBinary(32); !ok {
			return nil, errors.New("key text: invalid replaces")
		}
	}
	return k, nil
}

// Encode writes the key text.
func (k *Key) Encode() []byte {
	o := ijson.Obj().
		Set("freesia", ijson.N(1)).
		Set("kind", ijson.S(k.Kind)).
		Set("server", ijson.S(k.Server)).
		Set("secret", ijson.Bin(k.Secret))
	if k.Kind == KindGroup {
		o.Set("title", ijson.S(k.Title))
	}
	if k.Kind == KindChat && k.Replaces != nil {
		o.Set("replaces", ijson.Bin(k.Replaces))
	}
	return o.Encode()
}
