package proto

import (
	"bytes"
	"encoding/hex"
	"math/rand"
	"strings"
	"testing"
	"time"
)

func TestHoldsFragment(t *testing.T) {
	r := rand.New(rand.NewSource(1))
	letters := func(n int) string {
		b := make([]byte, n)
		for i := range b {
			b[i] = "ab"[r.Intn(2)]
		}
		return string(b)
	}
	found := 0
	for range 20000 {
		text, f := letters(r.Intn(12)), letters(1+r.Intn(5))
		want := strings.Contains(text, f)
		if got := HoldsFragment(text, f); got != want {
			t.Fatalf("%q in %q: %v", f, text, got)
		}
		if want {
			found++
		}
	}
	if found < 1000 {
		t.Fatalf("only %d found", found)
	}
	if HoldsFragment("abc", "") || HoldsFragment("", "a") || !HoldsFragment("да, 👍", "👍") {
		t.Error("an empty fragment, or one with an emoji")
	}
}

// A writer of a quote chooses the text and the fragment. strings.Contains
// compares whole fragments wherever the 32-bit hash of a window equals
// the fragment's: here nearly everywhere, although nothing matches.
func TestHostileFragment(t *testing.T) {
	const n = 400_000
	// five bytes with the rolling hash of "aaaaa", by package strings'
	// hash of s: the sum of s[i] * prime^(len-1-i), modulo 2^32
	const prime = 16777619
	hash := func(b []byte) (h uint32) {
		for _, c := range b {
			h = h*prime + uint32(c)
		}
		return h
	}
	tail := collision(hash, []byte("aaaaaaaa"))
	if tail == nil {
		t.Fatal("no collision found")
	}
	text := strings.Repeat("a", n)
	fragment := strings.Repeat("a", n/2) + string(tail)
	start := time.Now()
	if HoldsFragment(text, fragment) {
		t.Error("found")
	}
	if d := time.Since(start); d > time.Second {
		t.Errorf("took %v", d)
	}
}

// collision looks for ASCII letters with the hash of want, by halves.
func collision(hash func([]byte) uint32, want []byte) []byte {
	target := hash(want)
	n := len(want)
	var shift uint32 = 1
	for range n / 2 {
		shift *= 16777619
	}
	r := rand.New(rand.NewSource(1))
	half := func() []byte {
		b := make([]byte, n/2)
		for i := range b {
			b[i] = byte('b' + r.Intn(25))
		}
		return b
	}
	right := map[uint32][]byte{}
	for range 200_000 {
		b := half()
		right[hash(b)] = b
	}
	for range 2_000_000 {
		l := half()
		if b := right[target-hash(l)*shift]; b != nil {
			return append(l, b...)
		}
	}
	return nil
}

// A text cut for showing is compared and copied whole.
func TestCopyIsWhole(t *testing.T) {
	id, from := bytes.Repeat([]byte{1}, 16), bytes.Repeat([]byte{2}, 16)
	long := strings.Repeat("é", MaxText) + "the end"
	parse := func(b []byte) *Message {
		m, err := ParseMessage(b)
		if err != nil || !m.Valid {
			t.Fatalf("%v %s", err, b[:80])
		}
		return m
	}
	m := parse(TextJSON(id, 5, from, long))
	other := parse(TextJSON(id, 5, from, long+"!"))
	if m.Body == long || m.Body != other.Body || m.Sum == other.Sum {
		t.Error("texts that differ past the cut have the same sum")
	}
	if c := m.Copy(); c.Text != long || c.Sum != m.Sum {
		t.Error("the copy is cut")
	}
	q := parse(QuoteJSON(id, 6, from, "yes", m.Copy(), "the end"))
	if q.Original.Sum != m.Sum || q.Original.Text != m.Body || q.Fragment != "the end" {
		t.Error("the quote's original differs")
	}
	// a copy has every member in its sum
	base := Original{From: from, TS: 5, Text: "a"}
	base.setSum()
	seen := map[Sum]bool{base.Sum: true}
	for _, o := range []Original{
		{From: id, TS: 5, Text: "a"}, {From: from, TS: 6, Text: "a"}, {From: from, TS: 5, Text: "b"},
		{From: from, TS: 5, File: true, Name: "a"}, {From: from, TS: 5, File: true, Name: "a", Size: 1},
	} {
		o.setSum()
		if seen[o.Sum] {
			t.Errorf("the sum %s twice", hex.EncodeToString(o.Sum[:4]))
		}
		seen[o.Sum] = true
	}
	for _, typ := range [][]byte{HelloJSON(id, 1, from, "Bob"), LeaveJSON(id, 1, from), ReactionJSON(id, 1, from, "👍", true, m.Copy())} {
		if parse(typ).Copy() != nil {
			t.Errorf("answerable: %s", typ[:60])
		}
	}
}

// A reaction's text has 1 to 64 bytes, not characters.
func TestReactionLength(t *testing.T) {
	m, err := ParseMessage(TextJSON(make([]byte, 16), 1, make([]byte, 16), "x"))
	if err != nil {
		t.Fatal(err)
	}
	for text, want := range map[string]bool{"": false, "x": true, strings.Repeat("é", 32): true, strings.Repeat("é", 32) + "x": false} {
		r, err := ParseMessage(ReactionJSON(make([]byte, 16), 1, make([]byte, 16), text, true, m.Copy()))
		if err != nil || r.Valid != want {
			t.Errorf("%d bytes: valid %v, %v", len(text), r != nil && r.Valid, err)
		}
	}
}
