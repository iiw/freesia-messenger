package push

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"math/big"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestIsPublic(t *testing.T) {
	for addr, want := range map[string]bool{
		"8.8.8.8": true, "2a00:1450:4001::1": true,
		"127.0.0.1": false, "10.1.2.3": false, "192.168.1.1": false, "172.16.0.1": false,
		"169.254.1.1": false, "100.64.0.1": false, "0.0.0.0": false, "::1": false, "fe80::1": false,
		"fc00::1": false, "::ffff:127.0.0.1": false, "224.0.0.1": false, "2001:db8::1": false,
	} {
		if got := IsPublic(netip.MustParseAddr(addr)); got != want {
			t.Errorf("%s: %v", addr, got)
		}
	}
}

func TestAcceptable(t *testing.T) {
	priv, _, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	s, err := New(nil, Options{Enabled: true, PrivateKey: priv, Hosts: []string{"fcm.googleapis.com", "*.push.apple.com"}},
		slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	for ep, want := range map[string]bool{
		"https://fcm.googleapis.com/fcm/send/abc":                   true,
		"https://web.push.apple.com/QAbc":                           true,
		"https://push.apple.com/x":                                  false,
		"http://fcm.googleapis.com/x":                               false,
		"https://fcm.googleapis.com:8443/x":                         false,
		"https://user@fcm.googleapis.com/x":                         false,
		"https://evil.example/fcm.googleapis.com":                   false,
		"https://fcm.googleapis.com.evil.example/x":                 false,
		"https://fcm.googleapis.com/" + strings.Repeat("a", 2100):   false,
		"https://" + strings.Repeat("a.", 119) + "push.apple.com/x": true, // 252 characters
		"https://" + strings.Repeat("a.", 120) + "push.apple.com/x": false,
	} {
		if got := s.Acceptable(ep); got != want {
			t.Errorf("%s: %v", ep, got)
		}
	}
}

// TestOrigin checks the aud of the VAPID token: an origin has no default
// port (RFC 6454), and Acceptable lets an explicit :443 through.
func TestOrigin(t *testing.T) {
	for ep, want := range map[string]string{
		"https://fcm.googleapis.com/fcm/send/a":     "https://fcm.googleapis.com",
		"https://fcm.googleapis.com:443/fcm/send/a": "https://fcm.googleapis.com",
		"https://WEB.push.apple.com/x":              "https://web.push.apple.com",
	} {
		u, err := url.Parse(ep)
		if err != nil {
			t.Fatal(err)
		}
		if got := origin(u); got != want {
			t.Errorf("%s: %s, want %s", ep, got, want)
		}
	}
}

func TestVAPID(t *testing.T) {
	priv, pub, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	s, err := New(nil, Options{Enabled: true, PrivateKey: priv, Subject: "mailto:op@example.org"}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	if s.PublicKey() != pub {
		t.Fatal("public key differs")
	}
	tok, err := s.jwt("https://fcm.googleapis.com")
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		t.Fatal("not a JWT")
	}
	var claims map[string]any
	raw, _ := base64.RawURLEncoding.DecodeString(parts[1])
	json.Unmarshal(raw, &claims)
	if claims["aud"] != "https://fcm.googleapis.com" || claims["sub"] != "mailto:op@example.org" {
		t.Fatalf("claims: %v", claims)
	}
	pubRaw, _ := base64.RawURLEncoding.DecodeString(pub)
	pk, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), pubRaw)
	if err != nil {
		t.Fatal(err)
	}
	sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	r, ss := new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])
	if len(sig) != 64 || !ecdsa.Verify(pk, digest[:], r, ss) {
		t.Fatal("bad signature")
	}
}

