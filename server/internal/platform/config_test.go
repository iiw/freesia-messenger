package platform

import (
	"net/http"
	"net/netip"
	"strings"
	"testing"
)

func TestParseSize(t *testing.T) {
	for in, want := range map[string]int64{
		"0": 0, "1000": 1000, "50GB": 50 << 30, " 2 tb ": 2 << 40, "512kb": 512 << 10, "7B": 7,
	} {
		if got, err := ParseSize(in); err != nil || got != want {
			t.Errorf("%q: %d, %v; want %d", in, got, err, want)
		}
	}
	for _, in := range []string{"", "-1", "1.5GB", "GB", "1PB", "9007199254740992", "8388608TB"} {
		if _, err := ParseSize(in); err == nil {
			t.Errorf("%q accepted", in)
		}
	}
}

func TestCheckSecretPath(t *testing.T) {
	for p, ok := range map[string]bool{
		"/abcdefghijklmnopqrstuv":  true,
		"/abc-._~ABC0123456789xyz": true,
		"abcdefghijklmnopqrstuvw":  false,
		"/abcdefghijklmnopqrstu":   false,
		"/abcdefghijklmnopqrstu/v": false,
		"/abcdefghijklmnopqrstu%v": false,
	} {
		if err := CheckSecretPath(p); (err == nil) != ok {
			t.Errorf("%q: %v", p, err)
		}
	}
}

// TestClientIP checks the address used for rate limits: behind a proxy
// the rightmost entry of the last X-Forwarded-For header, the one the
// proxy added; otherwise the peer, whatever the header says.
func TestClientIP(t *testing.T) {
	req := func(remote string, xff ...string) *http.Request {
		r := &http.Request{RemoteAddr: remote, Header: http.Header{}}
		for _, v := range xff {
			r.Header.Add("X-Forwarded-For", v)
		}
		return r
	}
	direct, proxied := Network{}, Network{BehindProxy: true}
	for _, tc := range []struct {
		n    Network
		r    *http.Request
		want string
	}{
		{direct, req("192.0.2.1:5000", "198.51.100.7"), "192.0.2.1"},
		{direct, req("[::ffff:192.0.2.1]:5000"), "192.0.2.1"},
		{proxied, req("127.0.0.1:5000"), "127.0.0.1"},
		{proxied, req("127.0.0.1:5000", "203.0.113.9, 198.51.100.7"), "198.51.100.7"},
		{proxied, req("127.0.0.1:5000", "203.0.113.9", "198.51.100.8"), "198.51.100.8"},
		{proxied, req("127.0.0.1:5000", "2001:db8::1"), "2001:db8::"},
		// an IPv6 client counts by its /64
		{direct, req("[2001:db8:1:2:3:4:5:6]:5000"), "2001:db8:1:2::"},
		{proxied, req("127.0.0.1:5000", "garbage"), "127.0.0.1"},
	} {
		if got := tc.n.ClientIP(tc.r); got != netip.MustParseAddr(tc.want) {
			t.Errorf("%+v %v: %v, want %s", tc.n, tc.r.Header, got, tc.want)
		}
	}
}

func TestTokenBytes(t *testing.T) {
	for _, c := range []struct {
		s    string
		want int
	}{
		{strings.Repeat("ab", 32), 32},                          // openssl rand -hex 32
		{strings.Repeat("ab", 16), 16},                          // 32 hex characters: too short
		{"t5zmq2ZFx0x7cuVtR2C3n6bQyY9u-oPv1g2HkTq8aWc", 32},     // secrets.token_urlsafe(32)
		{"t5zmq2ZFx0x7cuVtR2C3n6bQyY9u+oPv1g2HkTq8aWc=", 32},    // openssl rand -base64 32
		{"correct horse battery staple and some more words", 0}, // neither
		{"", 0},
	} {
		if got := TokenBytes(c.s); got != c.want {
			t.Errorf("TokenBytes(%q) = %d, want %d", c.s, got, c.want)
		}
	}
}

