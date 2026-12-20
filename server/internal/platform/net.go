package platform

import (
	"bytes"
	"context"
	"crypto/tls"
	"embed"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/acme/autocert"
)

//go:embed migrations/*.sql
var migrationFiles embed.FS

// PlatformMigrations are the migrations of the service tables that
// platform owns (tls_cache). schema_migrations is created by Migrate.
func PlatformMigrations() Migrations {
	return Migrations{Module: "platform", Files: migrationFiles}
}

// Network knows how to find the client's address of a request.
type Network struct {
	BehindProxy bool
	Trusted     []netip.Prefix
}

// ClientIP returns the network address of the client that the limits
// count by: of an IPv6 address its /64, since one customer has at least
// that many addresses to choose from.
func (n Network) ClientIP(r *http.Request) netip.Addr {
	return countedAs(n.clientAddr(r))
}

// countedAs returns the address that a client's address counts as: for
// IPv6 the /64, which one client has whole.
func countedAs(a netip.Addr) netip.Addr {
	if a.Is6() {
		if p, err := a.Prefix(64); err == nil {
			return p.Addr()
		}
	}
	return a
}

// clientAddr returns the address of the client. Behind a trusted reverse
// proxy it is the rightmost address of X-Forwarded-For, the one the proxy
// added; otherwise the header is ignored.
func (n Network) clientAddr(r *http.Request) netip.Addr {
	remote := addrOf(r.RemoteAddr)
	if !n.BehindProxy {
		return remote
	}
	h := r.Header.Values("X-Forwarded-For")
	if len(h) == 0 {
		return remote
	}
	parts := strings.Split(h[len(h)-1], ",")
	if a, err := netip.ParseAddr(strings.TrimSpace(parts[len(parts)-1])); err == nil {
		return a.Unmap()
	}
	return remote
}

func addrOf(hostport string) netip.Addr {
	ap, err := netip.ParseAddrPort(hostport)
	if err != nil {
		return netip.Addr{}
	}
	return ap.Addr().Unmap()
}

func trusted(prefixes []netip.Prefix, a netip.Addr) bool {
	for _, p := range prefixes {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

// trustedListener drops connections from addresses that are not trusted
// proxies, so that a wrongly published port does not expose a server
// without TLS.
type trustedListener struct {
	net.Listener
	allow []netip.Prefix
}

func (l trustedListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if trusted(l.allow, addrOf(c.RemoteAddr().String())) {
			return c, nil
		}
		c.Close()
	}
}

// pendingPerAddr is how many connections an address may have open that
// are not WebSockets (yet): browsers' ordinary ones, and those on their
// way to a WebSocket. Behind a proxy all come from it.
var pendingPerAddr = 2000

// countedListener closes the connections of an address beyond max open
// ones that are not WebSockets. The gateway counts only WebSockets;
// without this, one address fills the memory with connections that never
// ask for one.
type countedListener struct {
	net.Listener
	max  int
	mu   *sync.Mutex
	open map[netip.Addr]int
}

func newCountedListener(ln net.Listener, max int) countedListener {
	return countedListener{Listener: ln, max: max, mu: new(sync.Mutex), open: map[netip.Addr]int{}}
}

func (l countedListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		a := countedAs(addrOf(c.RemoteAddr().String()))
		l.mu.Lock()
		ok := l.open[a] < l.max
		if ok {
			l.open[a]++
		}
		l.mu.Unlock()
		if ok {
			return &countedConn{Conn: c, done: sync.OnceFunc(func() { l.leave(a) })}, nil
		}
		c.Close()
	}
}

func (l countedListener) leave(a netip.Addr) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.open[a]--; l.open[a] <= 0 {
		delete(l.open, a)
	}
}

type countedConn struct {
	net.Conn
	done func()
}

// uncount stops counting c, through the connections it wraps.
func uncount(c net.Conn) {
	for {
		switch x := c.(type) {
		case *countedConn:
			x.done()
			return
		case *quietConn:
			c = x.Conn
		case *tls.Conn:
			c = x.NetConn()
		case *helloConn:
			c = x.Conn
		default:
			return
		}
	}
}

func (c *countedConn) Close() error {
	c.done()
	return c.Conn.Close()
}

// readTimeout is how long a whole request may take to arrive, and then its
// answer to leave: without it, a client that names a body and never sends
// it, or that asks on and on and never reads, holds its connection for
// good. It ends with the upgrade to a WebSocket. A variable for the tests.
var readTimeout = 30 * time.Second

// maxHeaderBytes bounds the headers of a request; net/http adds 4 KiB of
// its own. Its default of 1 MiB lets a stranger fill the memory: short
// lines take some fifteen times their size, and a WebSocket keeps the
// headers it began with for as long as it is open.
const maxHeaderBytes = 4 << 10

