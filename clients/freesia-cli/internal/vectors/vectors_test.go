// Package vectors checks this client against spec/test-vectors.json.
package vectors

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// The vector file is test data written by the project, so encoding/json
// is fine here.
type vectorFile struct {
	Derivation []map[string]string `json:"derivation"`
	Padding    []struct {
		Input  string `json:"input"`
		Padded string `json:"padded"`
	} `json:"padding"`
	Records []struct {
		Name      string `json:"name"`
		Secret    string `json:"secret"`
		Nonce     string `json:"nonce"`
		JSON      string `json:"json"`
		Plaintext string `json:"plaintext"`
		Record    string `json:"record"`
		RecordLen int    `json:"record_length"`
		FileID    string `json:"file_id"`
		Part      uint32 `json:"part"`
		Data      string `json:"data"`
	} `json:"records"`
	Replies struct {
		Reply    string `json:"reply"`
		Quote    string `json:"quote"`
		Reaction string `json:"reaction"`
		Valid    []struct {
			JSON   string `json:"json"`
			Reason string `json:"reason"`
		} `json:"valid"`
		Invalid []struct {
			JSON   string `json:"json"`
			Reason string `json:"reason"`
		} `json:"invalid"`
	} `json:"replies"`
	FileMessage struct {
		JSON string `json:"json"`
		Data string `json:"data"`
		Hash string `json:"hash"`
	} `json:"file_message"`
	Authorship struct {
		GroupBoxID string `json:"group_box_id"`
		Purpose    string `json:"purpose"`
		TagPurpose string `json:"tag_purpose"`
		Msg        string `json:"msg"`
		Tags       []struct {
			Name      string `json:"name"`
			Secret    string `json:"secret"`
			AuthKey   string `json:"auth_key"`
			TagID     string `json:"tag_id"`
			TagIDB64u string `json:"tag_id_b64u"`
			Tag       string `json:"tag"`
			TagB64u   string `json:"tag_b64u"`
		} `json:"tags"`
	} `json:"authorship"`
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
	PaddingInvalid []struct {
		Reason string `json:"reason"`
		Padded string `json:"padded"`
	} `json:"padding_invalid"`
	Base64Invalid struct {
		FieldLength int    `json:"field_length"`
		Valid       string `json:"valid"`
		ValidBytes  string `json:"valid_bytes"`
		Invalid     []struct {
			Value  string `json:"value"`
			Reason string `json:"reason"`
		} `json:"invalid"`
	} `json:"base64url_invalid"`
}

func load(t *testing.T) *vectorFile {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "spec", "test-vectors.json"))
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var v vectorFile
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	return &v
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func eqHex(t *testing.T, what string, got []byte, want string) {
	t.Helper()
	if hex.EncodeToString(got) != want {
		t.Errorf("%s:\n got %x\nwant %s", what, got, want)
	}
}

func TestDerivation(t *testing.T) {
	v := load(t)
	if len(v.Derivation) == 0 {
		t.Fatal("no derivation vectors")
	}
	for _, d := range v.Derivation {
		secret := unhex(t, d["secret"])
		if d["name"] == "owner secret" {
			tok := fcrypto.OwnerToken(secret)
			eqHex(t, "owner token", tok[:], d["owner_token"])
			h := fcrypto.TokenHash(tok[:])
			eqHex(t, "owner token hash", h[:], d["owner_token_hash"])
			continue
		}
		k := fcrypto.BoxKeys(secret)
		eqHex(t, d["name"]+" box_id", k.ID[:], d["box_id"])
		eqHex(t, d["name"]+" token", k.Token[:], d["token"])
		eqHex(t, d["name"]+" key", k.Key[:], d["key"])
		th := fcrypto.TokenHash(k.Token[:])
		eqHex(t, d["name"]+" token hash", th[:], d["token_hash"])
		if fs, ok := d["files_secret"]; ok {
			f := fcrypto.FilesSecret(secret)
			eqHex(t, "files secret", f[:], fs)
		}
		if r, ok := d["replaces"]; ok {
			got := fcrypto.Replaces(secret)
			eqHex(t, "replaces", got[:], r)
		}
	}
}

