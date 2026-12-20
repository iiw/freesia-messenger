package platform

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"log/slog"
	"os"
	"sync"
	"time"
)

// certReloader rereads certificate files when they change.
type certReloader struct {
	cert, key string
	mu        sync.Mutex
	current   *tls.Certificate
	mtime     time.Time
	checked   time.Time
	err       error // why the files could not be read the last time
}

// get returns the certificate for a handshake. Files that cannot be read,
// for example halfway through being replaced, keep the old one.
func (r *certReloader) get(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	c, err := r.read()
	if c != nil {
		return c, nil
	}
	return nil, err
}

// read returns the certificate, and the error of the last reading beside
// it when that failed.
func (r *certReloader) read() (*tls.Certificate, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.current != nil && time.Since(r.checked) < 10*time.Second {
		return r.current, r.err
	}
	r.checked = time.Now()
	mt, err := latestMtime(r.cert, r.key)
	if err == nil && r.current != nil && !mt.After(r.mtime) {
		r.err = nil
		return r.current, nil
	}
	if err == nil {
		var c tls.Certificate
		if c, err = tls.LoadX509KeyPair(r.cert, r.key); err == nil {
			r.current, r.mtime = &c, mt
		}
	}
	r.err = err
	return r.current, err
}

func latestMtime(files ...string) (time.Time, error) {
	var t time.Time
	for _, f := range files {
		st, err := os.Stat(f)
		if err != nil {
			return t, err
		}
		if st.ModTime().After(t) {
			t = st.ModTime()
		}
	}
	return t, nil
}

// certCheck is how often certWatch looks at the certificate. Let's Encrypt
// allows five failed attempts an hour for a domain.
const certCheck = 15 * time.Minute

// certWatch tells the operator in the log what becomes of the certificate:
// a server without a valid one runs, and no client can connect. It asks for
// the certificate itself, so that a fault shows at the start and not with
// the first client, and so that the log never depends on what strangers
// send in their handshakes.
type certWatch struct {
	get    func() (*tls.Certificate, error) // both, when an old certificate stays in use
	log    *slog.Logger
	until  time.Time // the end of the certificate last named in the log
	warned time.Time // when the log last heard that it ends soon
}

func (w *certWatch) run(ctx context.Context) {
	t := time.NewTicker(certCheck)
	defer t.Stop()
	for {
		w.check(time.Now())
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (w *certWatch) check(now time.Time) {
	c, err := w.get()
	if err != nil {
		msg := "no TLS certificate: clients cannot connect"
		if c != nil {
			msg = "the TLS certificate files cannot be read: the old certificate stays in use"
		}
		w.log.Error(msg, "err", err)
	}
	if c == nil {
		return
	}
	leaf := c.Leaf
	if leaf == nil {
		if leaf, err = x509.ParseCertificate(c.Certificate[0]); err != nil {
			w.log.Error("TLS certificate", "err", err)
			return
		}
	}
	if !leaf.NotAfter.Equal(w.until) {
		w.until, w.warned = leaf.NotAfter, time.Time{}
		w.log.Info("TLS certificate", "valid_until", leaf.NotAfter.UTC().Format(time.RFC3339))
	}
	// Certificates are renewed with about a third of their time left, so
	// less than a sixth means that the renewal fails.
	expired := now.After(leaf.NotAfter)
	told := now.Sub(w.warned) < 24*time.Hour && expired == w.warned.After(leaf.NotAfter)
	if told || now.Before(leaf.NotAfter.Add(-leaf.NotAfter.Sub(leaf.NotBefore)/6)) {
		return
	}
	w.warned = now
	if expired {
		w.log.Error("the TLS certificate has expired: clients cannot connect")
	} else {
		w.log.Warn("the TLS certificate ends soon and has not been renewed")
	}
}
