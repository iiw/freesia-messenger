package platform

import (
	"crypto/rand"
	"encoding/binary"
	"time"

	"golang.org/x/crypto/blake2b"
)

// Hash32 is unkeyed BLAKE2b with a 32-byte digest: H(data, 32, "").
func Hash32(data []byte) []byte {
	h := blake2b.Sum256(data)
	return h[:]
}

// MaxInt is the largest integer of the protocol, 2^53-1 (draft, section
// "Data Encoding"): numbers on the wire and quotas stay within it.
const MaxInt = 1<<53 - 1

// NowMS is the current time in milliseconds since the Unix epoch.
func NowMS() int64 { return time.Now().UnixMilli() }

// RandomGeneration returns a random integer from 1 to MaxInt.
func RandomGeneration() int64 {
	var b [8]byte
	for {
		rand.Read(b[:])
		if g := int64(binary.BigEndian.Uint64(b[:]) & MaxInt); g != 0 {
			return g
		}
	}
}
