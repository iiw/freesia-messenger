package ijson

import (
	"encoding/base64"
	"errors"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Get returns the member with the given name, or nil.
func (v *Value) Get(name string) *Value {
	if v == nil || v.Kind != Object {
		return nil
	}
	for _, m := range v.O {
		if m.Name == name {
			return m.Value
		}
	}
	return nil
}

// Has reports whether the object has a member with the given name.
func (v *Value) Has(name string) bool { return v.Get(name) != nil }

// AsInt returns the value as a protocol integer: a JSON number written
// with digits only, from 0 to 2^53-1.
func (v *Value) AsInt() (uint64, bool) {
	if v == nil || v.Kind != Number {
		return 0, false
	}
	for i := 0; i < len(v.S); i++ {
		if !isDigit(v.S[i]) {
			return 0, false
		}
	}
	n, err := strconv.ParseUint(v.S, 10, 64)
	if err != nil || n > MaxInt {
		return 0, false
	}
	return n, true
}

// AsString returns the value as a string.
func (v *Value) AsString() (string, bool) {
	if v == nil || v.Kind != String {
		return "", false
	}
	return v.S, true
}

// AsBool returns the value as a boolean.
func (v *Value) AsBool() (bool, bool) {
	if v == nil || v.Kind != Bool {
		return false, false
	}
	return v.B, true
}

// AsBinary returns the bytes of a binary value of exactly n bytes.
func (v *Value) AsBinary(n int) ([]byte, bool) {
	s, ok := v.AsString()
	if !ok {
		return nil, false
	}
	b, err := DecodeB64(s, n)
	if err != nil {
		return nil, false
	}
	return b, true
}

// B64 encodes bytes as base64url without padding.
func B64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

var errB64 = errors.New("invalid base64url value")

// DecodeB64 decodes a strict base64url value: only the URL-safe alphabet,
// no padding or white space, zero unused bits, and, when n >= 0, exactly
// n decoded bytes.
func DecodeB64(s string, n int) ([]byte, error) {
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_'
		if !ok {
			return nil, errB64
		}
	}
	if len(s)%4 == 1 {
		return nil, errB64
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	if err != nil {
		return nil, errB64
	}
	if n >= 0 && len(b) != n {
		return nil, errB64
	}
	return b, nil
}

// --- Writing ---

// S makes a string value.
func S(s string) *Value { return &Value{Kind: String, S: s} }

// N makes an integer value.
func N(n uint64) *Value { return &Value{Kind: Number, S: strconv.FormatUint(n, 10)} }

// Bin makes a binary value: a string holding base64url of the bytes.
func Bin(b []byte) *Value { return S(B64(b)) }

// True makes the boolean value true.
func True() *Value { return Flag(true) }

// Flag makes a boolean value.
func Flag(b bool) *Value { return &Value{Kind: Bool, B: b} }

// Arr makes an array value.
func Arr(items ...*Value) *Value {
	if items == nil {
		items = []*Value{}
	}
	return &Value{Kind: Array, A: items}
}

// Obj makes an empty object; add members with Set.
func Obj() *Value { return &Value{Kind: Object, O: []Member{}} }

// Set appends a member, or replaces the value of an existing one in place.
func (v *Value) Set(name string, val *Value) *Value {
	for i, m := range v.O {
		if m.Name == name {
			v.O[i].Value = val
			return v
		}
	}
	v.O = append(v.O, Member{Name: name, Value: val})
	return v
}

// Clone returns a deep copy.
func (v *Value) Clone() *Value {
	if v == nil {
		return nil
	}
	c := &Value{Kind: v.Kind, B: v.B, S: v.S}
	if v.A != nil {
		c.A = make([]*Value, len(v.A))
		for i, e := range v.A {
			c.A[i] = e.Clone()
		}
	}
	if v.O != nil {
		c.O = make([]Member, len(v.O))
		for i, m := range v.O {
			c.O[i] = Member{Name: m.Name, Value: m.Value.Clone()}
		}
	}
	return c
}

// Encode serialises the value compactly: no white space, members in
// order, only the escapes JSON requires.
func (v *Value) Encode() []byte { return v.AppendTo(nil) }

// String returns the encoded text.
func (v *Value) String() string { return string(v.Encode()) }

// AppendTo appends the encoding of v to buf.
func (v *Value) AppendTo(buf []byte) []byte {
	switch v.Kind {
	case Null:
		return append(buf, "null"...)
	case Bool:
		if v.B {
			return append(buf, "true"...)
		}
		return append(buf, "false"...)
	case Number:
		return append(buf, v.S...)
	case String:
		return AppendString(buf, v.S)
	case Array:
		buf = append(buf, '[')
		for i, e := range v.A {
			if i > 0 {
				buf = append(buf, ',')
			}
			buf = e.AppendTo(buf)
		}
		return append(buf, ']')
	case Object:
		buf = append(buf, '{')
		for i, m := range v.O {
			if i > 0 {
				buf = append(buf, ',')
			}
			buf = AppendString(buf, m.Name)
			buf = append(buf, ':')
			buf = m.Value.AppendTo(buf)
		}
		return append(buf, '}')
	}
	return buf
}

const hexDigits = "0123456789abcdef"

// AppendString appends s as a JSON string with only the required
// escapes. Invalid UTF-8 and noncharacters are replaced with U+FFFD, so
// the output is always valid I-JSON; callers that care check strings
// with ValidString first.
func AppendString(buf []byte, s string) []byte {
	buf = append(buf, '"')
	for i := 0; i < len(s); {
		c := s[i]
		if c < utf8.RuneSelf {
			switch {
			case c == '"':
				buf = append(buf, '\\', '"')
			case c == '\\':
				buf = append(buf, '\\', '\\')
			case c == '\b':
				buf = append(buf, '\\', 'b')
			case c == '\t':
				buf = append(buf, '\\', 't')
			case c == '\n':
				buf = append(buf, '\\', 'n')
			case c == '\f':
				buf = append(buf, '\\', 'f')
			case c == '\r':
				buf = append(buf, '\\', 'r')
			case c < 0x20:
				buf = append(buf, '\\', 'u', '0', '0', hexDigits[c>>4], hexDigits[c&0xF])
			default:
				buf = append(buf, c)
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 || IsNoncharacter(r) {
			buf = append(buf, "�"...)
		} else {
			buf = append(buf, s[i:i+size]...)
		}
		i += size
	}
	return append(buf, '"')
}

// ValidString reports whether s can be written into a protocol JSON text
// unchanged: valid UTF-8 without noncharacters.
func ValidString(s string) bool {
	if !utf8.ValidString(s) {
		return false
	}
	for _, r := range s {
		if IsNoncharacter(r) {
			return false
		}
	}
	return true
}

// CleanString replaces invalid UTF-8 and noncharacters with U+FFFD.
func CleanString(s string) string {
	s = strings.ToValidUTF8(s, "�")
	if ValidString(s) {
		return s
	}
	var b strings.Builder
	for _, r := range s {
		if IsNoncharacter(r) {
			r = utf8.RuneError
		}
		b.WriteRune(r)
	}
	return b.String()
}
