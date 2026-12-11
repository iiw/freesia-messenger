// Check vectors.json against Go's golang.org/x/crypto (blake2b, chacha20poly1305).
// Usage: go run . VECTORS_JSON
package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"

	"golang.org/x/crypto/blake2b"
	"golang.org/x/crypto/chacha20poly1305"
)

type vectors struct {
	Derivation []struct {
		Name, Secret, BoxID, Token, Key, TokenHash, FilesSecret, Replaces, OwnerToken, OwnerTokenHash string
	}
	Padding []struct {
		Input, Padded string
	}
	Records []struct {
		Name, Secret, Nonce, JSON, Plaintext, Record string
	}
	FileMessage struct{ Data, Hash string }
	Authorship  struct {
		GroupBoxID, Purpose, Msg string
		Tags                     []struct{ Name, Secret, AuthKey, TagID, Tag string }
	}
	Frames []struct {
		Name, Header, Record, Frame string
	}
	InviteCodes      []struct{ Normalized, CodeHash string }
	PaddingInvalid   []struct{ Reason, Padded string }
	Base64urlInvalid struct {
		Valid, ValidBytes string
		Invalid           []struct{ Value, Reason string }
	}
}

func unpadOK(p []byte) bool {
	if len(p) == 0 || len(p)%256 != 0 {
		return false
	}
	i := len(p) - 1
	for i >= 0 && p[i] == 0 {
		i--
	}
	return i >= 0 && p[i] == 0x80 && len(p)-i <= 256
}

func b64x16(v string) []byte {
	b, err := base64.RawURLEncoding.Strict().DecodeString(v)
	if err != nil || len(b) != 16 {
		return nil
	}
	return b
}

func h(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

func hash(data []byte, size int, key []byte) []byte {
	d, err := blake2b.New(size, key)
	if err != nil {
		panic(err)
	}
	d.Write(data)
	return d.Sum(nil)
}

func derive(secret []byte, purpose string) []byte {
	return hash([]byte("freesia/v1/"+purpose), 32, secret)
}

func pad(b []byte) []byte {
	n := len(b) + 1
	total := (n + 255) / 256 * 256
	out := append(append([]byte{}, b...), 0x80)
	return append(out, make([]byte, total-n)...)
}

var checks int

func eq(got []byte, want, what string) {
	if hex.EncodeToString(got) != want {
		fmt.Fprintf(os.Stderr, "FAIL %s\n got  %x\n want %s\n", what, got, want)
		os.Exit(1)
	}
	checks++
}

func main() {
	raw, err := os.ReadFile(os.Args[1])
	if err != nil {
		panic(err)
	}
	// map snake_case keys onto the struct fields
	var generic any
	json.Unmarshal(raw, &generic)
	fixed, _ := json.Marshal(camel(generic))
	var v vectors
	if err := json.Unmarshal(fixed, &v); err != nil {
		panic(err)
	}
	for _, d := range v.Derivation {
		s := h(d.Secret)
		if d.BoxID != "" {
			eq(derive(s, "id"), d.BoxID, d.Name+" id")
			eq(derive(s, "token"), d.Token, d.Name+" token")
			eq(derive(s, "key"), d.Key, d.Name+" key")
			eq(hash(derive(s, "token"), 32, nil), d.TokenHash, d.Name+" token hash")
		}
		if d.FilesSecret != "" {
			eq(derive(s, "files"), d.FilesSecret, d.Name+" files")
		}
		if d.Replaces != "" {
			eq(derive(s, "replaces"), d.Replaces, d.Name+" replaces")
		}
		if d.OwnerToken != "" {
			eq(derive(s, "token"), d.OwnerToken, "owner token")
			eq(hash(h(d.OwnerToken), 32, nil), d.OwnerTokenHash, "owner token hash")
		}
	}
	for _, p := range v.Padding {
		eq(pad(h(p.Input)), p.Padded, "pad")
	}
	for _, r := range v.Records {
		s := h(r.Secret)
		aead, err := chacha20poly1305.NewX(derive(s, "key"))
		if err != nil {
			panic(err)
		}
		ad := append([]byte{1}, derive(s, "id")...)
		nonce := h(r.Nonce)
		pt := h(r.Plaintext)
		if r.JSON != "" {
			eq(pad([]byte(r.JSON)), r.Plaintext, r.Name+" padded")
		}
		rec := append(append([]byte{1}, nonce...), aead.Seal(nil, nonce, pt, ad)...)
		eq(rec, r.Record, r.Name)
		back, err := aead.Open(nil, rec[1:25], rec[25:], ad)
		if err != nil || !bytes.Equal(back, pt) {
			panic("open " + r.Name)
		}
		checks++
		bad := append([]byte{}, rec...)
		bad[30] ^= 0x40
		if _, err := aead.Open(nil, bad[1:25], bad[25:], ad); err == nil {
			panic("modified record accepted")
		}
		checks++
	}
	eq(hash(h(v.FileMessage.Data), 32, nil), v.FileMessage.Hash, "file hash")
	a := v.Authorship
	if "auth/"+base64.RawURLEncoding.EncodeToString(h(a.GroupBoxID)) != a.Purpose {
		panic("purpose")
	}
	for _, t := range a.Tags {
		ak := derive(h(t.Secret), a.Purpose)
		eq(ak, t.AuthKey, t.Name+" auth_key")
		var m struct {
			From string `json:"from"`
		}
		if err := json.Unmarshal([]byte(a.Msg), &m); err != nil {
			panic(err)
		}
		eq(derive(ak, "tag/"+m.From)[:8], t.TagID, t.Name+" tag_id")
		eq(hash([]byte(a.Msg), 16, ak), t.Tag, t.Name+" tag")
	}
	for _, f := range v.Frames {
		hb := []byte(f.Header)
		frame := binary.BigEndian.AppendUint16(nil, uint16(len(hb)))
		frame = append(append(frame, hb...), h(f.Record)...)
		eq(frame, f.Frame, f.Name)
	}
	for _, ic := range v.InviteCodes {
		eq(hash([]byte(ic.Normalized), 32, nil), ic.CodeHash, "invite code hash")
	}
	for _, pv := range v.PaddingInvalid {
		if unpadOK(h(pv.Padded)) {
			panic("accepted bad padding: " + pv.Reason)
		}
		checks++
	}
	for _, p := range v.Padding {
		if !unpadOK(h(p.Padded)) {
			panic("rejected good padding")
		}
		checks++
	}
	eq(b64x16(v.Base64urlInvalid.Valid), v.Base64urlInvalid.ValidBytes, "b64 valid")
	for _, x := range v.Base64urlInvalid.Invalid {
		if b64x16(x.Value) != nil {
			panic("accepted bad base64url: " + x.Reason)
		}
		checks++
	}
	fmt.Printf("Go x/crypto: %d checks passed\n", checks)
}

// camel turns snake_case keys into CamelCase so encoding/json can match them.
func camel(x any) any {
	switch t := x.(type) {
	case map[string]any:
		m := map[string]any{}
		for k, v := range t {
			out := []rune{}
			up := true
			for _, r := range k {
				if r == '_' {
					up = true
					continue
				}
				if up && r >= 'a' && r <= 'z' {
					r -= 32
				}
				up = false
				out = append(out, r)
			}
			key := string(out)
			switch key {
			case "BoxId":
				key = "BoxID"
			case "TagId":
				key = "TagID"
			case "GroupBoxId":
				key = "GroupBoxID"
			case "Json":
				key = "JSON"
			}
			m[key] = camel(v)
		}
		return m
	case []any:
		for i := range t {
			t[i] = camel(t[i])
		}
		return t
	}
	return x
}
