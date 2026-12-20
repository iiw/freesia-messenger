package platform

// The TLS modes of plan 4.5: files picked up again without a restart,
// off mode serving only trusted addresses, and autocert's cache in the
// database.

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/iiw/freesia-messenger/server/internal/testdb"
	"golang.org/x/crypto/acme/autocert"
)

// selfSigned makes a certificate for chat.example.org valid until
// notAfter; it returns the certificate and its key in PEM.
func selfSigned(t *testing.T, serial int64, notAfter time.Time) (cert, key []byte) {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(serial),
		Subject:      pkix.Name{CommonName: "chat.example.org"},
		DNSNames:     []string{"chat.example.org"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     notAfter,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &k.PublicKey, k)
	if err != nil {
		t.Fatal(err)
	}
	kb, err := x509.MarshalECPrivateKey(k)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kb})
}

// writeCert writes a self-signed certificate with the given serial and
// its key, and sets their modification time.
func writeCert(t *testing.T, dir string, serial int64, mtime time.Time) (certFile, keyFile string) {
	t.Helper()
	cert, key := selfSigned(t, serial, time.Now().Add(time.Hour))
	certFile, keyFile = filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	if err := os.WriteFile(certFile, cert, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyFile, key, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{certFile, keyFile} {
		if err := os.Chtimes(f, mtime, mtime); err != nil {
			t.Fatal(err)
		}
	}
	return certFile, keyFile
}

func serialOf(t *testing.T, c *tls.Certificate) int64 {
	t.Helper()
	x, err := x509.ParseCertificate(c.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	return x.SerialNumber.Int64()
}

// In files mode renewed files are picked up without a restart, and files
// caught halfway through being replaced keep the old certificate.
func TestCertReloader(t *testing.T) {
	dir := t.TempDir()
	base := time.Now().Add(-time.Hour)
	cf, kf := writeCert(t, dir, 1, base)
	r := &certReloader{cert: cf, key: kf}
	get := func() int64 {
		t.Helper()
		r.checked = time.Time{} // as if 10 s had passed
		c, err := r.get(nil)
		if err != nil {
			t.Fatal(err)
		}
		return serialOf(t, c)
	}
	if s := get(); s != 1 {
		t.Fatalf("serial %d", s)
	}
	writeCert(t, dir, 2, base.Add(time.Minute))
	r.mu.Lock()
	r.checked = time.Now()
	r.mu.Unlock()
	if c, _ := r.get(nil); serialOf(t, c) != 1 {
		t.Error("the files were read again within 10 s")
	}
	if s := get(); s != 2 {
		t.Errorf("renewed files not picked up: serial %d", s)
	}
	if err := os.WriteFile(kf, []byte("half written"), 0o600); err != nil {
		t.Fatal(err)
	}
	os.Chtimes(kf, base.Add(2*time.Minute), base.Add(2*time.Minute))
	if s := get(); s != 2 {
		t.Errorf("a broken key replaced the certificate: serial %d", s)
	}
	if _, err := (&certReloader{cert: cf, key: kf}).get(nil); err == nil {
		t.Error("broken files at startup were accepted")
	}
}

// freeAddr returns a local address no one listens on.
func freeAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().String()
}

// serve runs Serve with cfg until the test ends and waits for its port.
func serve(t *testing.T, cfg *Config) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "freesia") })
	go func() { done <- Serve(ctx, cfg, nil, h, slog.New(slog.DiscardHandler)) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Errorf("Serve: %v", err)
		}
	})
	for i := 0; ; i++ {
		c, err := net.Dial("tcp", cfg.Listen)
		if err == nil {
			c.Close()
			return
		}
		if i == 200 {
			t.Fatalf("no listener: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestServeFiles(t *testing.T) {
	cf, kf := writeCert(t, t.TempDir(), 7, time.Now().Add(-time.Hour))
	cfg := &Config{TLSMode: "files", CertFile: cf, KeyFile: kf, Listen: freeAddr(t)}
	serve(t, cfg)
	c, err := tls.Dial("tcp", cfg.Listen, &tls.Config{InsecureSkipVerify: true, ServerName: "chat.example.org"})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	st := c.ConnectionState()
	if st.Version != tls.VersionTLS13 || st.PeerCertificates[0].SerialNumber.Int64() != 7 {
		t.Errorf("version %x, serial %v", st.Version, st.PeerCertificates[0].SerialNumber)
	}
	if _, err := tls.Dial("tcp", cfg.Listen, &tls.Config{InsecureSkipVerify: true, MaxVersion: tls.VersionTLS12}); err == nil {
		t.Error("TLS 1.2 accepted")
	}
	// missing files stop the start
	err = Serve(context.Background(), &Config{TLSMode: "files", CertFile: cf + ".x", KeyFile: kf, Listen: freeAddr(t)},
		nil, http.NotFoundHandler(), slog.New(slog.DiscardHandler))
	if err == nil {
		t.Error("started without its certificate")
	}
}

// In off mode a connection from an address that is not a trusted proxy
// is dropped before anything is read; a trusted one is served.
func TestServeOffTrustsOnlyTheProxy(t *testing.T) {
	get := func(addr string) (string, error) {
		c := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
		resp, err := c.Get("http://" + addr + "/")
		if err != nil {
			return "", err
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		return string(b), err
	}
	trusted := &Config{TLSMode: "off", Listen: freeAddr(t), TrustedProxy: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}}
	serve(t, trusted)
	if body, err := get(trusted.Listen); err != nil || body != "freesia" {
		t.Errorf("trusted proxy: %q %v", body, err)
	}
	other := &Config{TLSMode: "off", Listen: freeAddr(t), TrustedProxy: []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}}
	serve(t, other)
	body, err := get(other.Listen)
	if err == nil {
		t.Errorf("an untrusted address was served: %q", body)
	}
	c, err := net.Dial("tcp", other.Listen)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	if n, err := c.Read(make([]byte, 1)); n != 0 || !errors.Is(err, io.EOF) {
		t.Errorf("an untrusted connection read %d bytes, %v", n, err)
	}
}

// autocert's certificates are kept in the database, so a restarted
// server finds them without a new issuance.
func TestDBCache(t *testing.T) {
	url := testdb.URL(t)
	ctx := context.Background()
	pool, err := OpenDB(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	testdb.Reset(t, pool)
	if err := Migrate(ctx, pool, PlatformMigrations()); err != nil {
		t.Fatal(err)
	}
	var c autocert.Cache = dbCache{pool}
	if _, err := c.Get(ctx, "chat.example.org"); !errors.Is(err, autocert.ErrCacheMiss) {
		t.Fatalf("empty cache: %v", err)
	}
	if err := c.Put(ctx, "chat.example.org", []byte("one")); err != nil {
		t.Fatal(err)
	}
	if err := c.Put(ctx, "chat.example.org", []byte("two")); err != nil {
		t.Fatal(err)
	}
	pool.Close()

	pool, err = OpenDB(ctx, url) // a restart
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	c = dbCache{pool}
	if got, err := c.Get(ctx, "chat.example.org"); err != nil || string(got) != "two" {
		t.Errorf("after a restart: %q %v", got, err)
	}
	if err := c.Delete(ctx, "chat.example.org"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Get(ctx, "chat.example.org"); !errors.Is(err, autocert.ErrCacheMiss) {
		t.Errorf("after delete: %v", err)
	}
}

// A request that names a body and never sends it does not hold its
// connection; a connection taken over, as a WebSocket is, has no limit.
func TestUnfinishedRequestEnds(t *testing.T) {
	old := readTimeout
	readTimeout = 300 * time.Millisecond
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	t.Cleanup(func() { cancel(); <-done; readTimeout = old })
	cfg := &Config{TLSMode: "off", Listen: freeAddr(t), TrustedProxy: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}}
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/take" {
			return
		}
		c, rw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			return
		}
		defer c.Close()
		c.Write([]byte("taken\n"))
		line, err := rw.ReadString('\n')
		c.Write([]byte(line))
	})
	go func() {
		defer close(done)
		Serve(ctx, cfg, nil, h, slog.New(slog.DiscardHandler))
	}()
	connect := func() net.Conn {
		for range 100 {
			if c, err := net.Dial("tcp", cfg.Listen); err == nil {
				return c
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatal("the server does not listen")
		return nil
	}

	c := connect()
	defer c.Close()
	c.SetDeadline(time.Now().Add(5 * time.Second))
	c.Write([]byte("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\n"))
	if _, err := io.ReadAll(c); err != nil {
		t.Errorf("the connection of an unfinished request stays open: %v", err)
	}

	c = connect()
	defer c.Close()
	c.SetDeadline(time.Now().Add(5 * time.Second))
	c.Write([]byte("GET /take HTTP/1.1\r\nHost: x\r\n\r\n"))
	r := bufio.NewReader(c)
	if got, err := r.ReadString('\n'); got != "taken\n" {
		t.Fatalf("taken over: %q %v", got, err)
	}
	time.Sleep(3 * readTimeout) // past the limit of a request
	c.Write([]byte("late\n"))
	if got, err := r.ReadString('\n'); got != "late\n" {
		t.Errorf("a connection taken over ended with the request's limit: %q %v", got, err)
	}
}

// A client that asks on and on and never reads the answers does not hold
// its connection either.
func TestUnreadAnswersEnd(t *testing.T) {
	old := readTimeout
	readTimeout = 300 * time.Millisecond
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	t.Cleanup(func() { cancel(); <-done; readTimeout = old })
	ended := make(chan struct{}, 1)
	cfg := &Config{TLSMode: "off", Listen: freeAddr(t), TrustedProxy: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}}
	page := bytes.Repeat([]byte("x"), 1<<20)
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := w.Write(page); err != nil {
			select {
			case ended <- struct{}{}:
			default:
			}
		}
	})
	go func() {
		defer close(done)
		Serve(ctx, cfg, nil, h, slog.New(slog.DiscardHandler))
	}()
	var c net.Conn
	var err error
	for range 100 {
		if c, err = net.Dial("tcp", cfg.Listen); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.Write(bytes.Repeat([]byte("GET / HTTP/1.1\r\nHost: x\r\n\r\n"), 100))
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("the server still writes to a client that reads nothing")
	}
}