// TestQueue checks that jobs run on at most workers goroutines and that a
// full queue drops jobs instead of growing.
func TestQueue(t *testing.T) {
	s, err := New(nil, Options{}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	release := make(chan struct{})
	started := make(chan struct{}, workers+1)
	block := func() { started <- struct{}{}; <-release }
	enqueue := func(n int) bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		for range n {
			if !s.enqueueLocked(block) {
				return false
			}
		}
		return true
	}
	if !enqueue(maxQueue) {
		t.Fatal("a job was dropped before the queue was full")
	}
	for range workers {
		<-started
	}
	if !enqueue(workers) {
		t.Fatal("a job was dropped after the workers took theirs")
	}
	if enqueue(1) {
		t.Fatal("a job was queued beyond maxQueue")
	}
	s.mu.Lock()
	running := s.running
	s.mu.Unlock()
	if running != workers {
		t.Fatalf("%d workers, want %d", running, workers)
	}
	close(release)
	for range maxQueue {
		<-started
	}
	for i := 0; ; i++ {
		s.mu.Lock()
		r := s.running
		s.mu.Unlock()
		if r == 0 {
			break
		}
		if i == 1000 {
			t.Fatalf("%d workers left with an empty queue", r)
		}
		time.Sleep(time.Millisecond)
	}
}

// TestDelay checks the gap between pushes to one endpoint: a push inside
// it is delayed, not dropped, a burst inside it becomes one push, a
// device online when the push is due gets none, and force skips the gap.
func TestDelay(t *testing.T) {
	priv, _, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	s, err := New(nil, Options{Enabled: true, PrivateKey: priv, Hosts: []string{"fcm.googleapis.com"}},
		slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	s.gap = 200 * time.Millisecond
	sent := make(chan string, 10)
	s.deliver = func(endpoint, _ string) { sent <- endpoint }
	const ep = "https://fcm.googleapis.com/fcm/send/a"
	count := func(within time.Duration) int {
		n := 0
		deadline := time.After(within)
		for {
			select {
			case <-sent:
				n++
			case <-deadline:
				return n
			}
		}
	}

	s.send(ep, false, nil)
	if n := count(50 * time.Millisecond); n != 1 {
		t.Fatalf("first push: %d sent", n)
	}
	for range 3 {
		s.send(ep, false, nil) // a burst inside the gap
	}
	if n := count(100 * time.Millisecond); n != 0 {
		t.Fatalf("inside the gap: %d sent", n)
	}
	if n := count(400 * time.Millisecond); n != 1 {
		t.Fatalf("after the gap: %d sent, want one for the burst", n)
	}

	var online atomic.Bool
	s.send(ep, false, nil)
	s.send(ep, false, func(string) bool { return online.Load() }) // inside the gap: delayed
	online.Store(true)                                            // the device connected before it was due
	if n := count(500 * time.Millisecond); n != 1 {
		t.Fatalf("online when due: %d sent, want only the first", n)
	}

	for range 2 {
		s.send(ep, true, nil) // after a missed Pong
		if n := count(50 * time.Millisecond); n != 1 {
			t.Fatalf("forced: %d sent", n)
		}
	}
	s.mu.Lock()
	left := len(s.delayed)
	s.mu.Unlock()
	if left != 0 {
		t.Fatalf("%d delayed pushes left", left)
	}
}

// TestCachesAreBounded: what is kept per push service or endpoint stays
// bounded, whatever names the endpoints of a wildcard host carry.
func TestCachesAreBounded(t *testing.T) {
	priv, _, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	s, err := New(nil, Options{Enabled: true, PrivateKey: priv, Hosts: []string{"*.push.apple.com"}}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	s.deliver = func(string, string) {}
	for i := range 3 * maxServices {
		service := fmt.Sprintf("https://s%d.push.apple.com", i)
		if _, err := s.jwt(service); err != nil {
			t.Fatal(err)
		}
		s.noteStatus(service, 500)
	}
	for i := range maxEndpoints + 5000 {
		s.send(fmt.Sprintf("https://s%d.push.apple.com/x", i%100), false, nil)
		s.send(fmt.Sprintf("https://web.push.apple.com/e%d", i), false, nil)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.jwts) > maxServices || len(s.refused) > maxServices || len(s.lastSent) > maxEndpoints+1 {
		t.Errorf("kept %d tokens, %d refusals, %d endpoints", len(s.jwts), len(s.refused), len(s.lastSent))
	}
	if len(s.jwts) == 0 || len(s.lastSent) == 0 {
		t.Error("nothing kept at all")
	}
}
