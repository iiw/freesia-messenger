// Package invite owns invite codes and their quotas. A box can only be
// created with an enabled code; every box and every stored byte counts
// against the code its box was created with.
//
// The counters boxes and bytes are updated by the box module inside its
// put and del transactions (docs/architecture.md, 2.1); this module alone
// creates, changes and deletes codes.
package invite

import (
	"context"
	"crypto/rand"
	"embed"
	"errors"
	"strings"

	"github.com/iiw/freesia-messenger/server/internal/platform"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed migrations/*.sql
var migrationFiles embed.FS

// Migrations returns the module's SQL migrations.
func Migrations() platform.Migrations {
	return platform.Migrations{Module: "invite", Files: migrationFiles}
}

// Invite is an invite code with its quota usage. Code is set only in the
// answer to Create.
type Invite struct {
	ID       int64  `json:"id"`
	Code     string `json:"code,omitempty"`
	Note     string `json:"note"`
	MaxBoxes int64  `json:"max_boxes"`
	MaxBytes int64  `json:"max_bytes"`
	Enabled  bool   `json:"enabled"`
	Boxes    int64  `json:"boxes"`
	Bytes    int64  `json:"bytes"`
	Created  int64  `json:"created"`
}

// Patch lists the fields to change; nil fields stay.
type Patch struct {
	Note     *string
	MaxBoxes *int64
	MaxBytes *int64
	Enabled  *bool
}

// Deleted is published while a code is being deleted, after it was
// disabled and before its row is removed: the box module deletes every box
// created with the code. If that fails, the boxes still refer to the code
// and its row cannot be removed: Delete fails and can be repeated.
type Deleted struct{ ID int64 }

// ErrNotFound means that no code has the given id.
var ErrNotFound = errors.New("invite code not found")

// ErrInvalid means that a quota value is out of range.
var ErrInvalid = errors.New("invalid quota")

// Service manages invite codes.
type Service struct {
	pool            *pgxpool.Pool
	bus             *platform.Bus
	defaultMaxBoxes int64
	defaultMaxBytes int64
}

// New creates the service.
func New(pool *pgxpool.Pool, bus *platform.Bus, defaultMaxBoxes, defaultMaxBytes int64) *Service {
	return &Service{pool: pool, bus: bus, defaultMaxBoxes: defaultMaxBoxes, defaultMaxBytes: defaultMaxBytes}
}

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// Normalize removes hyphens and white space, upper-cases letters and maps
// O to 0 and I, L to 1. It reports false unless the result is exactly 20
// characters of the Crockford base32 alphabet (draft, section "Invite
// Codes and Quotas").
func Normalize(code string) (string, bool) {
	var b strings.Builder
	for i := 0; i < len(code); i++ {
		c := code[i]
		switch {
		case c == '-' || c == ' ' || c == '\t' || c == '\r' || c == '\n':
			continue
		case c >= 'a' && c <= 'z':
			c -= 'a' - 'A'
		}
		switch c {
		case 'O':
			c = '0'
		case 'I', 'L':
			c = '1'
		}
		if strings.IndexByte(alphabet, c) < 0 {
			return "", false
		}
		b.WriteByte(c)
		if b.Len() > 20 {
			return "", false
		}
	}
	if b.Len() != 20 {
		return "", false
	}
	return b.String(), true
}

// Hash returns H(normalised code, 32, "") for a code as entered, or false
// if it is not a valid code.
func Hash(code string) ([]byte, bool) {
	n, ok := Normalize(code)
	if !ok {
		return nil, false
	}
	return platform.Hash32([]byte(n)), true
}

// Valid reports whether a code as entered matches an enabled code.
func (s *Service) Valid(ctx context.Context, code string) (bool, error) {
	h, ok := Hash(code)
	if !ok {
		return false, nil
	}
	var enabled bool
	err := s.pool.QueryRow(ctx, `SELECT enabled FROM invites WHERE code_hash=$1`, h).Scan(&enabled)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return enabled, err
}

// Display formats a normalised code in groups of five characters.
func Display(n string) string {
	return n[0:5] + "-" + n[5:10] + "-" + n[10:15] + "-" + n[15:20]
}

func generate() string {
	var raw [20]byte
	rand.Read(raw[:])
	b := make([]byte, 20)
	for i, r := range raw {
		b[i] = alphabet[r&31] // 256 is a multiple of 32: no bias
	}
	return string(b)
}

const columns = `id, note, max_boxes, max_bytes, enabled, boxes, bytes, created`

func scan(row pgx.Row) (Invite, error) {
	var i Invite
	err := row.Scan(&i.ID, &i.Note, &i.MaxBoxes, &i.MaxBytes, &i.Enabled, &i.Boxes, &i.Bytes, &i.Created)
	if errors.Is(err, pgx.ErrNoRows) {
		return i, ErrNotFound
	}
	return i, err
}

func validQuota(v *int64) bool { return v == nil || (*v >= 0 && *v <= platform.MaxInt) }

// Create issues a new code. Omitted quotas take the configured defaults.
func (s *Service) Create(ctx context.Context, note string, maxBoxes, maxBytes *int64) (Invite, error) {
	if !validQuota(maxBoxes) || !validQuota(maxBytes) {
		return Invite{}, ErrInvalid
	}
	mb, mB := s.defaultMaxBoxes, s.defaultMaxBytes
	if maxBoxes != nil {
		mb = *maxBoxes
	}
	if maxBytes != nil {
		mB = *maxBytes
	}
	code := generate()
	inv, err := scan(s.pool.QueryRow(ctx, `INSERT INTO invites(code_hash, note, max_boxes, max_bytes, created)
		VALUES ($1, $2, $3, $4, $5) RETURNING `+columns,
		platform.Hash32([]byte(code)), note, mb, mB, platform.NowMS()))
	if err != nil {
		// A code that may exist but was never shown is not reported as
		// created or as failed.
		return Invite{}, platform.WriteResult(err)
	}
	inv.Code = Display(code)
	return inv, nil
}

// List returns up to limit codes with an id greater than after.
func (s *Service) List(ctx context.Context, after int64, limit int) ([]Invite, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+columns+` FROM invites WHERE id > $1 ORDER BY id LIMIT $2`, after, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Invite{}
	for rows.Next() {
		i, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, i)
	}
	return out, rows.Err()
}

// Get returns one code.
func (s *Service) Get(ctx context.Context, id int64) (Invite, error) {
	return scan(s.pool.QueryRow(ctx, `SELECT `+columns+` FROM invites WHERE id = $1`, id))
}

// Update changes a code's note, quotas or state.
func (s *Service) Update(ctx context.Context, id int64, p Patch) (Invite, error) {
	if !validQuota(p.MaxBoxes) || !validQuota(p.MaxBytes) {
		return Invite{}, ErrInvalid
	}
	return scan(s.pool.QueryRow(ctx, `UPDATE invites SET
		note = COALESCE($2, note),
		max_boxes = COALESCE($3, max_boxes),
		max_bytes = COALESCE($4, max_bytes),
		enabled = COALESCE($5, enabled)
		WHERE id = $1 RETURNING `+columns, id, p.Note, p.MaxBoxes, p.MaxBytes, p.Enabled))
}

// Delete deletes a code together with every box created with it. The code
// is disabled first, so no box can be created or written while its boxes
// are deleted. Irreversible, so it is finished even if the client that
// asked leaves meanwhile.
func (s *Service) Delete(ctx context.Context, id int64) error {
	tag, err := s.pool.Exec(ctx, `UPDATE invites SET enabled = FALSE WHERE id = $1`, id)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	ctx = context.WithoutCancel(ctx)
	platform.Publish(s.bus, Deleted{ID: id})
	_, err = s.pool.Exec(ctx, `DELETE FROM invites WHERE id = $1`, id)
	return platform.WriteResult(err)
}

// Totals is the summary of all codes.
type Totals struct {
	Codes      int64 `json:"codes"`
	Bytes      int64 `json:"bytes"`
	QuotaBytes int64 `json:"quota_bytes"`
	QuotaBoxes int64 `json:"quota_boxes"`
}

// Totals sums the codes, their usage and their quotas.
func (s *Service) Totals(ctx context.Context) (Totals, error) {
	var t Totals
	err := s.pool.QueryRow(ctx, `SELECT count(*), COALESCE(sum(bytes),0)::BIGINT,
		COALESCE(sum(max_bytes),0)::BIGINT, COALESCE(sum(max_boxes),0)::BIGINT FROM invites`).
		Scan(&t.Codes, &t.Bytes, &t.QuotaBytes, &t.QuotaBoxes)
	return t, err
}
