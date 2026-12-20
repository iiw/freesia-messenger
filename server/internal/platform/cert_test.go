package platform

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// The log names the fault that keeps clients out, the certificate in use,
// and, once a day, a certificate that nobody renews.
func TestCertWatch(t *testing.T) {
	var log bytes.Buffer
	var cert *tls.Certificate
	var err error
	w := &certWatch{
		get: func() (*tls.Certificate, error) { return cert, err },
		log: slog.New(slog.NewTextHandler(&log, nil)),
	}
	// said runs a check and returns what it wrote.
	said := func(now time.Time) string {
		log.Reset()
		w.check(now)
		return log.String()
	}
	load := func(serial int64, until time.Time) *tls.Certificate {
		c, k := selfSigned(t, serial, until)
		pair, err := tls.X509KeyPair(c, k)
		if err != nil {
			t.Fatal(err)
		}
		return &pair
	}
	now := time.Now()

	err = errors.New("port 80 is closed")
	if s := said(now); !strings.Contains(s, "level=ERROR") || !strings.Contains(s, "port 80 is closed") {
		t.Errorf("no certificate: %q", s)
	}
	cert, err = load(1, now.Add(90*24*time.Hour)), nil
	if s := said(now); !strings.Contains(s, "level=INFO") || !strings.Contains(s, "valid_until") {
		t.Errorf("a certificate: %q", s)
	}
	if s := said(now.Add(time.Hour)); s != "" {
		t.Errorf("nothing new: %q", s)
	}
	if s := said(now.Add(70 * 24 * time.Hour)); s != "" {
		t.Errorf("20 of 90 days left: %q", s)
	}
	if s := said(now.Add(80 * 24 * time.Hour)); !strings.Contains(s, "level=WARN") {
		t.Errorf("10 of 90 days left: %q", s)
	}
	if s := said(now.Add(80*24*time.Hour + time.Hour)); s != "" {
		t.Errorf("warned twice in a day: %q", s)
	}
	if s := said(now.Add(90*24*time.Hour - time.Hour)); !strings.Contains(s, "level=WARN") {
		t.Errorf("the last hour: %q", s)
	}
	// told at once, not a day after the last warning
	if s := said(now.Add(90*24*time.Hour + 2*time.Hour)); !strings.Contains(s, "level=ERROR") || !strings.Contains(s, "expired") {
		t.Errorf("expired: %q", s)
	}
	err = errors.New("permission denied")
	if s := said(now); !strings.Contains(s, "level=ERROR") || !strings.Contains(s, "old certificate") {
		t.Errorf("unreadable files: %q", s)
	}
	cert, err = load(2, now.Add(90*24*time.Hour+time.Minute)), nil
	if s := said(now); !strings.Contains(s, "level=INFO") {
		t.Errorf("a renewed certificate: %q", s)
	}
}

// Files that can no longer be read keep the old certificate, and the
// reason is kept for the log: also when they cannot even be found, as
// after a renewal into a directory the server may not enter.
func TestCertReloaderKeepsTheReason(t *testing.T) {
	cf, kf := writeCert(t, t.TempDir(), 1, time.Now().Add(-time.Hour))
	r := &certReloader{cert: cf, key: kf}
	if _, err := r.read(); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(kf, kf+".new"); err != nil {
		t.Fatal(err)
	}
	r.checked = time.Time{}
	for range 2 { // the second within 10 s of the first
		if c, err := r.read(); c == nil || err == nil {
			t.Errorf("a missing key: certificate %v, error %v", c != nil, err)
		}
	}
	if c, err := r.get(nil); c == nil || err != nil {
		t.Errorf("handshakes: certificate %v, error %v", c != nil, err)
	}
	if err := os.Rename(kf+".new", kf); err != nil {
		t.Fatal(err)
	}
	r.checked = time.Time{}
	if c, err := r.read(); c == nil || err != nil {
		t.Errorf("the files are back: certificate %v, error %v", c != nil, err)
	}
}

// One address cannot fill the server with connections that never ask for
// a WebSocket, and a closed connection makes room for the next.
func TestConnectionsOfOneAddress(t *testing.T) {
	cf, kf := writeCert(t, t.TempDir(), 1, time.Now().Add(-time.Hour))
	old := pendingPerAddr
	pendingPerAddr = 4
	t.Cleanup(func() { pendingPerAddr = old })
	cfg := &Config{TLSMode: "files", CertFile: cf, KeyFile: kf, Listen: freeAddr(t)}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	var mu sync.Mutex
	var taken []net.Conn
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ws" {
			io.WriteString(w, "freesia")
			return
		}
		// as the gateway's WebSocket library does
		c, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		io.WriteString(c, "HTTP/1.1 101 Switching Protocols\r\n\r\n")
		mu.Lock()
		taken = append(taken, c)
		mu.Unlock()
	})
	defer func() {
		mu.Lock()
		for _, c := range taken {
			c.Close()
		}
		mu.Unlock()
	}()
	go func() { done <- Serve(ctx, cfg, nil, h, slog.New(slog.DiscardHandler)) }()
	defer func() { cancel(); <-done }()
	dial := func() (*tls.Conn, error) {
		return tls.DialWithDialer(&net.Dialer{Timeout: 5 * time.Second}, "tcp", cfg.Listen, &tls.Config{InsecureSkipVerify: true})
	}
	// await dials until it works: the server starts, or notices a close.
	await := func() *tls.Conn {
		t.Helper()
		for range 250 {
			if c, err := dial(); err == nil {
				return c
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal("no connection")
		return nil
	}
	conns := []*tls.Conn{await(), await(), await(), await()}
	if c, err := dial(); err == nil {
		c.Close()
		t.Error("a fifth connection with a limit of 4")
	}
	conns[0].Close()
	conns[0] = await()
	// a connection that becomes a WebSocket counts no more (review 12:
	// how many WebSockets an address has is not limited)
	for _, c := range conns {
		io.WriteString(c, "GET /ws HTTP/1.1\r\nHost: x\r\n\r\n")
		buf := make([]byte, 12)
		if _, err := io.ReadFull(c, buf); err != nil || string(buf) != "HTTP/1.1 101" {
			t.Fatalf("upgrade: %q %v", buf, err)
		}
	}
	more := []*tls.Conn{await(), await(), await(), await()}
	for _, c := range append(conns, more...) {
		c.Close()
	}
}