// Strangers who send headers without end get an answer early and do not
// fill the memory; an ordinary request with long headers is served.
func TestHeadersAreBounded(t *testing.T) {
	cf, kf := writeCert(t, t.TempDir(), 8, time.Now().Add(-time.Hour))
	cfg := &Config{TLSMode: "files", CertFile: cf, KeyFile: kf, Listen: freeAddr(t)}
	serve(t, cfg)
	dial := func() net.Conn {
		c, err := tls.Dial("tcp", cfg.Listen, &tls.Config{InsecureSkipVerify: true})
		if err != nil {
			t.Fatal(err)
		}
		c.SetDeadline(time.Now().Add(20 * time.Second))
		return c
	}
	// what browsers send with a few cookies of the operator's other sites
	if got := rawAnswer(t, dial(), "GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\nCookie: "+strings.Repeat("c", 6000)+"\r\n\r\n"); !strings.HasPrefix(got, "HTTP/1.1 200 ") {
		t.Errorf("6 KB of headers: %q", got)
	}
	heap := func() int64 {
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return int64(m.HeapAlloc)
	}
	var lines strings.Builder
	for i := range 100_000 { // 800 KB, under net/http's default limit
		fmt.Fprintf(&lines, "%05x:\r\n", i)
	}
	before := heap()
	const conns = 20
	var wg sync.WaitGroup
	for range conns {
		c := dial()
		defer c.Close()
		wg.Go(func() {
			io.WriteString(c, "GET / HTTP/1.1\r\nHost: x\r\n"+lines.String()) // fails once the server has had enough
			b := make([]byte, 64)
			n, _ := c.Read(b)
			if got := string(b[:n]); got != "" && !strings.HasPrefix(got, "HTTP/1.1 431 ") {
				t.Errorf("headers without end: %q", got)
			}
		})
	}
	ended := make(chan struct{})
	go func() { wg.Wait(); close(ended) }()
	select {
	case <-ended:
	case <-time.After(3 * time.Second): // the server still listens to them
		t.Error("the server reads headers without end")
	}
	if grown := heap() - before; grown > 20<<20 {
		t.Errorf("%d connections with unfinished headers hold %d MB", conns, grown>>20)
	}
}

