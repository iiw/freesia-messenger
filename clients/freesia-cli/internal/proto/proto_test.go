package proto

import (
	"bytes"
	"strings"
	"testing"
)

func TestAddress(t *testing.T) {
	good := []string{
		"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR",
		"wss://example.org:8443/a-b.c_d~e",
		"wss://192.0.2.1/abc",
		"wss://[2001:db8::1]:443/abc",
		"ws://127.0.0.1:8080/abc",
		"ws://[::1]:8080/abc",
		"ws://localhost:1/abc",
	}
	for _, s := range good {
		if !ValidAddress(s) {
			t.Errorf("rejected %s", s)
		}
	}
	bad := []string{
		"https://example.org/abc", "wss://Example.org/abc", "wss://example.org/", "wss://example.org",
		"wss://example.org/abc?x=1", "wss://example.org/abc#f", "wss://example.org/abc/def",
		"wss://user@example.org/abc", "wss://example.org:0443/abc", "wss://example.org:/abc",
		"wss://[2001:DB8::1]/abc", "wss://[2001:db8:0::1]/abc", "ws://example.org/abc",
		"ws://192.0.2.1/abc", "wss://192.0.2.01/abc", "WSS://example.org/abc", "wss://exa mple.org/abc",
		"wss://example.org:65536/abc",
	}
	for _, s := range bad {
		if ValidAddress(s) {
			t.Errorf("accepted %s", s)
		}
	}
	if !SameServer("wss://example.org:443/abc", "wss://example.org/abc") {
		t.Error("port 443 not ignored")
	}
	if SameServer("wss://example.org:8443/abc", "wss://example.org/abc") {
		t.Error("different ports equal")
	}
}

func TestKeys(t *testing.T) {
	texts := []string{
		`{"freesia":1,"kind":"account","server":"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR","secret":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-Pw"}`,
		`{"freesia":1,"kind":"chat","server":"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR","secret":"QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8"}`,
		`{"freesia":1,"kind":"group","server":"wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR","secret":"YGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6e3x9fn8","title":"Family"}`,
	}
	for _, s := range texts {
		k, err := ParseKey([]byte(s))
		if err != nil {
			t.Fatalf("%s: %v", s, err)
		}
		if string(k.Encode()) != s {
			t.Errorf("re-encode: %s", k.Encode())
		}
	}
	if _, err := ParseKey([]byte(`{"freesia":1,"kind":"future","server":"wss://example.org/abc","secret":"QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8"}`)); err != ErrNewerKey {
		t.Errorf("unknown kind: %v", err)
	}
	for _, s := range []string{
		`{"freesia":2,"kind":"chat","server":"wss://example.org/abc","secret":"QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8"}`,
		`{"freesia":1,"kind":"chat","server":"wss://example.org/abc","secret":"QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8","secret":"QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8"}`,
		`{"freesia":1,"kind":"chat","server":"wss://example.org/abc?q","secret":"QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8"}`,
		`{"freesia":1,"kind":"chat","server":"wss://example.org/abc","secret":"QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8="}`,
		`{"freesia":1,"kind":"group","server":"wss://example.org/abc","secret":"QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8"}`,
		`{"freesia":1,"kind":"account","server":"wss://example.org/abc","secret":"QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8"}`,
	} {
		if _, err := ParseKey([]byte(s)); err == nil {
			t.Errorf("accepted %s", s)
		}
	}
}

func TestBlobCarriesUnknown(t *testing.T) {
	in := `{"v":1,"rev":7,"name":"A","invite":"x","chats":[` +
		`{"secret":"QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8","server":"wss://example.org/abc","me":"ICEiIyQlJicoKSorLC0uLw","title":"B","kind":"direct","via":"carrier-pigeon","created":1,"gen":2,"future":{"x":[1,2]}},` +
		`{"secret":"YGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6e3x9fn8","kind":"channel","whatever":true},` +
		`{"broken":1},` +
		`7],"later":"keep"}`
	b, err := ParseBlob([]byte(in))
	if err != nil {
		t.Fatal(err)
	}
	if len(b.Entries()) != 1 {
		t.Fatalf("usable entries: %d", len(b.Entries()))
	}
	e := b.Entries()[0]
	e.Left = true
	out := string(b.Encode())
	for _, want := range []string{`"via":"carrier-pigeon"`, `"future":{"x":[1,2]}`, `"left":true`, `"kind":"channel","whatever":true`, `{"broken":1}`, `,7]`, `"later":"keep"`} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %s in %s", want, out)
		}
	}
	if _, err := ParseBlob([]byte(`{"v":2,"rev":1,"name":"A","invite":"x","chats":[]}`)); err == nil {
		t.Error("blob v 2 accepted")
	}
	if en := b.Find(b.Chats[1].Secret); en == nil || en.Usable {
		t.Error("unknown kind entry")
	}
}

func TestMessages(t *testing.T) {
	id := bytes.Repeat([]byte{1}, 16)
	from := bytes.Repeat([]byte{2}, 16)
	m, err := ParseMessage(HelloJSON(id, 5, from, "Al\"ice"))
	if err != nil || !m.Valid || m.Name != "Al\"ice" {
		t.Fatalf("hello: %v", err)
	}
	m, err = ParseMessage([]byte(`{"id":"AQEBAQEBAQEBAQEBAQEBAQ","ts":1,"from":"AgICAgICAgICAgICAgICAg","type":"poll","quiet":true}`))
	if err != nil || m.Valid || !m.Quiet {
		t.Fatalf("unknown type: %v %v", err, m)
	}
	m, err = ParseMessage([]byte(`{"id":"AQEBAQEBAQEBAQEBAQEBAQ","ts":1,"from":"AgICAgICAgICAgICAgICAg","type":"text"}`))
	if err != nil || m.Valid {
		t.Fatalf("invalid text taken as valid")
	}
	if _, err := ParseMessage([]byte(`{"id":"AQEBAQEBAQEBAQEBAQEBAQ","ts":-1,"from":"AgICAgICAgICAgICAgICAg","type":"text","text":"x"}`)); err == nil {
		t.Fatal("negative ts accepted")
	}
	f := &FileMeta{File: id, Name: "a", Mime: "", Size: 5, First: 3, Last: 9, Skip: []uint64{4, 8}, Hash: make([]byte, 32)}
	m, err = ParseMessage(FileJSON(id, 1, from, f))
	if err != nil || !m.Valid {
		t.Fatalf("file: %v", err)
	}
	for _, bad := range []*FileMeta{
		{File: id, Size: 5, First: 9, Last: 3, Skip: []uint64{}, Hash: make([]byte, 32)},
		{File: id, Size: 5, First: 3, Last: 9, Skip: []uint64{3}, Hash: make([]byte, 32)},
		{File: id, Size: 5, First: 3, Last: 9, Skip: []uint64{9}, Hash: make([]byte, 32)},
		{File: id, Size: 5, First: 3, Last: 9, Skip: []uint64{5, 5}, Hash: make([]byte, 32)},
		{File: id, Size: 0, First: 3, Last: 9, Skip: []uint64{}, Hash: make([]byte, 32)},
		{File: id, Size: 1, First: 0, Last: 0, Skip: []uint64{}, Hash: make([]byte, 32)},
	} {
		m, err := ParseMessage(FileJSON(id, 1, from, bad))
		if err != nil || m.Valid {
			t.Errorf("invalid file message accepted: %+v", bad)
		}
	}
}
