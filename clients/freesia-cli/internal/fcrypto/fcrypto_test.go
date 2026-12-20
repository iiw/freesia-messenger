package fcrypto

import (
	"bytes"
	"encoding/hex"
	"testing"

	"golang.org/x/crypto/chacha20poly1305"
)

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// The AEAD records use, against the cipher's own specification
// (draft-irtf-cfrg-xchacha-03, appendix A.3.1): the first block of the
// ciphertext and the tag, as tools/vectors/make_vectors.py checks them.
func TestXChaCha20Poly1305Vector(t *testing.T) {
	pt := unhex(t, "4c616469657320616e642047656e746c656d656e206f662074686520636c6173"+
		"73206f66202739393a204966204920636f756c64206f6666657220796f75206f"+
		"6e6c79206f6e652074697020666f7220746865206675747572652c2073756e73"+
		"637265656e20776f756c642062652069742e")
	ad := unhex(t, "50515253c0c1c2c3c4c5c6c7")
	key := unhex(t, "808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f")
	nonce := unhex(t, "404142434445464748494a4b4c4d4e4f5051525354555657")
	aead, err := chacha20poly1305.NewX(key)
	if err != nil {
		t.Fatal(err)
	}
	ct := aead.Seal(nil, nonce, pt, ad)
	if got := hex.EncodeToString(ct[:16]); got != "bd6d179d3e83d43b9576579493c0e939" {
		t.Errorf("first block %s", got)
	}
	if got := hex.EncodeToString(ct[len(ct)-16:]); got != "c0875924c1c7987947deafd8780acf49" {
		t.Errorf("tag %s", got)
	}
	back, err := aead.Open(nil, nonce, ct, ad)
	if err != nil || !bytes.Equal(back, pt) {
		t.Fatalf("open: %v", err)
	}
	ct[0] ^= 1
	if _, err := aead.Open(nil, nonce, ct, ad); err == nil {
		t.Error("a changed byte opened")
	}
}