func TestPadding(t *testing.T) {
	v := load(t)
	for _, p := range v.Padding {
		in := unhex(t, p.Input)
		padded := fcrypto.Pad(in)
		eqHex(t, "pad", padded, p.Padded)
		back, err := fcrypto.Unpad(padded)
		if err != nil || !bytes.Equal(back, in) {
			t.Errorf("unpad of %d bytes failed: %v", len(in), err)
		}
	}
	if len(v.PaddingInvalid) != 4 {
		t.Fatalf("expected 4 invalid padding vectors, got %d", len(v.PaddingInvalid))
	}
	for _, p := range v.PaddingInvalid {
		if _, err := fcrypto.Unpad(unhex(t, p.Padded)); err == nil {
			t.Errorf("unpad accepted invalid input: %s", p.Reason)
		}
	}
	if _, err := fcrypto.Unpad(nil); err == nil {
		t.Error("unpad accepted empty input")
	}
}

func TestRecords(t *testing.T) {
	v := load(t)
	for _, r := range v.Records {
		k := fcrypto.BoxKeys(unhex(t, r.Secret))
		pt := unhex(t, r.Plaintext)
		rec := fcrypto.SealNonce(k, unhex(t, r.Nonce), pt)
		eqHex(t, r.Name+" record", rec, r.Record)
		if len(rec) != r.RecordLen {
			t.Errorf("%s: length %d, want %d", r.Name, len(rec), r.RecordLen)
		}
		opened, err := fcrypto.Open(k, unhex(t, r.Record))
		if err != nil || !bytes.Equal(opened, pt) {
			t.Errorf("%s: open failed: %v", r.Name, err)
		}
		// A changed byte, another box or another first byte fail.
		bad := unhex(t, r.Record)
		bad[len(bad)-1] ^= 1
		if _, err := fcrypto.Open(k, bad); err == nil {
			t.Errorf("%s: modified record opened", r.Name)
		}
		other := fcrypto.BoxKeys(make([]byte, 32))
		if _, err := fcrypto.Open(other, unhex(t, r.Record)); err == nil {
			t.Errorf("%s: record opened in another box", r.Name)
		}
		bad = unhex(t, r.Record)
		bad[0] = 0x02
		if _, err := fcrypto.Open(k, bad); err == nil {
			t.Errorf("%s: record with first byte 0x02 opened", r.Name)
		}

		switch r.Name {
		case "direct chat text message":
			if !bytes.Equal(fcrypto.Pad([]byte(r.JSON)), pt) {
				t.Errorf("plaintext is not pad(json)")
			}
			m, err := proto.ParseMessage([]byte(r.JSON))
			if err != nil || !m.Valid || m.Type != proto.TypeText {
				t.Fatalf("parse message: %v", err)
			}
			again := proto.TextJSON(m.ID, m.TS, m.From, m.Body)
			if string(again) != r.JSON {
				t.Errorf("text message writer:\n got %s\nwant %s", again, r.JSON)
			}
		case "file part 0 in the direct chat files box":
			got := proto.FilePart(unhex(t, r.FileID), r.Part, unhex(t, r.Data))
			eqHex(t, "file part plaintext", got, r.Plaintext)
			id, n, data, ok := proto.ParseFilePart(got)
			if !ok || n != r.Part || hex.EncodeToString(id) != r.FileID || hex.EncodeToString(data) != r.Data {
				t.Errorf("file part parse")
			}
		case "placeholder record in the direct chat files box":
			if len(pt) != 0 {
				t.Errorf("placeholder plaintext not empty")
			}
			if _, _, _, ok := proto.ParseFilePart(pt); ok {
				t.Errorf("placeholder taken for a part")
			}
		case "account blob":
			b, err := proto.ParseBlob([]byte(r.JSON))
			if err != nil {
				t.Fatalf("parse blob: %v", err)
			}
			if len(b.Entries()) != 3 {
				t.Errorf("blob entries: %d", len(b.Entries()))
			}
			if got := b.Encode(); string(got) != r.JSON {
				t.Errorf("blob writer:\n got %s\nwant %s", got, r.JSON)
			}
		case "group text message with authorship tags":
			g, err := proto.ParseGroupRecord([]byte(r.JSON))
			if err != nil {
				t.Fatalf("parse group record: %v", err)
			}
			if string(g.Msg.Text) != v.Authorship.Msg {
				t.Errorf("group msg text differs")
			}
		}
	}
}

