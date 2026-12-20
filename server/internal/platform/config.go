// Package platform holds shared infrastructure without business logic:
// configuration, database access and migrations, events, rate limits,
// TLS and network addresses.
package platform

import (
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"strconv"
	"strings"
)

// DefaultAdminListen is the address of the admin API when
// FREESIA_ADMIN_LISTEN is not set.
const DefaultAdminListen = "127.0.0.1:8081"

// Config is the server configuration, read from environment variables.
type Config struct {
	DatabaseURL   string
	DatabaseConns int    // connections to PostgreSQL at most; 0: max(4, CPUs)
	SecretPath    string // "/" followed by the secret string

	TLSMode      string // autocert, files or off
	Domain       string // autocert
	CertFile     string // files
	KeyFile      string // files
	Listen       string // main listener
	HTTPListen   string // autocert: port 80 for the ACME check and redirects
	TrustedProxy []netip.Prefix

	RootPage string // optional HTML file served at "/"

	AdminListen string
	AdminToken  string

	StorageLimit    int64 // server-wide limit on stored bytes, 0 = none
	DefaultMaxBoxes int64
	DefaultMaxBytes int64

	MaxSubscriptions int // per connection; 0: the gateway's default

	Limits RateLimits // per-address rate limits; fields left at 0: the gateway's defaults

	Push         bool
	VAPIDPrivate string // base64url of the 32-byte P-256 private scalar
	VAPIDSubject string // mailto: or https: contact URI
	PushHosts    []string
}

// LoadConfig reads the configuration from the environment.
func LoadConfig() (*Config, error) {
	c := &Config{
		DatabaseURL:  os.Getenv("FREESIA_DATABASE_URL"),
		SecretPath:   os.Getenv("FREESIA_SECRET_PATH"),
		TLSMode:      env("FREESIA_TLS", "autocert"),
		Domain:       os.Getenv("FREESIA_DOMAIN"),
		CertFile:     os.Getenv("FREESIA_TLS_CERT"),
		KeyFile:      os.Getenv("FREESIA_TLS_KEY"),
		RootPage:     os.Getenv("FREESIA_ROOT_PAGE"),
		AdminListen:  env("FREESIA_ADMIN_LISTEN", DefaultAdminListen),
		AdminToken:   os.Getenv("FREESIA_ADMIN_TOKEN"),
		VAPIDPrivate: os.Getenv("FREESIA_VAPID_PRIVATE_KEY"),
		VAPIDSubject: os.Getenv("FREESIA_VAPID_SUBJECT"),
	}
	var err error
	switch c.TLSMode {
	case "autocert":
		c.Listen = env("FREESIA_LISTEN", ":443")
		c.HTTPListen = env("FREESIA_HTTP_LISTEN", ":80")
		if c.Domain == "" {
			return nil, errors.New("FREESIA_TLS=autocert needs FREESIA_DOMAIN")
		}
	case "files":
		c.Listen = env("FREESIA_LISTEN", ":443")
		if c.CertFile == "" || c.KeyFile == "" {
			return nil, errors.New("FREESIA_TLS=files needs FREESIA_TLS_CERT and FREESIA_TLS_KEY")
		}
	case "off":
		c.Listen = env("FREESIA_LISTEN", ":8080")
	default:
		return nil, fmt.Errorf("FREESIA_TLS must be autocert, files or off, not %q", c.TLSMode)
	}
	if c.TrustedProxy, err = ParsePrefixes(env("FREESIA_TRUSTED_PROXY", "127.0.0.1,::1")); err != nil {
		return nil, fmt.Errorf("FREESIA_TRUSTED_PROXY: %w", err)
	}
	if c.StorageLimit, err = ParseSize(env("FREESIA_STORAGE_LIMIT", "0")); err != nil {
		return nil, fmt.Errorf("FREESIA_STORAGE_LIMIT: %w", err)
	}
	if c.DefaultMaxBytes, err = ParseSize(env("FREESIA_DEFAULT_MAX_BYTES", "53687091200")); err != nil {
		return nil, fmt.Errorf("FREESIA_DEFAULT_MAX_BYTES: %w", err)
	}
	if c.DefaultMaxBoxes, err = strconv.ParseInt(env("FREESIA_DEFAULT_MAX_BOXES", "1000"), 10, 64); err != nil || c.DefaultMaxBoxes < 1 {
		return nil, errors.New("FREESIA_DEFAULT_MAX_BOXES must be a positive integer")
	}
	if v := os.Getenv("FREESIA_DATABASE_CONNECTIONS"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 2 {
			return nil, errors.New("FREESIA_DATABASE_CONNECTIONS must be at least 2")
		}
		c.DatabaseConns = n
	}
	if v := os.Getenv("FREESIA_MAX_SUBSCRIPTIONS"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1000 {
			return nil, errors.New("FREESIA_MAX_SUBSCRIPTIONS must be at least 1000")
		}
		c.MaxSubscriptions = n
	}
	for _, l := range []struct {
		name string
		to   *int
	}{
		{"FREESIA_LIMIT_CONNECTIONS_PER_MINUTE", &c.Limits.ConnPerMinute},
		{"FREESIA_LIMIT_CONNECTIONS_BURST", &c.Limits.ConnBurst},
		{"FREESIA_LIMIT_FAILURES_PER_MINUTE", &c.Limits.FailPerMinute},
		{"FREESIA_LIMIT_FAILURES_BURST", &c.Limits.FailBurst},
		{"FREESIA_LIMIT_PUTS_PER_SECOND", &c.Limits.PutPerSecond},
		{"FREESIA_LIMIT_PUTS_BURST", &c.Limits.PutBurst},
	} {
		if v := os.Getenv(l.name); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil || n < 1 {
				return nil, fmt.Errorf("%s must be a positive integer", l.name)
			}
			*l.to = n
		}
	}
	switch env("FREESIA_PUSH", "on") {
	case "on":
		c.Push = true
	case "off":
	default:
		return nil, errors.New("FREESIA_PUSH must be on or off")
	}
	c.PushHosts = splitList(env("FREESIA_PUSH_HOSTS",
		"fcm.googleapis.com,updates.push.services.mozilla.com,*.push.apple.com,*.notify.windows.com"))
	if c.Push && (c.VAPIDPrivate == "" || c.VAPIDSubject == "") {
		return nil, errors.New("FREESIA_PUSH=on needs FREESIA_VAPID_PRIVATE_KEY and FREESIA_VAPID_SUBJECT (run `freesia vapid` to make a key), or set FREESIA_PUSH=off")
	}
	// a push service refuses every push signed with anything else (RFC 8292)
	if rest, ok := cutContact(c.VAPIDSubject); c.Push && (!ok || rest == "") {
		return nil, errors.New("FREESIA_VAPID_SUBJECT must be a mailto: or https: address, for example mailto:admin@example.org")
	}
	return c, c.checkServing()
}

