package proto

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"

	"github.com/iiw/freesia-messenger/server/internal/invite"
	"github.com/iiw/freesia-messenger/server/internal/platform"
)

type vectors struct {
	Derivation []struct {
		Name      string `json:"name"`
		Token     string `json:"token"`
		TokenHash string `json:"token_hash"`
		Owner     string `json:"owner_token"`
		OwnerHash string `json:"owner_token_hash"`
	} `json:"derivation"`
	Frames []struct {
		Header       string `json:"header"`
		HeaderLength int    `json:"header_length"`
		Record       string `json:"record"`
		Frame        string `json:"frame"`
	} `json:"frames"`
	InviteCodes []struct {
		Entered    string `json:"entered"`
		Normalized string `json:"normalized"`
		CodeHash   string `json:"code_hash"`
	} `json:"invite_codes"`
	Base64 struct {
		Length  int    `json:"field_length"`
		Valid   string `json:"valid"`
		Invalid []struct {
			Value, Reason string
		} `json:"invalid"`
	} `json:"base64url_invalid"`
}

func load(t *testing.T) vectors {
	data, err := os.ReadFile("../../../../../spec/test-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func unhex(t *testing.T, s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestVectors(t *testing.T) {
	v := load(t)
	if len(v.Derivation) == 0 || len(v.Frames) == 0 || len(v.InviteCodes) == 0 || len(v.Base64.Invalid) == 0 {
		t.Fatal("vectors not loaded")
	}
	for _, d := range v.Derivation {
		if d.Owner != "" {
			d.Token, d.TokenHash = d.Owner, d.OwnerHash
		}
		if got := hex.EncodeToString(platform.Hash32(unhex(t, d.Token))); got != d.TokenHash {
			t.Errorf("%s: token hash %s", d.Name, got)
		}
	}
	for _, f := range v.Frames {
		h, rec, ok := SplitBinary(unhex(t, f.Frame))
		if !ok || string(h) != f.Header || len(h) != f.HeaderLength || hex.EncodeToString(rec) != f.Record {
			t.Fatalf("frame split")
		}
		obj, err := ParseObject(h)
		if err != nil {
			t.Fatal(err)
		}
		if b, _, err := obj.Bytes32("box"); err != nil || EncodeB64u(b[:]) != "h4uLUWDBdNK_dPHF6GoPb7v_g1EZBSf6CKF71X4VFMo" {
			t.Fatal("box")
		}
		if n, _, _ := obj.Int("v"); n != 1 {
			t.Fatal("v")
		}
	}
	for _, c := range v.InviteCodes {
		n, ok := invite.Normalize(c.Entered)
		h, _ := invite.Hash(c.Entered)
		if !ok || n != c.Normalized || hex.EncodeToString(h) != c.CodeHash {
			t.Errorf("invite %q: %q", c.Entered, n)
		}
	}
	if _, err := DecodeB64u(v.Base64.Valid, v.Base64.Length); err != nil {
		t.Error("valid base64url rejected")
	}
	for _, bad := range v.Base64.Invalid {
		if _, err := DecodeB64u(bad.Value, v.Base64.Length); err == nil {
			t.Errorf("accepted %q (%s)", bad.Value, bad.Reason)
		}
	}
}

func TestParseObject(t *testing.T) {
	good := []string{
		`{}`, ` {"a":1} `, `{"a":[1,2,{"b":null}],"c":"é😀"}`, `{"a":-1.5e3}`,
		`{"a":"ÿ"}`, "{\"a\":\"\xc3\xa9\"}",
	}
	for _, s := range good {
		if _, err := ParseObject([]byte(s)); err != nil {
			t.Errorf("rejected %s", s)
		}
	}
	deep := ""
	for i := 0; i < 31; i++ {
		deep += `{"a":`
	}
	deep += "1"
	for i := 0; i < 31; i++ {
		deep += "}"
	}
	if _, err := ParseObject([]byte(`{"x":` + deep + `}`)); err != nil {
		t.Error("rejected 32 levels")
	}
	if _, err := ParseObject([]byte(`{"x":{"y":` + deep + `}}`)); err == nil {
		t.Error("accepted 33 levels")
	}
	bad := []string{
		``, `[]`, `"a"`, `{"a":1,"a":2}`, `{"a":"\ud800"}`, `{"a":"\udc00x"}`, `{"a":"￾"}`,
		`{"a":"﷐"}`, "{\"a\":\"\xef\xbf\xbe\"}", "{\"a\":\"\xed\xa0\x80\"}", "\xef\xbb\xbf{}",
		`{"a":01}`, `{"a":1.}`, `{"a":tru}`, `{"a":1,}`, `{"a" 1}`, `{"a":"x` + "\x01" + `"}`, `{} {}`,
		"{\"a\":\"\xff\"}",
	}
	for _, s := range bad {
		if _, err := ParseObject([]byte(s)); err == nil {
			t.Errorf("accepted %q", s)
		}
	}
}

func TestInt(t *testing.T) {
	obj, err := ParseObject([]byte(`{"a":0,"b":9007199254740991,"c":9007199254740992,"d":-1,"e":1.0,"f":1e3,"g":"1"}`))
	if err != nil {
		t.Fatal(err)
	}
	for name, ok := range map[string]bool{"a": true, "b": true, "c": false, "d": false, "e": false, "f": false, "g": false} {
		if _, _, err := obj.Int(name); (err == nil) != ok {
			t.Errorf("%s: %v", name, err)
		}
	}
}
