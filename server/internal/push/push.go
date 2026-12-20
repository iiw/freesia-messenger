// Package push owns Web Push subscriptions: the push command, empty
// pushes with VAPID authentication on new records, and the cleanup of
// expired subscriptions. It contacts only the push services the operator
// allows, and only at public addresses.
package push

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/iiw/freesia-messenger/server/internal/platform"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed migrations/*.sql
var migrationFiles embed.FS

// Migrations returns the module's SQL migrations.
func Migrations() platform.Migrations {
	return platform.Migrations{Module: "push", Files: migrationFiles}
}

// ErrBad means that the endpoint is not acceptable or push is off.
var ErrBad = errors.New("bad")

// ErrFull means that the box has as many endpoints as the server allows.
var ErrFull = errors.New("limit")

// RetryError means that a rate limit was hit; try again after Retry.
type RetryError struct{ Retry time.Duration }

func (e RetryError) Error() string { return "limit" }

// Recommended values of the protocol draft, appendix "Recommended Values".
const (
	maxPerBox = 1000    // endpoints per box
	ttl       = "86400" // the TTL header, in seconds
	topic     = "new"   // the Topic header
	urgency   = "high"  // the Urgency header: every push shows a notification
)

const (
	workers  = 32    // goroutines that read subscriptions
	senders  = 16    // goroutines that send pushes to one push service
	maxQueue = 10000 // jobs waiting for the former, and pushes for the latter; more are dropped
	// minGap is the shortest time between two pushes to one endpoint
	// (draft, section "Push Notifications": a server MAY wait this long
	// and then send one push for every record stored meanwhile).
	minGap = 2 * time.Second
	// A push service that cannot be reached this many times in a row gets
	// no pushes for pauseFor: each attempt takes up to 30 seconds, and the
	// pushes waiting meanwhile are out of date.
	maxFailures  = 3
	pauseFor     = 30 * time.Second
	maxServices  = 1000   // push services remembered in failed, blocked, refused and jwts
	maxEndpoints = 100000 // endpoints remembered in lastSent, boxes in lastRecord
)

// Options configure the service.
type Options struct {
	Enabled    bool
	PrivateKey string // base64url of the 32-byte P-256 scalar
	Subject    string
	Hosts      []string // allowed push service hosts; "*.example.com" matches subdomains
}

// Service sends pushes and keeps subscriptions.
type Service struct {
	opt    Options
	pool   *pgxpool.Pool
	log    *slog.Logger
	key    *ecdsa.PrivateKey
	pubB64 string
	client *http.Client
	newPer *platform.Limiter[newKey]

	mu         sync.Mutex
	lastRecord map[[32]byte]time.Time // when a record was last stored, for boxes with subscriptions
	lastSent   map[string]time.Time   // when an endpoint was last pushed
	// endpoints whose next push waits for minGap, with the check whether
	// the endpoint is online when the push is due
	delayed map[string]func(endpoint string) bool
	gap     time.Duration                  // minGap; shorter in tests
	deliver func(endpoint, service string) // post; set by tests before use, read without mu
	blocked map[string]time.Time           // push service origin → no requests until
	jwts    map[string]cachedJWT           // audience → token
	refused map[string]int                 // push service origin → status last logged
	failed  map[string]int                 // push service origin → times in a row it could not be reached

	// Pushes are empty hints, so a job waits in a bounded queue and is
	// dropped when it is full, and a box has at most one job waiting: it
	// reads the subscriptions after every record stored before it starts.
	queue   []func()
	queued  map[[32]byte]bool // boxes with a job waiting
	running int               // workers
	// The pushes themselves wait in a lane per entry of opt.Hosts, so that a
	// slow or unreachable push service delays no other.
	lanes map[string]*lane
}

// lane holds the pushes to one push service.
type lane struct {
	queue   []push
	waiting map[string]bool // endpoints in queue: one push is enough for each
	running int             // senders
}

type push struct{ endpoint, service string }

type newKey struct {
	ip  netip.Addr
	box [32]byte
}