// A request net/http cannot read, and its answer with Go's text dropped.
const (
	unreadableRequest = "GET / HTTP/1.1\r\nHost: x\r\nno colon here\r\n\r\n"
	quietAnswer       = "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
)

// rawAnswer sends req over c and returns everything the server answers.
func rawAnswer(t *testing.T, c net.Conn, req string) string {
	t.Helper()
	defer c.Close()
	c.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := c.Write([]byte(req)); err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(c)
	return string(b)
}

// Answers net/http writes on its own (a request it cannot read, plain
// HTTP to the TLS port) carry no text of Go's: a status with nothing else,
// or nothing at all (draft, section "Silent Server").
func TestGoTextsHidden(t *testing.T) {
	answer := func(c net.Conn, req string) string { return rawAnswer(t, c, req) }

	off := &Config{TLSMode: "off", Listen: freeAddr(t), TrustedProxy: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}}
	serve(t, off)
	c, err := net.Dial("tcp", off.Listen)
	if err != nil {
		t.Fatal(err)
	}
	if got := answer(c, unreadableRequest); got != quietAnswer {
		t.Errorf("off mode: %q", got)
	}
	// net/http puts some of its texts into the status line itself
	for req, want := range map[string]string{
		"GET / HTTP/1.1\r\n\r\n":              quietAnswer, // missing required Host header
		"GET / HTTP/1.1\r\nHost: a b\r\n\r\n": quietAnswer, // malformed Host header
		"GET / HTTP/2.5\r\nHost: x\r\n\r\n":   "HTTP/1.1 505 HTTP Version Not Supported\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
	} {
		c, err := net.Dial("tcp", off.Listen)
		if err != nil {
			t.Fatal(err)
		}
		if got := answer(c, req); got != want {
			t.Errorf("%q: %q", req, got)
		}
	}

	cf, kf := writeCert(t, t.TempDir(), 8, time.Now().Add(-time.Hour))
	files := &Config{TLSMode: "files", CertFile: cf, KeyFile: kf, Listen: freeAddr(t)}
	serve(t, files)
	tc, err := tls.Dial("tcp", files.Listen, &tls.Config{InsecureSkipVerify: true, NextProtos: []string{"h2", "http/1.1"}})
	if err != nil {
		t.Fatal(err)
	}
	if p := tc.ConnectionState().NegotiatedProtocol; p != "http/1.1" {
		t.Errorf("ALPN chose %q", p)
	}
	if got := answer(tc, unreadableRequest); got != quietAnswer {
		t.Errorf("files mode: %q", got)
	}
	// plain HTTP to the TLS port: no answer in HTTP
	pc, err := net.Dial("tcp", files.Listen)
	if err != nil {
		t.Fatal(err)
	}
	if got := answer(pc, "GET / HTTP/1.1\r\nHost: x\r\n\r\n"); strings.Contains(got, "HTTP") {
		t.Errorf("plain HTTP to the TLS port: %q", got)
	}
	// and an ordinary request over TLS is served as before
	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}
	resp, err := client.Get("https://" + files.Listen + "/")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || string(body) != "freesia" || resp.Proto != "HTTP/1.1" {
		t.Errorf("served %d %q over %s", resp.StatusCode, body, resp.Proto)
	}
}

