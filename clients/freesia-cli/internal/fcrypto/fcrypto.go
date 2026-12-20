// Package fcrypto holds the cryptographic building blocks of Freesia:
// BLAKE2b, derivation, padding, records and authorship tags.
package fcrypto

import (
	"crypto/rand"
	"crypto/subtle"
	"errors"

	"golang.org/x/crypto/blake2b"
	"golang.org/x/crypto/chacha20poly1305"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
)

// MaxRecord is max_record: the largest record, 1048576 bytes.
const MaxRecord = 1048576

// MinRecord is the shortest record: marker, nonce and tag.
const MinRecord = 41

// H is BLAKE2b with a digest length of outlen bytes and the given key
// (empty for an unkeyed hash).
func H(data []byte, outlen int, key []byte) []byte {
	h, err := blake2b.New(outlen, key)
	if err != nil {
		panic("fcrypto: bad BLAKE2b parameters: " + err.Error())
	}
	h.Write(data)
	return h.Sum(nil)
}

// Derive is derive(secret, purpose) = H("freesia/v1/" || purpose, 32, secret).
func Derive(secret []byte, purpose string) [32]byte {
	var out [32]byte
	copy(out[:], H([]byte("freesia/v1/"+purpose), 32, secret))
	return out
}

// Keys are the values derived from a box secret.
type Keys struct {
	ID    [32]byte // box_id
	Token [32]byte // access token
	Key   [32]byte // encryption key
}

// BoxKeys derives box_id, token and key from a box secret.
func BoxKeys(secret []byte) Keys {
	return Keys{
		ID:    Derive(secret, "id"),
		Token: Derive(secret, "token"),
		Key:   Derive(secret, "key"),
	}
}

// FilesSecret is derive(chat secret, "files").
func FilesSecret(chatSecret []byte) [32]byte { return Derive(chatSecret, "files") }

// Replaces is derive(S, "replaces").
func Replaces(chatSecret []byte) [32]byte { return Derive(chatSecret, "replaces") }

// OwnerToken is derive(owner secret, "token").
func OwnerToken(ownerSecret []byte) [32]byte { return Derive(ownerSecret, "token") }

// TokenHash is H(token, 32, "").
func TokenHash(token []byte) [32]byte {
	var out [32]byte
	copy(out[:], H(token, 32, nil))
	return out
}

// Random returns n random bytes from the system's secure generator.
func Random(n int) []byte {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic("fcrypto: random generator failed: " + err.Error())
	}
	return b
}

// Equal compares two byte strings in constant time (for equal lengths).
func Equal(a, b []byte) bool { return subtle.ConstantTimeCompare(a, b) == 1 }

// --- Padding ---

// Pad appends 0x80 and zero bytes up to the smallest multiple of 256
// greater than len(x).
func Pad(x []byte) []byte {
	n := (len(x)/256 + 1) * 256
	out := make([]byte, n)
	copy(out, x)
	out[len(x)] = 0x80
	return out
}

// ErrPadding is returned for a padded text that fails unpad.
var ErrPadding = errors.New("invalid padding")

// Unpad reverses Pad. It fails unless len(p) is a positive multiple of
// 256 and the last non-zero byte is 0x80 within the last 256 bytes.
func Unpad(p []byte) ([]byte, error) {
	if len(p) == 0 || len(p)%256 != 0 {
		return nil, ErrPadding
	}
	for i := len(p) - 1; i >= len(p)-256; i-- {
		switch p[i] {
		case 0x00:
			continue
		case 0x80:
			return p[:i], nil
		default:
			return nil, ErrPadding
		}
	}
	return nil, ErrPadding
}

// --- Records ---

// ErrRecord is returned for a record that must be discarded.
var ErrRecord = errors.New("record does not open")

// SealNonce builds a record with the given nonce; only the test vectors
// use a fixed nonce.
func SealNonce(k Keys, nonce, plaintext []byte) []byte {
	aead, err := chacha20poly1305.NewX(k.Key[:])
	if err != nil {
		panic(err)
	}
	ad := append([]byte{0x01}, k.ID[:]...)
	out := make([]byte, 0, 1+24+len(plaintext)+16)
	out = append(out, 0x01)
	out = append(out, nonce...)
	return aead.Seal(out, nonce, plaintext, ad)
}

// Seal builds a record with a fresh random nonce.
func Seal(k Keys, plaintext []byte) []byte { return SealNonce(k, Random(24), plaintext) }

// Open checks and decrypts a record read from the box of k.
func Open(k Keys, record []byte) ([]byte, error) {
	if len(record) < MinRecord || record[0] != 0x01 {
		return nil, ErrRecord
	}
	aead, err := chacha20poly1305.NewX(k.Key[:])
	if err != nil {
		panic(err)
	}
	ad := append([]byte{0x01}, k.ID[:]...)
	pt, err := aead.Open(nil, record[1:25], record[25:], ad)
	if err != nil {
		return nil, ErrRecord
	}
	return pt, nil
}

// --- Authorship tags ---

// AuthKey is derive(S, "auth/" || b64u(G)) for a group messages box G.
func AuthKey(secret []byte, group [32]byte) [32]byte {
	return Derive(secret, "auth/"+ijson.B64(group[:]))
}

// TagID is derive(auth_key, "tag/" || b64u(F))[0:8].
func TagID(authKey [32]byte, from []byte) [8]byte {
	d := Derive(authKey[:], "tag/"+ijson.B64(from))
	var out [8]byte
	copy(out[:], d[:8])
	return out
}

// Tag is H(M, 16, auth_key).
func Tag(authKey [32]byte, msg []byte) [16]byte {
	var out [16]byte
	copy(out[:], H(msg, 16, authKey[:]))
	return out
}

// CheckTag compares a tag with the expected one in constant time.
func CheckTag(authKey [32]byte, msg, tag []byte) bool {
	want := Tag(authKey, msg)
	return Equal(want[:], tag)
}