type cachedJWT struct {
	token string
	until time.Time
}

// New creates the service. With push turned off it never contacts push
// services.
func New(pool *pgxpool.Pool, opt Options, log *slog.Logger) (*Service, error) {
	s := &Service{
		opt:        opt,
		pool:       pool,
		log:        log,
		newPer:     platform.NewLimiter[newKey](10, time.Hour, 10),
		lastRecord: map[[32]byte]time.Time{},
		lastSent:   map[string]time.Time{},
		delayed:    map[string]func(string) bool{},
		gap:        minGap,
		blocked:    map[string]time.Time{},
		jwts:       map[string]cachedJWT{},
		refused:    map[string]int{},
		failed:     map[string]int{},
		lanes:      map[string]*lane{},
		queued:     map[[32]byte]bool{},
	}
	if !opt.Enabled {
		return s, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(opt.PrivateKey)
	if err != nil || len(raw) != 32 {
		return nil, errors.New("FREESIA_VAPID_PRIVATE_KEY must be base64url of 32 bytes")
	}
	s.key, err = ecdsa.ParseRawPrivateKey(elliptic.P256(), raw)
	if err != nil {
		return nil, fmt.Errorf("FREESIA_VAPID_PRIVATE_KEY: %w", err)
	}
	pub, err := s.key.PublicKey.Bytes()
	if err != nil {
		return nil, err
	}
	s.pubB64 = base64.RawURLEncoding.EncodeToString(pub)
	dialer := &net.Dialer{Timeout: 10 * time.Second, Control: publicOnly}
	s.client = &http.Client{
		Timeout: 30 * time.Second,
		Transport: &http.Transport{
			DialContext:         dialer.DialContext,
			TLSHandshakeTimeout: 10 * time.Second,
			MaxIdleConnsPerHost: 4,
			IdleConnTimeout:     90 * time.Second,
			ForceAttemptHTTP2:   true,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return s, nil
}

// GenerateKey makes a new VAPID key pair: the private scalar and the
// public key, both in base64url.
func GenerateKey() (private, public string, err error) {
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return "", "", err
	}
	priv, err := k.Bytes()
	if err != nil {
		return "", "", err
	}
	pub, err := k.PublicKey.Bytes()
	if err != nil {
		return "", "", err
	}
	return base64.RawURLEncoding.EncodeToString(priv), base64.RawURLEncoding.EncodeToString(pub), nil
}

// Enabled reports whether push is turned on.
func (s *Service) Enabled() bool { return s.opt.Enabled }

// PublicKey returns the VAPID public key in base64url, or "" when push is
// off.
func (s *Service) PublicKey() string { return s.pubB64 }

// publicOnly refuses connections to addresses that are not public, at the
// moment of connecting, so a DNS answer cannot point the server inside.
func publicOnly(network, address string, _ syscall.RawConn) error {
	ap, err := netip.ParseAddrPort(address)
	if err != nil {
		return err
	}
	if !IsPublic(ap.Addr()) {
		return errors.New("push endpoint resolves to a non-public address")
	}
	return nil
}

var nonPublic = func() []netip.Prefix {
	var out []netip.Prefix
	for _, s := range []string{
		"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "198.18.0.0/15",
		"198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4", "64:ff9b::/96", "64:ff9b:1::/48",
		"100::/64", "2001::/23", "2001:db8::/32", "2002::/16",
	} {
		out = append(out, netip.MustParsePrefix(s))
	}
	return out
}()

// IsPublic reports whether an address is a public unicast address.
func IsPublic(a netip.Addr) bool {
	a = a.Unmap()
	if !a.IsGlobalUnicast() || a.IsPrivate() || a.IsLoopback() || a.IsLinkLocalUnicast() {
		return false
	}
	for _, p := range nonPublic {
		if p.Contains(a) {
			return false
		}
	}
	return true
}

// Acceptable reports whether push is on and an endpoint is an https URL on
// an allowed push service (draft, section "Server" of "Push
// Notifications").
func (s *Service) Acceptable(endpoint string) bool {
	if !s.opt.Enabled || len(endpoint) > 2048 {
		return false
	}
	u, err := url.Parse(endpoint)
	// a host name has at most 253 characters (RFC 1035); with a wildcard in
	// opt.Hosts every other one would be a push service of its own, with a
	// token and an entry in each map kept per push service
	if err != nil || u.Scheme != "https" || u.User != nil || u.Fragment != "" || u.Host == "" || len(u.Hostname()) > 253 {
		return false
	}
	if p := u.Port(); p != "" && p != "443" {
		return false
	}
	return s.allowedBy(u) != ""
}

// allowedBy returns the entry of opt.Hosts that allows a URL's host, or "".
func (s *Service) allowedBy(u *url.URL) string {
	host := strings.ToLower(u.Hostname())
	for _, h := range s.opt.Hosts {
		h = strings.ToLower(h)
		if strings.HasPrefix(h, "*.") {
			if strings.HasSuffix(host, h[1:]) && len(host) > len(h)-1 {
				return h
			}
		} else if host == h {
			return h
		}
	}
	return ""
}

// Subscribe adds the pair of box and endpoint. The caller has checked the
// box token. Like Unsubscribe, it can be repeated after an error of
// platform.DBUnavailable.
func (s *Service) Subscribe(ctx context.Context, box [32]byte, endpoint string, ip netip.Addr) error {
	if !s.Acceptable(endpoint) {
		return ErrBad
	}
	var exists bool
	var count int
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM push WHERE box=$1 AND endpoint=$2),
		(SELECT count(*) FROM push WHERE box=$1)`, box[:], endpoint).Scan(&exists, &count); err != nil {
		return err
	}
	if exists {
		return nil
	}
	if count >= maxPerBox {
		return ErrFull
	}
	if d := s.newPer.Take(newKey{ip, box}); d > 0 {
		return RetryError{Retry: d}
	}
	_, err := s.pool.Exec(ctx, `INSERT INTO push(box, endpoint) VALUES ($1, $2) ON CONFLICT DO NOTHING`, box[:], endpoint)
	return err
}

// Unsubscribe removes the pair of box and endpoint.
func (s *Service) Unsubscribe(ctx context.Context, box [32]byte, endpoint string) error {
	if !s.opt.Enabled {
		return ErrBad
	}
	_, err := s.pool.Exec(ctx, `DELETE FROM push WHERE box=$1 AND endpoint=$2`, box[:], endpoint)
	return err
}

// db runs f, waiting while the database cannot be reached, as requests do.
func (s *Service) db(f func(ctx context.Context) error) error {
	ctx := context.Background()
	return platform.WaitDB(ctx, s.log, func() error { return f(ctx) })
}

// BoxesDeleted removes the subscriptions of deleted boxes. It waits while
// the database cannot be reached.
func (s *Service) BoxesDeleted(boxes [][32]byte) {
	if len(boxes) == 0 {
		return
	}
	raw := make([][]byte, len(boxes))
	for i := range boxes {
		raw[i] = boxes[i][:]
	}
	if err := s.db(func(ctx context.Context) error {
		_, err := s.pool.Exec(ctx, `DELETE FROM push WHERE box = ANY($1)`, raw)
		return err
	}); err != nil {
		s.log.Error("deleting push subscriptions", "err", err)
	}
	s.mu.Lock()
	for _, b := range boxes {
		delete(s.lastRecord, b)
	}
	s.mu.Unlock()
}

// enqueueLocked queues a job and starts a worker if fewer than workers
// run; false when the queue is full. s.mu is held.
func (s *Service) enqueueLocked(job func()) bool {
	if len(s.queue) >= maxQueue {
		return false
	}
	s.queue = append(s.queue, job)
	if s.running < workers {
		s.running++
		go s.work()
	}
	return true
}

// work runs queued jobs until there are none.
func (s *Service) work() {
	for {
		s.mu.Lock()
		if len(s.queue) == 0 {
			s.running--
			s.mu.Unlock()
			return
		}
		job := s.queue[0]
		s.queue[0] = nil
		s.queue = s.queue[1:]
		s.mu.Unlock()
		job()
	}
}

// OnRecord queues an empty push to every endpoint subscribed to the box,
// except those that online reports as connected. It does not wait.
func (s *Service) OnRecord(box [32]byte, online func(endpoint string) bool) {
	if !s.opt.Enabled {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.queued[box] && s.enqueueLocked(func() { s.pushRecord(box, online) }) {
		s.queued[box] = true
	}
}

func (s *Service) pushRecord(box [32]byte, online func(endpoint string) bool) {
	s.mu.Lock()
	delete(s.queued, box) // a record stored from now on needs a new job
	s.mu.Unlock()
	var eps []string
	if err := s.db(func(ctx context.Context) error {
		rows, err := s.pool.Query(ctx, `SELECT endpoint FROM push WHERE box=$1`, box[:])
		if err == nil {
			eps, err = pgx.CollectRows(rows, pgx.RowTo[string])
		}
		return err
	}); err != nil {
		s.log.Error("reading push subscriptions", "err", err)
		return
	}
	if len(eps) == 0 {
		return
	}
	now := time.Now()
	s.mu.Lock()
	s.lastRecord[box] = now
	if len(s.lastRecord) > maxEndpoints {
		maps.DeleteFunc(s.lastRecord, func(_ [32]byte, t time.Time) bool { return now.Sub(t) > 10*time.Minute })
		if len(s.lastRecord) > maxEndpoints {
			// a device that missed a Pong then gets no push for an
			// earlier record: it reads its boxes when it connects
			clear(s.lastRecord)
		}
	}
	s.mu.Unlock()
	for _, e := range eps {
		if !online(e) {
			s.send(e, false, online)
		}
	}
}

// NotifyIfMissed queues one push to an endpoint whose connection was
// closed for a missing Pong, if records were stored in its boxes after
// since.
func (s *Service) NotifyIfMissed(endpoint string, since time.Time) {
	if !s.opt.Enabled {
		return
	}
	s.mu.Lock()
	s.enqueueLocked(func() { s.notifyIfMissed(endpoint, since) })
	s.mu.Unlock()
}

func (s *Service) notifyIfMissed(endpoint string, since time.Time) {
	var boxes [][]byte
	if err := s.db(func(ctx context.Context) error {
		rows, err := s.pool.Query(ctx, `SELECT box FROM push WHERE endpoint=$1`, endpoint)
		if err == nil {
			boxes, err = pgx.CollectRows(rows, pgx.RowTo[[]byte])
		}
		return err
	}); err != nil {
		s.log.Error("reading push subscriptions", "err", err)
		return
	}
	missed := false
	s.mu.Lock()
	for _, b := range boxes {
		if len(b) != 32 {
			continue
		}
		if t, ok := s.lastRecord[[32]byte(b)]; ok && t.After(since) {
			missed = true
		}
	}
	s.mu.Unlock()
	if missed {
		s.send(endpoint, true, nil)
	}
}

// send queues a push to an endpoint. Unless force is set, a push less than
// s.gap after the previous one to the endpoint is not dropped but
// delayed: it is sent when the gap has passed, once for every record
// stored meanwhile, unless online then reports the endpoint as online
// (that device reads the records itself). online may be nil.
func (s *Service) send(endpoint string, force bool, online func(string) bool) {
	if !s.Acceptable(endpoint) {
		return
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return
	}
	service := origin(u)
	now := time.Now()
	s.mu.Lock()
	if until, ok := s.blocked[service]; ok && now.Before(until) {
		s.mu.Unlock()
		return
	}
	if t, ok := s.lastSent[endpoint]; ok && !force {
		if wait := s.gap - now.Sub(t); wait > 0 {
			if _, ok := s.delayed[endpoint]; !ok {
				time.AfterFunc(wait, func() { s.sendDelayed(endpoint) })
			}
			s.delayed[endpoint] = online // the latest check
			s.mu.Unlock()
			return
		}
	}
	s.lastSent[endpoint] = now
	if len(s.lastSent) > maxEndpoints {
		// only those within the gap matter; if all are, the gap is skipped
		// for some: a push a little early is better than no bound
		maps.DeleteFunc(s.lastSent, func(_ string, t time.Time) bool { return now.Sub(t) >= s.gap })
		if len(s.lastSent) > maxEndpoints {
			clear(s.lastSent)
		}
	}
	s.queueLocked(s.allowedBy(u), push{endpoint, service})
	s.mu.Unlock()
}

// queueLocked puts a push into the lane of a push service and starts a
// sender if fewer than senders run there. s.mu is held.
func (s *Service) queueLocked(host string, p push) {
	l := s.lanes[host]
	if l == nil {
		l = &lane{waiting: map[string]bool{}}
		s.lanes[host] = l
	}
	if l.waiting[p.endpoint] || len(l.queue) >= maxQueue {
		return
	}
	l.waiting[p.endpoint] = true
	l.queue = append(l.queue, p)
	if l.running < senders {
		l.running++
		go s.sendQueued(l)
	}
}

// sendQueued sends the pushes of a lane until there are none.
func (s *Service) sendQueued(l *lane) {
	for {
		s.mu.Lock()
		if len(l.queue) == 0 {
			l.running--
			s.mu.Unlock()
			return
		}
		p := l.queue[0]
		l.queue[0] = push{}
		l.queue = l.queue[1:]
		delete(l.waiting, p.endpoint) // a record stored from now on needs a new push
		blocked := time.Now().Before(s.blocked[p.service])
		s.mu.Unlock()
		switch {
		case blocked: // since the push was queued
		case s.deliver != nil:
			s.deliver(p.endpoint, p.service)
		default:
			s.post(p.endpoint, p.service)
		}
	}
}

// sendDelayed queues the push that send delayed for an endpoint.
func (s *Service) sendDelayed(endpoint string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	online := s.delayed[endpoint]
	delete(s.delayed, endpoint)
	s.enqueueLocked(func() {
		if (online == nil || !online(endpoint)) && s.subscribed(endpoint) {
			s.send(endpoint, false, online)
		}
	})
}

// subscribed reports whether an endpoint still has a subscription: within
// the gap it may have been turned off, its box deleted, or the push service
// may have answered that it expired.
func (s *Service) subscribed(endpoint string) bool {
	if s.pool == nil { // unit tests
		return true
	}
	var ok bool
	if err := s.db(func(ctx context.Context) error {
		return s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM push WHERE endpoint=$1)`, endpoint).Scan(&ok)
	}); err != nil {
		s.log.Error("reading push subscriptions", "err", err)
		return false
	}
	return ok
}