func TestFileMessage(t *testing.T) {
	v := load(t)
	data := unhex(t, v.FileMessage.Data)
	eqHex(t, "file hash", fcrypto.H(data, 32, nil), v.FileMessage.Hash)
	m, err := proto.ParseMessage([]byte(v.FileMessage.JSON))
	if err != nil || !m.Valid || m.File == nil {
		t.Fatalf("parse file message: %v", err)
	}
	if m.File.Size != 18 || m.File.First != 2 || m.File.Last != 2 || len(m.File.Skip) != 0 || proto.Parts(m.File.Size) != 1 {
		t.Errorf("file message members: %+v", m.File)
	}
	again := proto.FileJSON(m.ID, m.TS, m.From, m.File)
	if string(again) != v.FileMessage.JSON {
		t.Errorf("file message writer:\n got %s\nwant %s", again, v.FileMessage.JSON)
	}
}

func TestAuthorship(t *testing.T) {
	v := load(t)
	a := v.Authorship
	var g [32]byte
	copy(g[:], unhex(t, a.GroupBoxID))
	if "auth/"+ijson.B64(g[:]) != a.Purpose {
		t.Errorf("auth purpose")
	}
	m, err := proto.ParseMessage([]byte(a.Msg))
	if err != nil {
		t.Fatal(err)
	}
	if "tag/"+ijson.B64(m.From) != a.TagPurpose {
		t.Errorf("tag purpose")
	}
	var tags []proto.TagEntry
	for _, tv := range a.Tags {
		ak := fcrypto.AuthKey(unhex(t, tv.Secret), g)
		eqHex(t, tv.Name+" auth_key", ak[:], tv.AuthKey)
		id := fcrypto.TagID(ak, m.From)
		eqHex(t, tv.Name+" tag_id", id[:], tv.TagID)
		if ijson.B64(id[:]) != tv.TagIDB64u {
			t.Errorf("tag_id b64u")
		}
		tag := fcrypto.Tag(ak, []byte(a.Msg))
		eqHex(t, tv.Name+" tag", tag[:], tv.Tag)
		if ijson.B64(tag[:]) != tv.TagB64u {
			t.Errorf("tag b64u")
		}
		if !fcrypto.CheckTag(ak, []byte(a.Msg), tag[:]) {
			t.Errorf("check tag")
		}
		if fcrypto.CheckTag(ak, []byte(a.Msg+" "), tag[:]) {
			t.Errorf("tag accepted for another text")
		}
		tags = append(tags, proto.TagEntry{ID: id[:], Tag: tag[:]})
	}
	// The record JSON of the group message.
	for _, r := range v.Records {
		if r.Name != "group text message with authorship tags" {
			continue
		}
		got := proto.GroupRecordJSON([]byte(a.Msg), tags)
		if string(got) != r.JSON {
			t.Errorf("group record writer:\n got %s\nwant %s", got, r.JSON)
		}
		gr, err := proto.ParseGroupRecord(got)
		if err != nil {
			t.Fatal(err)
		}
		for _, te := range tags {
			tag, ok, valid := gr.LookupTag(te.ID)
			if !ok || !valid || !bytes.Equal(tag, te.Tag) {
				t.Errorf("lookup tag")
			}
		}
	}
}

func TestFrame(t *testing.T) {
	v := load(t)
	for _, f := range v.Frames {
		k := fcrypto.BoxKeys(unhex(t, "404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f"))
		h := wire.RequestHeader("put", true, 1, wire.BoxMembers(k.ID, k.Token))
		// the vector is the frame of a client of version 1
		if !strings.Contains(f.Header, `"v":1,`) || len(f.Header) != f.HeaderLength {
			t.Fatalf("header of the vector: %s", f.Header)
		}
		if want := strings.Replace(f.Header, `"v":1,`, `"v":2,`, 1); string(h) != want {
			t.Errorf("header:\n got %s\nwant %s", h, want)
		}
		frame := wire.EncodeBinary([]byte(f.Header), unhex(t, f.Record))
		eqHex(t, "frame", frame, f.Frame)
		hv, rec, err := wire.DecodeBinary(frame)
		if err != nil || hv.String() != f.Header || hex.EncodeToString(rec) != f.Record {
			t.Errorf("decode frame: %v", err)
		}
	}
	for _, bad := range [][]byte{{}, {0, 1}, {0, 0, '{'}, {0, 5, '{', '}'}, {0, 2, '[', ']'}} {
		if _, _, err := wire.DecodeBinary(bad); err == nil {
			t.Errorf("malformed frame %x accepted", bad)
		}
	}
}

