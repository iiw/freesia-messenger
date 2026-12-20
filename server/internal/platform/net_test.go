package platform

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"golang.org/x/crypto/acme/autocert"
)

type mapCache map[string][]byte

func (c mapCache) Get(_ context.Context, k string) ([]byte, error) {
	if v, ok := c[k]; ok {
		return v, nil
	}
	return nil, autocert.ErrCacheMiss
}
func (c mapCache) Put(_ context.Context, k string, v []byte) error { c[k] = v; return nil }
func (c mapCache) Delete(_ context.Context, k string) error        { delete(c, k); return nil }

// Port 80 in autocert mode answers the domain check and redirects the
// rest, with nothing that shows Go.
func TestPort80IsQuiet(t *testing.T) {
	m := &autocert.Manager{
		Prompt:     autocert.AcceptTOS,
		HostPolicy: autocert.HostWhitelist("chat.example.org"),
		Cache:      mapCache{"tok+http-01": []byte("tok.thumb")},
	}
	h := port80(m, "chat.example.org")
	do := func(method, host, path string) (*http.Response, string) {
		r := httptest.NewRequest(method, "http://"+host+path, nil)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		res := w.Result()
		b, _ := io.ReadAll(res.Body)
		return res, string(b)
	}
	goTraces := []string{"acme", "autocert", "Found", "HTTPS", "cache", "<a href"}
	quiet := func(what, body string) {
		t.Helper()
		for _, s := range goTraces {
			if strings.Contains(body, s) {
				t.Errorf("%s: body %q shows %q", what, body, s)
			}
		}
	}

	res, body := do("GET", "chat.example.org", "/.well-known/acme-challenge/tok")
	if res.StatusCode != 200 || body != "tok.thumb" {
		t.Errorf("known token: %d %q", res.StatusCode, body)
	}
	for _, c := range []struct{ method, host, path string }{
		{"GET", "chat.example.org", "/.well-known/acme-challenge/missing"},
		{"GET", "other.example.org", "/.well-known/acme-challenge/tok"},
		{"POST", "chat.example.org", "/.well-known/acme-challenge/missing"},
	} {
		res, body := do(c.method, c.host, c.path)
		if res.StatusCode != 404 || body != "" {
			t.Errorf("%v: %d %q, want an empty 404", c, res.StatusCode, body)
		}
		quiet(c.path, body)
	}
	for _, method := range []string{"GET", "HEAD", "POST", "PUT"} {
		res, body := do(method, "evil.example.net:8080", "/some/path?q=1")
		if res.StatusCode != http.StatusMovedPermanently || body != "" {
			t.Errorf("%s: %d %q, want an empty 301", method, res.StatusCode, body)
		}
		if loc := res.Header.Get("Location"); loc != "https://chat.example.org/some/path?q=1" {
			t.Errorf("%s: Location %q", method, loc)
		}
		quiet(method, body)
	}
}
