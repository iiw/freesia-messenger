// Package proto defines the JSON objects of the Freesia protocol: keys,
// the account blob, messages, group records, file parts, invite codes
// and server addresses, with strict parsing and canonical writing.
package proto

import (
	"errors"
	"net/netip"
	"strconv"
	"strings"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
)

// ErrAddress is returned for a server address that breaks the rules.
var ErrAddress = errors.New("invalid server address")

// Address is a parsed server address.
type Address struct {
	Scheme string // "wss", or "ws" for a loopback server in tests
	Host   string // as written (brackets kept for IPv6)
	Port   string // empty if absent
	Path   string // the secret path, with its leading "/"
}

func pathChar(c byte) bool {
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
		c == '-' || c == '.' || c == '_' || c == '~'
}

// ParseAddress checks a server address against the draft's section
// "Server Address". The scheme ws is accepted only for a loopback host.
func ParseAddress(s string) (*Address, error) {
	var a Address
	switch {
	case strings.HasPrefix(s, "wss://"):
		a.Scheme, s = "wss", s[6:]
	case strings.HasPrefix(s, "ws://"):
		a.Scheme, s = "ws", s[5:]
	default:
		return nil, ErrAddress
	}
	slash := strings.IndexByte(s, '/')
	if slash < 0 {
		return nil, ErrAddress
	}
	authority, path := s[:slash], s[slash:]
	if len(path) < 2 {
		return nil, ErrAddress
	}
	for i := 1; i < len(path); i++ {
		if !pathChar(path[i]) {
			return nil, ErrAddress
		}
	}
	a.Path = path
	var hostPort string
	if strings.HasPrefix(authority, "[") {
		end := strings.IndexByte(authority, ']')
		if end < 0 {
			return nil, ErrAddress
		}
		a.Host = authority[:end+1]
		hostPort = authority[end+1:]
		ip, err := netip.ParseAddr(authority[1:end])
		if err != nil || !ip.Is6() || ip.Zone() != "" {
			return nil, ErrAddress
		}
		if ip.String() != authority[1:end] { // RFC 5952 text form
			return nil, ErrAddress
		}
	} else {
		colon := strings.IndexByte(authority, ':')
		if colon >= 0 {
			a.Host, hostPort = authority[:colon], authority[colon:]
		} else {
			a.Host = authority
		}
		if !validHost(a.Host) {
			return nil, ErrAddress
		}
	}
	if hostPort != "" {
		if hostPort[0] != ':' {
			return nil, ErrAddress
		}
		p := hostPort[1:]
		if p == "" || (len(p) > 1 && p[0] == '0') {
			return nil, ErrAddress
		}
		for i := 0; i < len(p); i++ {
			if p[i] < '0' || p[i] > '9' {
				return nil, ErrAddress
			}
		}
		n, err := strconv.Atoi(p)
		if err != nil || n < 1 || n > 65535 {
			return nil, ErrAddress
		}
		a.Port = p
	}
	if a.Scheme == "ws" && !a.Loopback() {
		return nil, ErrAddress
	}
	return &a, nil
}

func validHost(h string) bool {
	if h == "" || len(h) > 253 {
		return false
	}
	allDigitsDots := true
	for i := 0; i < len(h); i++ {
		c := h[i]
		if !(c >= '0' && c <= '9') && c != '.' {
			allDigitsDots = false
		}
	}
	if allDigitsDots {
		ip, err := netip.ParseAddr(h)
		return err == nil && ip.Is4() && ip.String() == h
	}
	for label := range strings.SplitSeq(h, ".") {
		if label == "" || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for i := 0; i < len(label); i++ {
			c := label[i]
			if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
				return false
			}
		}
	}
	return true
}

// Loopback reports whether the host is a loopback address.
func (a *Address) Loopback() bool {
	h := strings.Trim(a.Host, "[]")
	if h == "localhost" {
		return true
	}
	ip, err := netip.ParseAddr(h)
	return err == nil && ip.IsLoopback()
}

// ValidAddress reports whether s is a valid server address.
func ValidAddress(s string) bool {
	_, err := ParseAddress(s)
	return err == nil
}

// SameServer reports whether two addresses denote the same server: they
// are equal as strings after a port of 443 is removed.
func SameServer(a, b string) bool { return canonicalServer(a) == canonicalServer(b) }

func canonicalServer(s string) string {
	a, err := ParseAddress(s)
	if err != nil {
		return s
	}
	if a.Port == "443" {
		return a.Scheme + "://" + a.Host + a.Path
	}
	return s
}

// ServerKey returns a canonical form of an address, for use as a map key.
func ServerKey(s string) string { return canonicalServer(s) }

// --- Invite codes ---

const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// NormalizeInvite normalises an invite code as the draft's section
// "Invite Codes and Quotas" describes. It reports false if the result is
// not exactly 20 characters of the alphabet.
func NormalizeInvite(s string) (string, bool) {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		case '-', ' ', '\t', '\r', '\n':
			continue
		}
		if c >= 'a' && c <= 'z' {
			c -= 'a' - 'A'
		}
		switch c {
		case 'O':
			c = '0'
		case 'I', 'L':
			c = '1'
		}
		b.WriteByte(c)
	}
	n := b.String()
	if len(n) != 20 {
		return "", false
	}
	for i := 0; i < len(n); i++ {
		if strings.IndexByte(crockford, n[i]) < 0 {
			return "", false
		}
	}
	return n, true
}

// DisplayInvite returns the displayed form of a normalised code: groups
// of five characters separated by hyphens.
func DisplayInvite(normalized string) string {
	var parts []string
	for i := 0; i < len(normalized); i += 5 {
		end := min(i+5, len(normalized))
		parts = append(parts, normalized[i:end])
	}
	return strings.Join(parts, "-")
}

// InviteHash is H(normalised code, 32, "").
func InviteHash(normalized string) []byte { return fcrypto.H([]byte(normalized), 32, nil) }