// autocert mode starts and serves the certificate it keeps in the
// database, after a restart too, without asking for a new one: the
// certificate is valid for 90 days, so nothing contacts Let's Encrypt.
func TestServeAutocertFromTheDatabase(t *testing.T) {
	url := testdb.URL(t)
	ctx := context.Background()
	pool, err := OpenDB(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	testdb.Reset(t, pool)
	if err := Migrate(ctx, pool, PlatformMigrations()); err != nil {
		t.Fatal(err)
	}
	cert, key := selfSigned(t, 9, time.Now().Add(90*24*time.Hour))
	// autocert's cache entry of an ECDSA certificate: the key, then the chain
	if err := (dbCache{pool}).Put(ctx, "chat.example.org", append(key, cert...)); err != nil {
		t.Fatal(err)
	}
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "freesia") })
	for run := range 2 { // a start, then a restart
		cfg := &Config{TLSMode: "autocert", Domain: "chat.example.org", Listen: freeAddr(t), HTTPListen: freeAddr(t)}
		sctx, cancel := context.WithCancel(ctx)
		done := make(chan error, 1)
		go func() { done <- Serve(sctx, cfg, pool, h, slog.New(slog.DiscardHandler)) }()
		var c *tls.Conn
		for i := 0; ; i++ {
			if c, err = tls.Dial("tcp", cfg.Listen, &tls.Config{InsecureSkipVerify: true, ServerName: "chat.example.org"}); err == nil {
				break
			}
			if i == 200 {
				t.Fatalf("run %d: %v", run, err)
			}
			time.Sleep(10 * time.Millisecond)
		}
		if got := c.ConnectionState().PeerCertificates[0].SerialNumber.Int64(); got != 9 {
			t.Errorf("run %d: serial %d", run, got)
		}
		c.Close()
		// port 80 keeps Go's texts out too
		if run == 0 {
			pc, err := net.Dial("tcp", cfg.HTTPListen)
			if err != nil {
				t.Fatal(err)
			}
			if got := rawAnswer(t, pc, unreadableRequest); got != quietAnswer {
				t.Errorf("port 80: %q", got)
			}
		}
		cancel()
		if err := <-done; err != nil {
			t.Fatalf("run %d: Serve: %v", run, err)
		}
	}
}

