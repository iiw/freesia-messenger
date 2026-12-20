package ijson

import (
	"strings"
	"testing"
)

func TestParseValid(t *testing.T) {
	for _, s := range []string{
		`{}`, `[]`, `{"a":1}`, ` {"a" : [1, 2.5, -3e+2, true, false, null, "x"]} `,
		`{"s":"é😀\n\"\\\/"}`, `"plain"`, `0`, `{"a":{"a":{"a":1}}}`,
		`{"a":"é😀"}`,
	} {
		if _, err := Parse([]byte(s)); err != nil {
			t.Errorf("rejected %s: %v", s, err)
		}
	}
}

func TestParseInvalid(t *testing.T) {
	for _, s := range []string{
		``, `{`, `{"a":1,}`, `{"a":1}x`, `{"a":1,"a":2}`, `{"a":"\ud800"}`, `{"a":"\udc00"}`,
		`{"a":"\ud800A"}`, `{"a":"﷐"}`, `{"a":"￿"}`, `{"a":"🿾"}`,
		"{\"a\":\"\xef\xb7\x90\"}", "{\"a\":\"\xef\xbf\xbe\"}", "\xef\xbb\xbf{}", "{\"a\":\"\xff\"}",
		"{\"a\":\"\xed\xa0\x80\"}", "{\"a\":\"\x01\"}", `{"a":01}`, `{"a":1.}`, `{"a":+1}`,
		`{"a":'x'}`, `{a:1}`, `{"a":tru}`, `{"a":"\x"}`, `{"a":"\u12"}`,
	} {
		if _, err := Parse([]byte(s)); err == nil {
			t.Errorf("accepted %q", s)
		}
	}
}

func TestDepth(t *testing.T) {
	ok := strings.Repeat("[", 32) + strings.Repeat("]", 32)
	if _, err := Parse([]byte(ok)); err != nil {
		t.Errorf("depth 32 rejected: %v", err)
	}
	bad := strings.Repeat("[", 33) + strings.Repeat("]", 33)
	if _, err := Parse([]byte(bad)); err == nil {
		t.Error("depth 33 accepted")
	}
	objs := `{"a":` + strings.Repeat(`{"a":`, 32) + `1` + strings.Repeat("}", 33)
	if _, err := Parse([]byte(objs)); err == nil {
		t.Error("object depth 33 accepted")
	}
}

func TestInt(t *testing.T) {
	cases := map[string]bool{
		"0": true, "1": true, "9007199254740991": true, "9007199254740992": false,
		"-1": false, "1.0": false, "1e3": false, "18446744073709551616": false,
	}
	for s, want := range cases {
		v, err := Parse([]byte(s))
		if err != nil {
			t.Fatalf("%s: %v", s, err)
		}
		if _, ok := v.AsInt(); ok != want {
			t.Errorf("AsInt(%s) = %v, want %v", s, ok, want)
		}
	}
}

func TestWriter(t *testing.T) {
	o := Obj().Set("t", S("a\"b\\c\n\x01<>& é")).Set("n", N(5)).Set("b", True()).Set("x", Arr())
	want := `{"t":"a\"b\\c\n\u0001<>&` + " " + `é","n":5,"b":true,"x":[]}`
	if got := o.String(); got != want {
		t.Errorf("got %s\nwant %s", got, want)
	}
	// Round trip.
	v, err := Parse(o.Encode())
	if err != nil || v.String() != want {
		t.Errorf("round trip: %v", err)
	}
	if got := S("a\xffb﷐").String(); got != "\"a�b�\"" {
		t.Errorf("invalid string written as %q", got)
	}
}