// post makes the HTTP request of a push and handles the answer.
func (s *Service) post(endpoint, service string) {
	jwt, err := s.jwt(service)
	if err != nil {
		s.log.Error("signing a VAPID token", "err", err)
		return
	}
	req, err := http.NewRequest(http.MethodPost, endpoint, nil)
	if err != nil {
		return
	}
	req.ContentLength = 0
	req.Header.Set("TTL", ttl)
	req.Header.Set("Topic", topic)
	// Without it FCM sends the push at normal priority, and Android holds
	// it back while the device sleeps (Doze) until it wakes up.
	req.Header.Set("Urgency", urgency)
	req.Header.Set("Authorization", "vapid t="+jwt+", k="+s.pubB64)
	resp, err := s.client.Do(req)
	if err != nil {
		s.noteFailure(service, err)
		return
	}
	io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
	s.noteStatus(service, resp.StatusCode)
	switch resp.StatusCode {
	case http.StatusNotFound, http.StatusGone, http.StatusForbidden:
		if err := s.db(func(ctx context.Context) error {
			_, err := s.pool.Exec(ctx, `DELETE FROM push WHERE endpoint=$1`, endpoint)
			return err
		}); err != nil {
			s.log.Error("deleting an expired push subscription", "err", err)
		}
	case http.StatusTooManyRequests:
		wait := time.Minute
		if v, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && v > 0 {
			wait = time.Duration(v) * time.Second
		} else if t, err := http.ParseTime(resp.Header.Get("Retry-After")); err == nil {
			wait = time.Until(t)
		}
		s.mu.Lock()
		s.blockLocked(service, wait)
		s.mu.Unlock()
	}
}