// publicServer returns an HTTP server with the limits for strangers. It
// logs nothing: net/http would write their addresses.
func publicServer(h http.Handler) *http.Server {
	return &http.Server{
		Handler:           h,
		ReadHeaderTimeout: 10 * time.Second,
		MaxHeaderBytes:    maxHeaderBytes,
		ReadTimeout:       readTimeout,
		WriteTimeout:      readTimeout,
		ErrorLog:          slog.NewLogLogger(slog.DiscardHandler, slog.LevelError),
	}
}

// Serve runs the main HTTP server in the configured TLS mode until ctx is
// done.
func Serve(ctx context.Context, cfg *Config, pool *pgxpool.Pool, h http.Handler, log *slog.Logger) error {
	srv := publicServer(h)
	srv.IdleTimeout = 120 * time.Second
	ln, err := net.Listen("tcp", cfg.Listen)
	if err != nil {
		return err
	}
	perAddr := pendingPerAddr
	// a WebSocket counts no more: the gateway gives it room (seats)
	srv.ConnState = func(c net.Conn, s http.ConnState) {
		if s == http.StateHijacked {
			uncount(c)
		}
	}
	var redirect *http.Server
	var cert *certWatch
	switch cfg.TLSMode {
	case "off":
		ln = trustedListener{Listener: ln, allow: cfg.TrustedProxy}
	case "files":
		r := &certReloader{cert: cfg.CertFile, key: cfg.KeyFile}
		if _, err := r.get(nil); err != nil {
			ln.Close()
			return err
		}
		srv.TLSConfig = &tls.Config{MinVersion: tls.VersionTLS13, GetCertificate: r.get}
		ln = newCountedListener(ln, perAddr)
		cert = &certWatch{get: r.read, log: log}
	case "autocert":
		m := &autocert.Manager{
			Prompt:     autocert.AcceptTOS,
			HostPolicy: autocert.HostWhitelist(cfg.Domain),
			Cache:      dbCache{pool},
		}
		srv.TLSConfig = m.TLSConfig()
		srv.TLSConfig.MinVersion = tls.VersionTLS13
		ln = newCountedListener(ln, perAddr)
		cert = &certWatch{log: log, get: func() (*tls.Certificate, error) {
			return m.GetCertificate(&tls.ClientHelloInfo{
				ServerName:   cfg.Domain,
				CipherSuites: []uint16{tls.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256}, // the ECDSA certificate, as for every client of today
			})
		}}
		ln80, err := net.Listen("tcp", cfg.HTTPListen)
		if err != nil {
			ln.Close()
			return err
		}
		redirect = publicServer(port80(m, cfg.Domain))
		go func() {
			if err := redirect.Serve(quietListener{Listener: newCountedListener(ln80, perAddr)}); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Error("port 80 listener", "err", err)
			}
		}()
	}
	if srv.TLSConfig != nil {
		// TLS is done here, not by ServeTLS, so that quietListener sees
		// the plain answers; HTTP/2, which net/http offers only over its
		// own TLS, is not offered.
		srv.TLSConfig.NextProtos = slices.DeleteFunc(slices.Clone(srv.TLSConfig.NextProtos), func(p string) bool { return p == "h2" })
		if len(srv.TLSConfig.NextProtos) == 0 {
			srv.TLSConfig.NextProtos = []string{"http/1.1"}
		}
	}
	ln = quietListener{Listener: ln, tls: srv.TLSConfig}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		srv.Shutdown(sctx)
		if redirect != nil {
			redirect.Shutdown(sctx)
		}
	}()
	log.Info("listening", "addr", cfg.Listen, "tls", cfg.TLSMode)
	if cert != nil {
		go cert.run(ctx)
	}
	err = srv.Serve(ln)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

// quietListener serves its connections in TLS when tls is set, and keeps
// out of them the answers net/http writes on its own, below any handler,
// to a request it cannot read: a text naming the error, with its own
// headers (draft, section "Silent Server"; plan 3.6, "no traces of Go").
// Such an answer keeps its status and loses the rest. A client speaking
// plain HTTP to the TLS port gets nothing: the handshake fails and the
// connection closes, where ServeTLS would answer with Go's text.
type quietListener struct {
	net.Listener
	tls *tls.Config
}

func (l quietListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	q := &quietConn{Conn: c}
	if l.tls != nil {
		q.raw = &helloConn{Conn: c, left: maxHandshakeBytes}
		q.Conn = tls.Server(q.raw, l.tls)
	}
	return q, nil
}

// maxHandshakeBytes is how much a client may send before its TLS handshake
// is complete. Today's browsers need 2 KiB or so. Package tls itself reads
// a first message of up to 64 KiB, and takes several times its size to do
// so: a few addresses that never finish it fill the memory.
const maxHandshakeBytes = 8 << 10

var errHandshakeTooLong = errors.New("the client's handshake is too long")

// helloConn lets a client send only maxHandshakeBytes until done is set.
type helloConn struct {
	net.Conn
	left int
	done bool // set and read by the goroutine that reads
}

func (c *helloConn) Read(p []byte) (int, error) {
	if c.done {
		return c.Conn.Read(p)
	}
	if c.left == 0 {
		return 0, errHandshakeTooLong
	}
	// what follows the handshake in one flight waits for the next read
	n, err := c.Conn.Read(p[:min(len(p), c.left)])
	c.left -= n
	return n, err
}