func TestLimitSettings(t *testing.T) {
	t.Setenv("FREESIA_DATABASE_URL", "postgres://x")
	t.Setenv("FREESIA_SECRET_PATH", "/"+strings.Repeat("a", 22))
	t.Setenv("FREESIA_TLS", "off")
	t.Setenv("FREESIA_PUSH", "off")
	c, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if c.Limits != (RateLimits{}) {
		t.Fatalf("no settings: %+v, want all 0 (the defaults)", c.Limits)
	}
	t.Setenv("FREESIA_LIMIT_PUTS_PER_SECOND", "7")
	t.Setenv("FREESIA_LIMIT_FAILURES_BURST", "3")
	if c, err = LoadConfig(); err != nil {
		t.Fatal(err)
	}
	d := RateLimits{ConnPerMinute: 60, ConnBurst: 30, FailPerMinute: 10, FailBurst: 20, PutPerSecond: 100, PutBurst: 500}
	want := d
	want.PutPerSecond, want.FailBurst = 7, 3
	if got := c.Limits.Or(d); got != want {
		t.Fatalf("two settings: %+v, want %+v", got, want)
	}
	for _, bad := range []string{"0", "-1", "many"} {
		t.Setenv("FREESIA_LIMIT_CONNECTIONS_BURST", bad)
		if _, err := LoadConfig(); err == nil {
			t.Errorf("FREESIA_LIMIT_CONNECTIONS_BURST=%s accepted", bad)
		}
	}
}

func TestVAPIDSubject(t *testing.T) {
	t.Setenv("FREESIA_DATABASE_URL", "postgres://x")
	t.Setenv("FREESIA_SECRET_PATH", "/"+strings.Repeat("a", 22))
	t.Setenv("FREESIA_TLS", "off")
	t.Setenv("FREESIA_VAPID_PRIVATE_KEY", "x")
	for subject, ok := range map[string]bool{
		"mailto:admin@example.org": true, "https://example.org/contact": true,
		"admin@example.org": false, "<mailto:admin@example.org>": false, "mailto:": false, "http://example.org": false,
	} {
		t.Setenv("FREESIA_VAPID_SUBJECT", subject)
		t.Setenv("FREESIA_PUSH", "on")
		if _, err := LoadConfig(); (err == nil) != ok {
			t.Errorf("%q: %v", subject, err)
		}
		t.Setenv("FREESIA_PUSH", "off")
		if _, err := LoadConfig(); err != nil {
			t.Errorf("%q with push off: %v", subject, err)
		}
	}
}

func TestDatabaseConnections(t *testing.T) {
	t.Setenv("FREESIA_DATABASE_URL", "postgres://x")
	t.Setenv("FREESIA_SECRET_PATH", "/"+strings.Repeat("a", 22))
	t.Setenv("FREESIA_TLS", "off")
	t.Setenv("FREESIA_PUSH", "off")
	c, err := LoadConfig()
	if err != nil || c.DatabaseConns != 0 {
		t.Fatalf("not set: %d, %v; want 0 (pgx's default)", c.DatabaseConns, err)
	}
	t.Setenv("FREESIA_DATABASE_CONNECTIONS", "24")
	if c, err = LoadConfig(); err != nil || c.DatabaseConns != 24 {
		t.Fatalf("24: %d, %v", c.DatabaseConns, err)
	}
	pool, err := NewPool(t.Context(), c.DatabaseURL, c.DatabaseConns)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if n := pool.Config().MaxConns; n != 24 {
		t.Errorf("the pool takes %d connections, want 24", n)
	}
	for _, bad := range []string{"1", "0", "many"} {
		t.Setenv("FREESIA_DATABASE_CONNECTIONS", bad)
		if _, err := LoadConfig(); err == nil {
			t.Errorf("FREESIA_DATABASE_CONNECTIONS=%s accepted", bad)
		}
	}
}