// blockLocked sends a push service nothing for a while. s.mu is held.
func (s *Service) blockLocked(service string, wait time.Duration) {
	now := time.Now()
	if len(s.blocked) >= maxServices {
		maps.DeleteFunc(s.blocked, func(_ string, until time.Time) bool { return now.After(until) })
		if len(s.blocked) >= maxServices {
			clear(s.blocked) // they are asked to wait again
		}
	}
	s.blocked[service] = now.Add(wait)
}

// noteFailure counts the requests in a row to which a push service gave no
// answer, and lets it rest after maxFailures. It logs that once, until the
// service answers again: without it, a network that blocks a push service
// shows only as notifications that never come.
func (s *Service) noteFailure(service string, err error) {
	// the text of the outer error holds the endpoint, which identifies a device
	if e, ok := errors.AsType[*url.Error](err); ok {
		err = e.Err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.failed) >= maxServices {
		clear(s.failed)
	}
	s.failed[service]++
	if s.failed[service] < maxFailures {
		return
	}
	if s.failed[service] == maxFailures {
		s.log.Warn("a push service cannot be reached", "service", service, "err", err)
	}
	s.blockLocked(service, pauseFor)
}

// noteStatus logs the status of a push service that refuses pushes, once
// until it accepts one or answers something else: without it a wrong key
// or clock shows only as notifications that never come. The endpoint is
// left out of the log: it identifies a device.
func (s *Service) noteStatus(service string, status int) {
	s.mu.Lock()
	delete(s.failed, service) // it answered
	s.mu.Unlock()
	switch status {
	case http.StatusNotFound, http.StatusGone, http.StatusTooManyRequests:
		return // an expired subscription, or a request to wait
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if status >= 200 && status < 300 {
		delete(s.refused, service)
		return
	}
	if s.refused[service] != status {
		if len(s.refused) >= maxServices {
			clear(s.refused) // only a log line repeats
		}
		s.refused[service] = status
		s.log.Warn("a push service refuses pushes", "service", service, "status", status)
	}
}

// origin is the origin of an acceptable endpoint (RFC 6454: lower case,
// no default port): the aud of its VAPID token and the key of a push
// service that asked to wait.
func origin(u *url.URL) string {
	return "https://" + strings.TrimSuffix(strings.ToLower(u.Host), ":443")
}

func (s *Service) jwt(aud string) (string, error) {
	now := time.Now()
	s.mu.Lock()
	if c, ok := s.jwts[aud]; ok && now.Before(c.until) {
		s.mu.Unlock()
		return c.token, nil
	}
	s.mu.Unlock()
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"typ":"JWT","alg":"ES256"}`))
	claims, _ := json.Marshal(map[string]any{"aud": aud, "exp": now.Add(12 * time.Hour).Unix(), "sub": s.opt.Subject})
	signing := header + "." + base64.RawURLEncoding.EncodeToString(claims)
	digest := sha256.Sum256([]byte(signing))
	r, sg, err := ecdsa.Sign(rand.Reader, s.key, digest[:])
	if err != nil {
		return "", err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	sg.FillBytes(sig[32:])
	tok := signing + "." + base64.RawURLEncoding.EncodeToString(sig)
	s.mu.Lock()
	if len(s.jwts) >= maxServices {
		maps.DeleteFunc(s.jwts, func(_ string, c cachedJWT) bool { return !now.Before(c.until) })
		if len(s.jwts) >= maxServices {
			clear(s.jwts) // made again when needed
		}
	}
	s.jwts[aud] = cachedJWT{token: tok, until: now.Add(time.Hour)}
	s.mu.Unlock()
	return tok, nil
}