func TestInviteCodes(t *testing.T) {
	v := load(t)
	for _, c := range v.InviteCodes {
		n, ok := proto.NormalizeInvite(c.Entered)
		if !ok || n != c.Normalized {
			t.Errorf("normalize %q: %q %v", c.Entered, n, ok)
		}
		eqHex(t, "code hash", proto.InviteHash(n), c.CodeHash)
	}
	for _, bad := range []string{"", "K7M2Q-9XWTR-4HD8N-PB3V", "K7M2Q-9XWTR-4HD8N-PB3VFX", "K7M2Q-9XWTR-4HD8N-PB3VU", "K7M2Q_9XWTR-4HD8N-PB3VF"} {
		if _, ok := proto.NormalizeInvite(bad); ok {
			t.Errorf("invalid code %q accepted", bad)
		}
	}
	if proto.DisplayInvite("K7M2Q9XWTR4HD8NPB3VF") != "K7M2Q-9XWTR-4HD8N-PB3VF" {
		t.Errorf("display form")
	}
}

func TestBase64Invalid(t *testing.T) {
	v := load(t)
	b := v.Base64Invalid
	got, err := ijson.DecodeB64(b.Valid, b.FieldLength)
	if err != nil {
		t.Fatalf("valid value rejected: %v", err)
	}
	eqHex(t, "valid bytes", got, b.ValidBytes)
	if len(b.Invalid) != 6 {
		t.Fatalf("expected 6 invalid values")
	}
	for _, iv := range b.Invalid {
		if _, err := ijson.DecodeB64(iv.Value, b.FieldLength); err == nil {
			t.Errorf("accepted %q (%s)", iv.Value, iv.Reason)
		}
	}
	for _, extra := range []string{"ICEiIyQlJicoKSorLC0uLw\n", "\nICEiIyQlJicoKSorLC0uLw", "ICEiIyQlJicoKSorLC0uLw\r"} {
		if _, err := ijson.DecodeB64(extra, 16); err == nil {
			t.Errorf("accepted %q", extra)
		}
	}
}

// Each message of the conversation in the draft's appendix is written
// from the one before it, byte for byte.
func TestReplies(t *testing.T) {
	v := load(t)
	parse := func(text string) *proto.Message {
		m, err := proto.ParseMessage([]byte(text))
		if err != nil {
			t.Fatalf("%s: %v", text, err)
		}
		return m
	}
	hello := parse(v.Records[0].JSON)
	reply, quote, reaction := parse(v.Replies.Reply), parse(v.Replies.Quote), parse(v.Replies.Reaction)
	for _, c := range []struct {
		got  []byte
		want string
	}{
		{proto.ReplyJSON(reply.ID, reply.TS, reply.From, reply.Body, hello.Copy()), v.Replies.Reply},
		{proto.QuoteJSON(quote.ID, quote.TS, quote.From, quote.Body, reply.Copy(), quote.Fragment), v.Replies.Quote},
		{proto.ReactionJSON(reaction.ID, reaction.TS, reaction.From, reaction.Body, reaction.On, quote.Copy()), v.Replies.Reaction},
	} {
		if string(c.got) != c.want {
			t.Errorf("wrote:\n got %s\nwant %s", c.got, c.want)
		}
	}
	if reply.Original.Sum != hello.Sum || quote.Original.Sum != reply.Sum || reaction.Original.Sum != quote.Sum {
		t.Error("a copy does not lead to its original")
	}
	if quote.Fragment != "Shall I buy bread?" || reaction.Body != "👍" || !reaction.On {
		t.Errorf("read %q, %q, %v", quote.Fragment, reaction.Body, reaction.On)
	}
	if len(v.Replies.Valid) < 8 || len(v.Replies.Invalid) < 20 {
		t.Fatalf("%d valid and %d invalid messages", len(v.Replies.Valid), len(v.Replies.Invalid))
	}
	for _, x := range v.Replies.Valid {
		if m := parse(x.JSON); !m.Valid || m.Original == nil {
			t.Errorf("refused: %s", x.Reason)
		}
	}
	for _, x := range v.Replies.Invalid {
		if m := parse(x.JSON); m.Valid || m.Original != nil {
			t.Errorf("taken: %s", x.Reason)
		}
	}
}