// A client may send only maxHandshakeBytes before its TLS handshake is
// complete, and as much as it likes after it.
func TestHandshakeIsBounded(t *testing.T) {
	certFile, keyFile := writeCert(t, t.TempDir(), 1, time.Now())
	pair, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := publicServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n, _ := io.Copy(io.Discard, r.Body)
		fmt.Fprint(w, n)
	}))
	go srv.Serve(quietListener{Listener: raw, tls: &tls.Config{Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS13}})
	defer srv.Close()

	// the start of a ClientHello of 60000 bytes, in records of 4096
	c, err := net.Dial("tcp", raw.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	hello := append([]byte{1, 0, 60000 >> 8, 60000 & 0xff}, make([]byte, 59000)...)
	c.SetDeadline(time.Now().Add(5 * time.Second)) // well before ReadHeaderTimeout
	sent := 0
	for len(hello) > 0 {
		n := min(len(hello), 4096)
		if _, err := c.Write(append([]byte{22, 3, 1, byte(n >> 8), byte(n)}, hello[:n]...)); err != nil {
			break
		}
		hello = hello[n:]
		sent += n
	}
	if _, err := io.Copy(io.Discard, c); errors.Is(err, os.ErrDeadlineExceeded) {
		t.Errorf("still open after %d bytes of an unfinished handshake", sent)
	}

	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}}
	resp, err := client.Post("https://"+raw.Addr().String(), "", bytes.NewReader(make([]byte, 10*maxHandshakeBytes)))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if b, _ := io.ReadAll(resp.Body); string(b) != fmt.Sprint(10*maxHandshakeBytes) {
		t.Errorf("the server read %s bytes", b)
	}
}
