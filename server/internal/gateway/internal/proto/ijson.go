// Package proto is the wire format of the Freesia protocol: it parses and
// checks requests and writes the server's frames.
package proto

import (
	"errors"
	"unicode/utf8"
)

// ErrJSON means that a text is not a valid I-JSON message as the protocol
// draft (section "Data Encoding") defines it.
var ErrJSON = errors.New("invalid JSON")

const maxDepth = 32

// Object is a JSON object: member names and their raw JSON values.
type Object map[string][]byte

// ParseObject checks that data is one valid I-JSON text holding an object
// and returns its top-level members. It rejects invalid UTF-8, a byte
// order mark, duplicate member names, unpaired surrogates and
// noncharacters (escaped or not), and nesting deeper than 32 levels.
func ParseObject(data []byte) (Object, error) {
	p := parser{data: data}
	p.ws()
	if p.i >= len(p.data) || p.data[p.i] != '{' {
		return nil, ErrJSON
	}
	obj := Object{}
	if err := p.object(1, obj); err != nil {
		return nil, err
	}
	p.ws()
	if p.i != len(p.data) {
		return nil, ErrJSON
	}
	return obj, nil
}

type parser struct {
	data []byte
	i    int
}

func (p *parser) ws() {
	for p.i < len(p.data) {
		switch p.data[p.i] {
		case ' ', '\t', '\n', '\r':
			p.i++
		default:
			return
		}
	}
}

func (p *parser) value(depth int) error {
	p.ws()
	if p.i >= len(p.data) {
		return ErrJSON
	}
	switch c := p.data[p.i]; {
	case c == '{':
		return p.object(depth+1, nil)
	case c == '[':
		return p.array(depth + 1)
	case c == '"':
		_, err := p.str()
		return err
	case c == '-' || c >= '0' && c <= '9':
		return p.number()
	default:
		for _, lit := range []string{"true", "false", "null"} {
			if len(p.data)-p.i >= len(lit) && string(p.data[p.i:p.i+len(lit)]) == lit {
				p.i += len(lit)
				return nil
			}
		}
		return ErrJSON
	}
}

// object parses an object at p.i; when top is not nil it records the raw
// members.
func (p *parser) object(depth int, top Object) error {
	if depth > maxDepth {
		return ErrJSON
	}
	p.i++ // '{'
	seen := map[string]bool{}
	p.ws()
	if p.i < len(p.data) && p.data[p.i] == '}' {
		p.i++
		return nil
	}
	for {
		p.ws()
		if p.i >= len(p.data) || p.data[p.i] != '"' {
			return ErrJSON
		}
		name, err := p.str()
		if err != nil {
			return err
		}
		if seen[name] {
			return ErrJSON
		}
		seen[name] = true
		p.ws()
		if p.i >= len(p.data) || p.data[p.i] != ':' {
			return ErrJSON
		}
		p.i++
		p.ws()
		start := p.i
		if err := p.value(depth); err != nil {
			return err
		}
		if top != nil {
			top[name] = p.data[start:p.i]
		}
		p.ws()
		if p.i >= len(p.data) {
			return ErrJSON
		}
		switch p.data[p.i] {
		case ',':
			p.i++
		case '}':
			p.i++
			return nil
		default:
			return ErrJSON
		}
	}
}

func (p *parser) array(depth int) error {
	if depth > maxDepth {
		return ErrJSON
	}
	p.i++ // '['
	p.ws()
	if p.i < len(p.data) && p.data[p.i] == ']' {
		p.i++
		return nil
	}
	for {
		if err := p.value(depth); err != nil {
			return err
		}
		p.ws()
		if p.i >= len(p.data) {
			return ErrJSON
		}
		switch p.data[p.i] {
		case ',':
			p.i++
		case ']':
			p.i++
			return nil
		default:
			return ErrJSON
		}
	}
}

func (p *parser) number() error {
	start := p.i
	if p.data[p.i] == '-' {
		p.i++
	}
	digits := func() int {
		n := 0
		for p.i < len(p.data) && p.data[p.i] >= '0' && p.data[p.i] <= '9' {
			p.i++
			n++
		}
		return n
	}
	if p.i < len(p.data) && p.data[p.i] == '0' {
		p.i++
	} else if digits() == 0 {
		return ErrJSON
	}
	if p.i < len(p.data) && p.data[p.i] == '.' {
		p.i++
		if digits() == 0 {
			return ErrJSON
		}
	}
	if p.i < len(p.data) && (p.data[p.i] == 'e' || p.data[p.i] == 'E') {
		p.i++
		if p.i < len(p.data) && (p.data[p.i] == '+' || p.data[p.i] == '-') {
			p.i++
		}
		if digits() == 0 {
			return ErrJSON
		}
	}
	if p.i == start {
		return ErrJSON
	}
	return nil
}

func noncharacter(r rune) bool {
	return r >= 0xFDD0 && r <= 0xFDEF || r&0xFFFE == 0xFFFE
}

func hex4(b []byte) (rune, bool) {
	if len(b) < 4 {
		return 0, false
	}
	var r rune
	for _, c := range b[:4] {
		r <<= 4
		switch {
		case c >= '0' && c <= '9':
			r |= rune(c - '0')
		case c >= 'a' && c <= 'f':
			r |= rune(c-'a') + 10
		case c >= 'A' && c <= 'F':
			r |= rune(c-'A') + 10
		default:
			return 0, false
		}
	}
	return r, true
}

// str parses a string at p.i and returns its value.
func (p *parser) str() (string, error) {
	p.i++ // '"'
	var out []byte
	for {
		if p.i >= len(p.data) {
			return "", ErrJSON
		}
		c := p.data[p.i]
		switch {
		case c == '"':
			p.i++
			return string(out), nil
		case c < 0x20:
			return "", ErrJSON
		case c == '\\':
			if p.i+1 >= len(p.data) {
				return "", ErrJSON
			}
			e := p.data[p.i+1]
			p.i += 2
			switch e {
			case '"', '\\', '/':
				out = append(out, e)
			case 'b':
				out = append(out, '\b')
			case 'f':
				out = append(out, '\f')
			case 'n':
				out = append(out, '\n')
			case 'r':
				out = append(out, '\r')
			case 't':
				out = append(out, '\t')
			case 'u':
				r, ok := hex4(p.data[p.i:])
				if !ok {
					return "", ErrJSON
				}
				p.i += 4
				if r >= 0xD800 && r <= 0xDBFF {
					if p.i+1 >= len(p.data) || p.data[p.i] != '\\' || p.data[p.i+1] != 'u' {
						return "", ErrJSON
					}
					lo, ok := hex4(p.data[p.i+2:])
					if !ok || lo < 0xDC00 || lo > 0xDFFF {
						return "", ErrJSON
					}
					p.i += 6
					r = 0x10000 + (r-0xD800)<<10 + (lo - 0xDC00)
				} else if r >= 0xDC00 && r <= 0xDFFF {
					return "", ErrJSON
				}
				if noncharacter(r) {
					return "", ErrJSON
				}
				out = utf8.AppendRune(out, r)
			default:
				return "", ErrJSON
			}
		case c < 0x80:
			out = append(out, c)
			p.i++
		default:
			r, size := utf8.DecodeRune(p.data[p.i:])
			if r == utf8.RuneError && size <= 1 || noncharacter(r) {
				return "", ErrJSON
			}
			out = append(out, p.data[p.i:p.i+size]...)
			p.i += size
		}
	}
}