// cutContact returns what follows the scheme of a contact URI.
func cutContact(uri string) (rest string, ok bool) {
	if rest, ok = strings.CutPrefix(uri, "mailto:"); ok {
		return rest, true
	}
	return strings.CutPrefix(uri, "https://")
}

func (c *Config) checkServing() error {
	if c.DatabaseURL == "" {
		return errors.New("FREESIA_DATABASE_URL is not set")
	}
	return CheckSecretPath(c.SecretPath)
}

// CheckSecretPath checks the secret path: "/" and at least 22 characters
// of A-Z, a-z, 0-9, "-", ".", "_" and "~" (about 128 bits when random).
func CheckSecretPath(p string) error {
	if !strings.HasPrefix(p, "/") {
		return errors.New("FREESIA_SECRET_PATH must start with /")
	}
	s := p[1:]
	if len(s) < 22 {
		return errors.New("FREESIA_SECRET_PATH needs at least 22 random characters after /")
	}
	for _, r := range s {
		ok := r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z' || r >= '0' && r <= '9' ||
			r == '-' || r == '.' || r == '_' || r == '~'
		if !ok {
			return errors.New("FREESIA_SECRET_PATH may contain only A-Z a-z 0-9 - . _ ~")
		}
	}
	return nil
}

// ParseSize parses a byte count: a plain number, or a number with one of
// the suffixes KB, MB, GB, TB (powers of 1024).
func ParseSize(s string) (int64, error) {
	s = strings.TrimSpace(strings.ToUpper(s))
	mult := int64(1)
	for _, u := range []struct {
		suffix string
		mult   int64
	}{{"TB", 1 << 40}, {"GB", 1 << 30}, {"MB", 1 << 20}, {"KB", 1 << 10}, {"B", 1}} {
		if strings.HasSuffix(s, u.suffix) {
			s, mult = strings.TrimSpace(strings.TrimSuffix(s, u.suffix)), u.mult
			break
		}
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n < 0 || n > MaxInt/mult {
		return 0, fmt.Errorf("invalid size %q", s)
	}
	return n * mult, nil
}

// ParsePrefixes parses a comma-separated list of IP addresses and CIDR
// prefixes.
func ParsePrefixes(s string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, item := range splitList(s) {
		if strings.Contains(item, "/") {
			p, err := netip.ParsePrefix(item)
			if err != nil {
				return nil, err
			}
			out = append(out, p.Masked())
			continue
		}
		a, err := netip.ParseAddr(item)
		if err != nil {
			return nil, err
		}
		out = append(out, netip.PrefixFrom(a.Unmap(), a.Unmap().BitLen()))
	}
	return out, nil
}

func splitList(s string) []string {
	var out []string
	for _, item := range strings.Split(s, ",") {
		if item = strings.TrimSpace(item); item != "" {
			out = append(out, item)
		}
	}
	return out
}

func env(name, def string) string {
	if v, ok := os.LookupEnv(name); ok && v != "" {
		return v
	}
	return def
}

// TokenBytes returns how many bytes a secret written in hex or base64
// (standard or URL alphabet, padded or not) holds, or 0 when it is
// neither. The admin token must hold at least 32 random bytes (plan
// 6.1); its randomness cannot be checked, its length can.
func TokenBytes(s string) int {
	if b, err := hex.DecodeString(s); err == nil {
		return len(b)
	}
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		if b, err := enc.DecodeString(s); err == nil {
			return len(b)
		}
	}
	return 0
}

// RateLimits are the per-address rate limits of the gateway: so many
// events per minute (per second for puts), with bursts.
type RateLimits struct {
	ConnPerMinute, ConnBurst int // new connections
	FailPerMinute, FailBurst int // failed token and invite code checks
	PutPerSecond, PutBurst   int // put requests
}

// Or returns l with every field left at 0 taken from d.
func (l RateLimits) Or(d RateLimits) RateLimits {
	pick := func(a, b int) int {
		if a != 0 {
			return a
		}
		return b
	}
	return RateLimits{
		ConnPerMinute: pick(l.ConnPerMinute, d.ConnPerMinute), ConnBurst: pick(l.ConnBurst, d.ConnBurst),
		FailPerMinute: pick(l.FailPerMinute, d.FailPerMinute), FailBurst: pick(l.FailBurst, d.FailBurst),
		PutPerSecond: pick(l.PutPerSecond, d.PutPerSecond), PutBurst: pick(l.PutBurst, d.PutBurst),
	}
}