// goErrorHeaders is what net/http writes between the status line and the
// text of an answer of its own (errorHeaders in net/http/server.go). An
// answer from a handler never has them in this order: net/http sorts the
// header names.
const goErrorHeaders = "\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n"

// quietConn filters what net/http writes until a WebSocket takes the
// connection over. After that every byte belongs to the WebSocket: a
// record a client chose can look like one of net/http's answers at the
// start of a write, and must pass unchanged.
type quietConn struct {
	net.Conn
	raw      *helloConn // under TLS, until the handshake is complete
	upgraded bool       // 101 was written; net/http and the WebSocket write one at a time
}

// Read completes the handshake first. net/http reads before it writes
// anything, and one goroutine at a time reads a connection.
func (c *quietConn) Read(p []byte) (int, error) {
	if c.raw != nil {
		if err := c.Conn.(*tls.Conn).Handshake(); err != nil {
			return 0, err
		}
		c.raw.done = true
		c.raw = nil
	}
	return c.Conn.Read(p)
}

func (c *quietConn) Write(p []byte) (int, error) {
	if c.upgraded {
		return c.Conn.Write(p)
	}
	if bytes.HasPrefix(p, []byte("HTTP/1.1 101 ")) {
		c.upgraded = true
	} else if bytes.HasPrefix(p, []byte("HTTP/1.1 ")) {
		// net/http writes such an answer in one Write: the status line,
		// the headers, the text. The status line is written anew from its
		// code: net/http puts some texts there too ("400 Bad Request:
		// missing required Host header").
		if i := bytes.Index(p, []byte(goErrorHeaders)); i > 0 && !bytes.Contains(p[:i], []byte("\r\n")) {
			code, err := strconv.Atoi(string(p[len("HTTP/1.1 "):min(i, len("HTTP/1.1 000"))]))
			if err != nil || http.StatusText(code) == "" {
				code = http.StatusBadRequest
			}
			line := fmt.Sprintf("HTTP/1.1 %d %s\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", code, http.StatusText(code))
			if _, err := io.WriteString(c.Conn, line); err != nil {
				return 0, err
			}
			return len(p), nil
		}
	}
	return c.Conn.Write(p)
}

// port80 answers on port 80 in autocert mode: Let's Encrypt's domain
// check, and a redirect to HTTPS for everything else. Neither carries
// traces of Go (draft, section "Silent Server"): autocert's own handler
// answers a wrong check with its error text and redirects with Go's
// "Found" page, so its answers other than a found token become an empty
// 404 like the main port's, and the redirect has no body. It goes to the
// configured domain, never to the Host header a client sent.
func port80(m *autocert.Manager, domain string) http.Handler {
	acme := m.HTTPHandler(nil)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/.well-known/acme-challenge/") {
			q := &quietWriter{w: w, h: http.Header{}}
			acme.ServeHTTP(q, r)
			if q.status == 0 {
				q.WriteHeader(http.StatusOK)
			}
			return
		}
		w.Header().Set("Location", "https://"+domain+r.URL.RequestURI())
		w.WriteHeader(http.StatusMovedPermanently)
	})
}

// quietWriter passes a 200 answer through and turns any other into an
// empty 404.
type quietWriter struct {
	w      http.ResponseWriter
	h      http.Header
	status int
}

func (q *quietWriter) Header() http.Header { return q.h }

func (q *quietWriter) WriteHeader(code int) {
	if q.status != 0 {
		return
	}
	q.status = code
	if code == http.StatusOK {
		if ct := q.h.Get("Content-Type"); ct != "" {
			q.w.Header().Set("Content-Type", ct)
		}
		q.w.WriteHeader(http.StatusOK)
		return
	}
	q.w.Header().Set("Content-Type", "text/html; charset=utf-8")
	q.w.WriteHeader(http.StatusNotFound)
}

func (q *quietWriter) Write(b []byte) (int, error) {
	if q.status == 0 {
		q.WriteHeader(http.StatusOK)
	}
	if q.status != http.StatusOK {
		return len(b), nil
	}
	return q.w.Write(b)
}

// dbCache keeps autocert's certificates in the tls_cache table.
type dbCache struct{ pool *pgxpool.Pool }

func (c dbCache) Get(ctx context.Context, key string) ([]byte, error) {
	var data []byte
	err := c.pool.QueryRow(ctx, `SELECT data FROM tls_cache WHERE key=$1`, key).Scan(&data)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, autocert.ErrCacheMiss
	}
	return data, err
}

func (c dbCache) Put(ctx context.Context, key string, data []byte) error {
	_, err := c.pool.Exec(ctx, `INSERT INTO tls_cache(key, data) VALUES ($1, $2)
		ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data`, key, data)
	return err
}

func (c dbCache) Delete(ctx context.Context, key string) error {
	_, err := c.pool.Exec(ctx, `DELETE FROM tls_cache WHERE key=$1`, key)
	return err
}
