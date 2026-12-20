// Package admin serves the REST API for the server operator on a separate
// port: invite codes and a summary of the server. It never exposes boxes,
// tokens or records.
package admin

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/iiw/freesia-messenger/server/internal/invite"
	"github.com/iiw/freesia-messenger/server/internal/platform"
)

// Stats is the server summary.
type Stats struct {
	invite.Totals
	Boxes         int64 `json:"boxes"`
	DatabaseBytes int64 `json:"database_bytes"`
	Connections   int   `json:"connections"`
}

// Deps are the sources of the summary.
type Deps struct {
	Invites      *invite.Service
	CountBoxes   func(context.Context) (int64, error)
	DatabaseSize func(context.Context) (int64, error)
	Connections  func() int
}

// Handler is the admin API.
type Handler struct {
	token []byte
	deps  Deps
	log   *slog.Logger
	fails *platform.IPLimiter
	mux   *http.ServeMux
}

// New creates the handler. token must not be empty.
func New(token string, deps Deps, log *slog.Logger) *Handler {
	h := &Handler{token: []byte(token), deps: deps, log: log,
		fails: platform.NewLimiter[netip.Addr](5, time.Minute, 10), mux: http.NewServeMux()}
	h.mux.HandleFunc("POST /admin/v1/invites", h.create)
	h.mux.HandleFunc("GET /admin/v1/invites", h.list)
	h.mux.HandleFunc("GET /admin/v1/invites/{id}", h.get)
	h.mux.HandleFunc("PATCH /admin/v1/invites/{id}", h.update)
	h.mux.HandleFunc("DELETE /admin/v1/invites/{id}", h.delete)
	h.mux.HandleFunc("GET /admin/v1/stats", h.stats)
	return h
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

// ServeHTTP checks the Bearer token in constant time and limits failed
// attempts.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ip := netip.Addr{}
	if ap, err := netip.ParseAddrPort(r.RemoteAddr); err == nil {
		ip = ap.Addr()
	}
	if h.fails.Wait(ip) > 0 {
		fail(w, http.StatusTooManyRequests, "too many failed attempts")
		return
	}
	got, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || subtle.ConstantTimeCompare([]byte(got), h.token) != 1 {
		h.fails.Take(ip)
		fail(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1<<16)
	if _, pattern := h.mux.Handler(r); pattern == "" {
		// No route: the mux would answer in plain text. Take its status
		// and Allow header, and answer in JSON like every other error.
		m := &muxAnswer{h: http.Header{}}
		h.mux.ServeHTTP(m, r)
		if allow := m.h.Get("Allow"); allow != "" {
			w.Header().Set("Allow", allow)
		}
		if m.status == http.StatusMethodNotAllowed {
			fail(w, http.StatusMethodNotAllowed, "method not allowed")
		} else {
			fail(w, http.StatusNotFound, "not found")
		}
		return
	}
	h.mux.ServeHTTP(w, r)
}

// muxAnswer keeps the status and headers of the mux's own answer and
// drops its plain-text body.
type muxAnswer struct {
	h      http.Header
	status int
}

func (m *muxAnswer) Header() http.Header { return m.h }
func (m *muxAnswer) WriteHeader(code int) {
	if m.status == 0 {
		m.status = code
	}
}
func (m *muxAnswer) Write(b []byte) (int, error) {
	m.WriteHeader(http.StatusOK)
	return len(b), nil
}

// do runs f, waiting while the database cannot be reached, and answers an
// error. A write whose outcome is unknown gets no answer: the connection is
// dropped, and the operator checks with invite list.
func (h *Handler) do(w http.ResponseWriter, r *http.Request, f func(context.Context) error) bool {
	ctx := r.Context()
	err := platform.WaitDB(ctx, h.log, func() error { return f(ctx) })
	switch {
	case err == nil:
		return true
	case errors.Is(err, platform.ErrOutcomeUnknown):
		h.log.Warn("admin request: " + err.Error())
		panic(http.ErrAbortHandler)
	case ctx.Err() != nil:
		// The client is gone.
	case errors.Is(err, invite.ErrNotFound):
		fail(w, http.StatusNotFound, "not found")
	case errors.Is(err, invite.ErrInvalid):
		fail(w, http.StatusBadRequest, "invalid quota")
	default:
		h.log.Error("admin request failed", "err", err)
		fail(w, http.StatusInternalServerError, "internal error")
	}
	return false
}

func pathID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id < 1 {
		fail(w, http.StatusBadRequest, "invalid id")
		return 0, false
	}
	return id, true
}

type createBody struct {
	Note     string `json:"note"`
	MaxBoxes *int64 `json:"max_boxes"`
	MaxBytes *int64 `json:"max_bytes"`
}

func (h *Handler) create(w http.ResponseWriter, r *http.Request) {
	var b createBody
	if r.ContentLength != 0 {
		if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
			fail(w, http.StatusBadRequest, "invalid JSON body")
			return
		}
	}
	var inv invite.Invite
	if !h.do(w, r, func(ctx context.Context) (err error) {
		inv, err = h.deps.Invites.Create(ctx, b.Note, b.MaxBoxes, b.MaxBytes)
		return err
	}) {
		return
	}
	writeJSON(w, http.StatusCreated, inv)
}

func (h *Handler) list(w http.ResponseWriter, r *http.Request) {
	after, limit := int64(0), 100
	if v := r.URL.Query().Get("after"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < 0 {
			fail(w, http.StatusBadRequest, "invalid after")
			return
		}
		after = n
	}
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 1000 {
			fail(w, http.StatusBadRequest, "limit must be from 1 to 1000")
			return
		}
		limit = n
	}
	var invs []invite.Invite
	if !h.do(w, r, func(ctx context.Context) (err error) {
		invs, err = h.deps.Invites.List(ctx, after, limit)
		return err
	}) {
		return
	}
	writeJSON(w, http.StatusOK, invs)
}

func (h *Handler) get(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var inv invite.Invite
	if !h.do(w, r, func(ctx context.Context) (err error) {
		inv, err = h.deps.Invites.Get(ctx, id)
		return err
	}) {
		return
	}
	writeJSON(w, http.StatusOK, inv)
}

type patchBody struct {
	Note     *string `json:"note"`
	MaxBoxes *int64  `json:"max_boxes"`
	MaxBytes *int64  `json:"max_bytes"`
	Enabled  *bool   `json:"enabled"`
}

func (h *Handler) update(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	var b patchBody
	if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
		fail(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	var inv invite.Invite
	if !h.do(w, r, func(ctx context.Context) (err error) {
		inv, err = h.deps.Invites.Update(ctx, id,
			invite.Patch{Note: b.Note, MaxBoxes: b.MaxBoxes, MaxBytes: b.MaxBytes, Enabled: b.Enabled})
		return err
	}) {
		return
	}
	writeJSON(w, http.StatusOK, inv)
}

func (h *Handler) delete(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r)
	if !ok {
		return
	}
	if !h.do(w, r, func(ctx context.Context) error { return h.deps.Invites.Delete(ctx, id) }) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) stats(w http.ResponseWriter, r *http.Request) {
	var s Stats
	if !h.do(w, r, func(ctx context.Context) (err error) {
		if s.Totals, err = h.deps.Invites.Totals(ctx); err != nil {
			return err
		}
		if s.Boxes, err = h.deps.CountBoxes(ctx); err != nil {
			return err
		}
		s.DatabaseBytes, err = h.deps.DatabaseSize(ctx)
		return err
	}) {
		return
	}
	s.Connections = h.deps.Connections()
	writeJSON(w, http.StatusOK, s)
}
