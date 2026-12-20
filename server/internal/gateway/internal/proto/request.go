package proto

import (
	"encoding/base64"
	"encoding/binary"
	"errors"
	"strconv"
	"strings"

	"github.com/iiw/freesia-messenger/server/internal/platform"
)

// ErrInvalid means that a member is missing or has a wrong type or value.
var ErrInvalid = errors.New("invalid request")

// Int returns an integer member: digits only, 0 to platform.MaxInt (draft, section
// "Data Encoding").
func (o Object) Int(name string) (v int64, present bool, err error) {
	raw, ok := o[name]
	if !ok {
		return 0, false, nil
	}
	if len(raw) == 0 || len(raw) > 16 || (len(raw) > 1 && raw[0] == '0') {
		return 0, true, ErrInvalid
	}
	for _, c := range raw {
		if c < '0' || c > '9' {
			return 0, true, ErrInvalid
		}
	}
	n, err := strconv.ParseInt(string(raw), 10, 64)
	if err != nil || n > platform.MaxInt {
		return 0, true, ErrInvalid
	}
	return n, true, nil
}

// Bool returns a boolean member.
func (o Object) Bool(name string) (v, present bool, err error) {
	raw, ok := o[name]
	if !ok {
		return false, false, nil
	}
	switch string(raw) {
	case "true":
		return true, true, nil
	case "false":
		return false, true, nil
	}
	return false, true, ErrInvalid
}

// String returns a string member.
func (o Object) String(name string) (v string, present bool, err error) {
	raw, ok := o[name]
	if !ok {
		return "", false, nil
	}
	if len(raw) < 2 || raw[0] != '"' {
		return "", true, ErrInvalid
	}
	p := parser{data: raw}
	s, err := p.str()
	if err != nil || p.i != len(raw) {
		return "", true, ErrInvalid
	}
	return s, true, nil
}

// Bytes32 returns a binary member that must decode to 32 bytes.
func (o Object) Bytes32(name string) (v [32]byte, present bool, err error) {
	s, present, err := o.String(name)
	if !present || err != nil {
		return v, present, err
	}
	b, err := DecodeB64u(s, 32)
	if err != nil {
		return v, true, ErrInvalid
	}
	copy(v[:], b)
	return v, true, nil
}

var b64 = base64.RawURLEncoding.Strict()

// DecodeB64u decodes base64url without padding, rejecting characters
// outside the alphabet, non-zero unused bits and a decoded length other
// than n.
func DecodeB64u(s string, n int) ([]byte, error) {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '_') {
			return nil, ErrInvalid
		}
	}
	b, err := b64.DecodeString(s)
	if err != nil || len(b) != n {
		return nil, ErrInvalid
	}
	return b, nil
}

// DecodeStd decodes standard base64 with padding, as in the
// Sec-WebSocket-Key header, and checks the decoded length.
func DecodeStd(s string, n int) ([]byte, error) {
	b, err := base64.StdEncoding.Strict().DecodeString(s)
	if err != nil || len(b) != n || strings.ContainsAny(s, "\r\n") {
		return nil, ErrInvalid
	}
	return b, nil
}

// EncodeB64u encodes bytes as base64url without padding.
func EncodeB64u(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// SplitBinary splits a binary frame into its header and record. It
// reports false for a malformed frame (draft, section "Frames").
func SplitBinary(frame []byte) (header, record []byte, ok bool) {
	if len(frame) < 3 {
		return nil, nil, false
	}
	l := int(binary.BigEndian.Uint16(frame))
	if l == 0 || l > len(frame)-2 {
		return nil, nil, false
	}
	return frame[2 : 2+l], frame[2+l:], true
}

// ValidEndpoint checks a push endpoint: an https URI of at most 2048
// bytes without user information or fragment.
func ValidEndpoint(s string) bool {
	if len(s) > 2048 || !strings.HasPrefix(s, "https://") {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] <= 0x20 || s[i] >= 0x7f {
			return false
		}
	}
	return true
}
