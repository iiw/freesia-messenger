// Package box owns boxes and their records: the commands put, get and
// del of the protocol, box creation with an invite code, token and owner
// checks, quotas, and raising heads after a restore from a backup.
package box

import (
	"bytes"
	"context"
	"crypto/subtle"
	"embed"
	"errors"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/iiw/freesia-messenger/server/internal/invite"
	"github.com/iiw/freesia-messenger/server/internal/platform"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed migrations/*.sql
var migrationFiles embed.FS

// Migrations returns the module's SQL migrations; they need the invite
// module's tables.
func Migrations() platform.Migrations {
	return platform.Migrations{Module: "box", Files: migrationFiles}
}

// MaxRecord is the largest record the server accepts.
const MaxRecord = 1048576

// MaxGetBytes is the byte budget of the records in one answer to get.
const MaxGetBytes = 8 << 20

// Error is a protocol error code.
type Error string

func (e Error) Error() string { return string(e) }

// Protocol error codes.
const (
	ErrBad      Error = "bad"
	ErrDenied   Error = "denied"
	ErrNotFound Error = "notfound"
	ErrConflict Error = "conflict"
	ErrTooLarge Error = "toolarge"
	ErrLimit    Error = "limit"
	ErrInvite   Error = "invite"
)

// ErrBusy: the records of the box are held by the deletion of its invite
// code, which can take minutes. A del does not wait for them with a
// connection of the pool: a few such dels would leave none for anybody
// else. It is answered limit, to be sent again after BusyRetry.
var ErrBusy = errors.New("box: its records are being deleted with its invite code")

// BusyRetry is the retry of the limit answer to ErrBusy.
const BusyRetry = 5 * time.Second

// recordsWait is how long a del waits for the lock on a record. Records
// are locked by nothing but deletions; the dels of one box come one after
// another (locks), so only the deletion of an invite code makes one wait.
const recordsWait = "100ms"

// RecordAppended is published after a record is stored, in increasing
// order of seq for each box.
type RecordAppended struct {
	Box    [32]byte
	Seq    int64
	TS     int64
	Data   []byte
	Origin any // the connection that stored it, as passed in PutRequest
}

// BoxesDeleted is published after boxes were deleted.
type BoxesDeleted struct{ Boxes [][32]byte }

// PutRequest is a put command.
type PutRequest struct {
	Box    [32]byte
	Token  [32]byte
	Expect *int64
	Invite *string
	Owner  *[32]byte
	Record []byte
	Origin any
}

// PutResult is the answer to a put.
type PutResult struct{ Seq, Gen int64 }

// Record is a stored record.
type Record struct {
	Seq, TS int64
	Data    []byte
}

// GetResult is the answer to a get.
type GetResult struct {
	Records []Record
	Head    int64
	Gen     int64
	More    bool
	Need    int // the size of the next record, when it is larger than maxBytes; no records then
}

// Service implements the box commands.
type Service struct {
	pool         *pgxpool.Pool
	bus          *platform.Bus
	log          *slog.Logger
	storageLimit int64
	locks        keyLocks[[32]byte]
	inviteLocks  keyLocks[int64] // one deletion of a code at a time
	large        chan struct{}   // holds a value for each large deletion that runs
}

// New creates the service. storageLimit is the server-wide limit on the
// bytes of all records, 0 for none.
func New(pool *pgxpool.Pool, bus *platform.Bus, storageLimit int64, log *slog.Logger) *Service {
	return &Service{pool: pool, bus: bus, log: log, storageLimit: storageLimit,
		large: make(chan struct{}, max(1, pool.Config().MaxConns/2))}
}

// InviteDeleted deletes every box created with a code that is being
// deleted; it handles invite.Deleted. Like a request, the deletion waits
// while the database cannot be reached.
func (s *Service) InviteDeleted(e invite.Deleted) {
	ctx := context.Background()
	// An operator whose deletion seemed to hang runs it again: the rerun
	// waits here, not for the records' locks with a connection of the pool
	// (a reader of the review 17 fix).
	defer s.inviteLocks.lock(e.ID)()
	// the boxes deleted by every attempt: one whose commit was lost may
	// have deleted them, and then the next attempt finds none
	var all [][32]byte
	err := platform.WaitDB(ctx, s.log, func() error {
		ids, err := s.deleteInvite(ctx, e.ID)
		all = append(all, ids...)
		return err
	})
	if err != nil {
		s.log.Error("deleting the boxes of an invite code", "err", err)
		return
	}
	slices.SortFunc(all, func(a, b [32]byte) int { return bytes.Compare(a[:], b[:]) })
	if all = slices.Compact(all); len(all) > 0 {
		platform.Publish(s.bus, BoxesDeleted{Boxes: all})
	}
}

// keyLocks serialises work per key inside this process: puts and
// deletions per box, so that RecordAppended events leave in seq order (the
// row lock in the database does the same between transactions), and
// deletions per invite code. Each key has a lock of its own, kept while
// somebody holds it or waits for it: a deletion can take minutes, and no
// other key may wait for it.
type keyLocks[K comparable] struct {
	mu   sync.Mutex
	held map[K]*keyLock
}

type keyLock struct {
	mu    sync.Mutex
	users int
}

// lock locks a box and returns the function that unlocks it.
func (l *keyLocks[K]) lock(id K) (unlock func()) {
	l.mu.Lock()
	b := l.held[id]
	if b == nil {
		if l.held == nil {
			l.held = map[K]*keyLock{}
		}
		b = &keyLock{}
		l.held[id] = b
	}
	b.users++
	l.mu.Unlock()
	b.mu.Lock()
	return func() {
		b.mu.Unlock()
		l.mu.Lock()
		if b.users--; b.users == 0 {
			delete(l.held, id)
		}
		l.mu.Unlock()
	}
}

// tokenMatches compares the hash of a token with a stored hash in constant
// time (draft, section "Token Hashes").
func tokenMatches(token [32]byte, hash []byte) bool {
	return subtle.ConstantTimeCompare(platform.Hash32(token[:]), hash) == 1
}

// Auth is what Authenticate learns about a box and a token.
type Auth struct {
	Exists bool  // the box exists
	Match  bool  // and the token matches
	Head   int64 // its head
}

// Authenticate checks a box's token, for the acceptance of a connection's
// first request and for commands of other modules.
func (s *Service) Authenticate(ctx context.Context, id, token [32]byte) (Auth, error) {
	var hash []byte
	var a Auth
	err := s.pool.QueryRow(ctx, `SELECT token_hash, head FROM boxes WHERE id=$1`, id[:]).Scan(&hash, &a.Head)
	if errors.Is(err, pgx.ErrNoRows) {
		return Auth{}, nil
	}
	if err != nil {
		return Auth{}, err
	}
	a.Exists, a.Match = true, tokenMatches(token, hash)
	return a, nil
}

// Put stores a record, creating the box with an invite code if needed.
// The checks follow the order of the protocol draft, section "put: Store
// a Record". An error of platform.DBUnavailable left nothing behind;
// platform.ErrOutcomeUnknown means that the record may have been stored.
func (s *Service) Put(ctx context.Context, r PutRequest) (PutResult, error) {
	if len(r.Record) == 0 {
		return PutResult{}, ErrBad
	}
	if len(r.Record) > MaxRecord {
		return PutResult{}, ErrTooLarge
	}
	defer s.locks.lock(r.Box)()
	var res PutResult
	var ts int64
	for attempt := 0; ; attempt++ {
		err := platform.WriteTx(ctx, s.pool, func(tx pgx.Tx) error {
			var err error
			res, ts, err = s.put(ctx, tx, r)
			return err
		})
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" && attempt == 0 {
			continue // the box was created concurrently: try again as an existing box
		}
		if errors.Is(err, platform.ErrOutcomeUnknown) &&
			s.landed(ctx, `SELECT EXISTS(SELECT 1 FROM records WHERE box=$1 AND seq=$2)`, r.Box[:], res.Seq) {
			// the record was stored: it still reaches subscribers and push,
			// though the request gets no answer
			platform.Publish(s.bus, RecordAppended{Box: r.Box, Seq: res.Seq, TS: ts, Data: r.Record, Origin: r.Origin})
		}
		if err != nil {
			return PutResult{}, err
		}
		break
	}
	platform.Publish(s.bus, RecordAppended{Box: r.Box, Seq: res.Seq, TS: ts, Data: r.Record, Origin: r.Origin})
	return res, nil
}

func (s *Service) put(ctx context.Context, tx pgx.Tx, r PutRequest) (PutResult, int64, error) {
	size := int64(len(r.Record))
	ts := platform.NowMS()
	var gen, inv, head int64
	var tokenHash []byte
	err := tx.QueryRow(ctx, `SELECT gen, token_hash, invite, head FROM boxes WHERE id=$1 FOR UPDATE`, r.Box[:]).
		Scan(&gen, &tokenHash, &inv, &head)
	switch {
	case err == nil:
		if !tokenMatches(r.Token, tokenHash) {
			return PutResult{}, 0, ErrDenied
		}
		var enabled bool
		var maxBytes, bytes int64
		if err := tx.QueryRow(ctx, `SELECT enabled, max_bytes, bytes FROM invites WHERE id=$1 FOR UPDATE`, inv).
			Scan(&enabled, &maxBytes, &bytes); err != nil {
			return PutResult{}, 0, err
		}
		if !enabled {
			return PutResult{}, 0, ErrInvite
		}
		if r.Expect != nil && *r.Expect != head {
			return PutResult{}, 0, ErrConflict
		}
		if bytes+size > maxBytes {
			return PutResult{}, 0, ErrLimit
		}
		if err := s.checkStorage(ctx, tx, size); err != nil {
			return PutResult{}, 0, err
		}
		seq := head + 1
		if _, err := tx.Exec(ctx, `INSERT INTO records(box, seq, ts, size, data) VALUES ($1,$2,$3,$4,$5)`,
			r.Box[:], seq, ts, size, r.Record); err != nil {
			return PutResult{}, 0, err
		}
		if _, err := tx.Exec(ctx, `UPDATE boxes SET head=$2, bytes=bytes+$3 WHERE id=$1`, r.Box[:], seq, size); err != nil {
			return PutResult{}, 0, err
		}
		if _, err := tx.Exec(ctx, `UPDATE invites SET bytes=bytes+$2 WHERE id=$1`, inv, size); err != nil {
			return PutResult{}, 0, err
		}
		return PutResult{Seq: seq, Gen: gen}, ts, nil

	case errors.Is(err, pgx.ErrNoRows):
		if r.Invite == nil {
			return PutResult{}, 0, ErrNotFound
		}
		codeHash, ok := invite.Hash(*r.Invite)
		if !ok {
			return PutResult{}, 0, ErrInvite
		}
		var enabled bool
		var maxBoxes, boxes, maxBytes, bytes int64
		err := tx.QueryRow(ctx, `SELECT id, enabled, max_boxes, boxes, max_bytes, bytes FROM invites
			WHERE code_hash=$1 FOR UPDATE`, codeHash).Scan(&inv, &enabled, &maxBoxes, &boxes, &maxBytes, &bytes)
		if errors.Is(err, pgx.ErrNoRows) || err == nil && !enabled {
			return PutResult{}, 0, ErrInvite
		}
		if err != nil {
			return PutResult{}, 0, err
		}
		if r.Expect != nil && *r.Expect != 0 {
			return PutResult{}, 0, ErrConflict
		}
		if boxes+1 > maxBoxes || bytes+size > maxBytes {
			return PutResult{}, 0, ErrLimit
		}
		if err := s.checkStorage(ctx, tx, size); err != nil {
			return PutResult{}, 0, err
		}
		var ownerHash []byte
		if r.Owner != nil {
			ownerHash = platform.Hash32(r.Owner[:])
		}
		gen = platform.RandomGeneration()
		if _, err := tx.Exec(ctx, `INSERT INTO boxes(id, gen, token_hash, owner_hash, invite, head, bytes, created)
			VALUES ($1,$2,$3,$4,$5,1,$6,$7)`,
			r.Box[:], gen, platform.Hash32(r.Token[:]), ownerHash, inv, size, ts); err != nil {
			return PutResult{}, 0, err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO records(box, seq, ts, size, data) VALUES ($1,1,$2,$3,$4)`,
			r.Box[:], ts, size, r.Record); err != nil {
			return PutResult{}, 0, err
		}
		if _, err := tx.Exec(ctx, `UPDATE invites SET boxes=boxes+1, bytes=bytes+$2 WHERE id=$1`, inv, size); err != nil {
			return PutResult{}, 0, err
		}
		return PutResult{Seq: 1, Gen: gen}, ts, nil

	default:
		return PutResult{}, 0, err
	}
}

func (s *Service) checkStorage(ctx context.Context, tx pgx.Tx, size int64) error {
	if s.storageLimit <= 0 {
		return nil
	}
	var total int64
	if err := tx.QueryRow(ctx, `SELECT COALESCE(sum(bytes),0)::BIGINT FROM invites`).Scan(&total); err != nil {
		return err
	}
	if total+size > s.storageLimit {
		return ErrLimit
	}
	return nil
}

// Get reads up to limit records with seq greater than after. It may return
// fewer records to keep them under maxBytes bytes, but at least one when
// more remain (draft, section "get: Read Records"): if the first does not
// fit, Get returns its size in Need, to be called again with at least that.
func (s *Service) Get(ctx context.Context, id, token [32]byte, after int64, limit, maxBytes int) (GetResult, error) {
	var res GetResult
	err := pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly},
		func(tx pgx.Tx) error {
			var tokenHash []byte
			err := tx.QueryRow(ctx, `SELECT gen, token_hash, head FROM boxes WHERE id=$1`, id[:]).
				Scan(&res.Gen, &tokenHash, &res.Head)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNotFound
			}
			if err != nil {
				return err
			}
			if !tokenMatches(token, tokenHash) {
				return ErrDenied
			}
			rows, err := tx.Query(ctx, `SELECT seq, size FROM records WHERE box=$1 AND seq>$2 ORDER BY seq LIMIT $3`,
				id[:], after, limit+1)
			if err != nil {
				return err
			}
			var last int64
			n, budget := 0, maxBytes
			for rows.Next() {
				var seq int64
				var size int
				if err := rows.Scan(&seq, &size); err != nil {
					rows.Close()
					return err
				}
				if n == 0 && size > budget {
					res.Need = size
					break
				}
				if n == limit || size > budget {
					res.More = true
					break
				}
				n, last, budget = n+1, seq, budget-size
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return err
			}
			if n == 0 {
				return nil
			}
			rows, err = tx.Query(ctx, `SELECT seq, ts, data FROM records WHERE box=$1 AND seq>$2 AND seq<=$3 ORDER BY seq`,
				id[:], after, last)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				var r Record
				if err := rows.Scan(&r.Seq, &r.TS, &r.Data); err != nil {
					return err
				}
				res.Records = append(res.Records, r)
			}
			return rows.Err()
		})
	return res, err
}

// Del deletes the records up to upto, or the whole box when upto is nil
// (draft, section "del: Delete Records or a Box"). Errors as for Put. A
// deletion outlives its request: many gigabytes take longer than a client
// waits, and one that started over with every reconnection would never end.
//
// A large deletion holds a connection of the pool for as long, so these
// take at most half of the pool, and the others wait without a connection:
// a few at once would leave none for anybody's messages. One that waits
// keeps its place when its client leaves.
func (s *Service) Del(ctx context.Context, id, token [32]byte, upto *int64, owner *[32]byte) error {
	large, err := s.largeDel(ctx, id, token, upto, owner)
	if err != nil {
		return err
	}
	if large {
		ctx = context.WithoutCancel(ctx)
		s.large <- struct{}{}
		defer func() { <-s.large }()
	}
	defer s.locks.lock(id)()
	if err := ctx.Err(); err != nil {
		return err // the client left while another request held the box
	}
	ctx = context.WithoutCancel(ctx)
	whole := false
	err = platform.WriteTx(ctx, s.pool, func(tx pgx.Tx) error {
		var tokenHash, ownerHash []byte
		var inv, head, bytes int64
		err := tx.QueryRow(ctx, `SELECT token_hash, owner_hash, invite, head, bytes FROM boxes WHERE id=$1 FOR UPDATE`, id[:]).
			Scan(&tokenHash, &ownerHash, &inv, &head, &bytes)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if !mayDelete(token, owner, tokenHash, ownerHash) {
			return ErrDenied
		}
		if upto != nil && *upto > head {
			return ErrBad
		}
		if _, err := tx.Exec(ctx, `SET LOCAL lock_timeout = '`+recordsWait+`'`); err != nil {
			return err
		}
		if upto == nil {
			if _, err := tx.Exec(ctx, `DELETE FROM records WHERE box=$1`, id[:]); err != nil {
				return err
			}
			if err := waitAsUsual(ctx, tx); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `DELETE FROM boxes WHERE id=$1`, id[:]); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE invites SET boxes=boxes-1, bytes=bytes-$2 WHERE id=$1`, inv, bytes); err != nil {
				return err
			}
			whole = true
			return nil
		}
		var freed int64
		if err := tx.QueryRow(ctx, `WITH d AS (DELETE FROM records WHERE box=$1 AND seq<=$2 RETURNING size)
			SELECT COALESCE(sum(size),0)::BIGINT FROM d`, id[:], *upto).Scan(&freed); err != nil {
			return err
		}
		if err := waitAsUsual(ctx, tx); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE boxes SET bytes=bytes-$2 WHERE id=$1`, id[:], freed); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE invites SET bytes=bytes-$2 WHERE id=$1`, inv, freed)
		return err
	})
	if pe := (*pgconn.PgError)(nil); errors.As(err, &pe) && pe.Code == "55P03" { // lock_not_available
		return ErrBusy
	}
	if whole && (err == nil || errors.Is(err, platform.ErrOutcomeUnknown) &&
		s.landed(ctx, `SELECT NOT EXISTS(SELECT 1 FROM boxes WHERE id=$1)`, id[:])) {
		platform.Publish(s.bus, BoxesDeleted{Boxes: [][32]byte{id}})
	}
	return err
}

// waitAsUsual ends the short lock wait of a del once its records are
// deleted: the row of its invite code is held by every put of that code
// until it commits, and waiting for it is ordinary.
func waitAsUsual(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `SET LOCAL lock_timeout = 0`)
	return err
}

// mayDelete reports whether a del carries the box's token and, for a box
// that has an owner, the owner's as well.
func mayDelete(token [32]byte, owner *[32]byte, tokenHash, ownerHash []byte) bool {
	return tokenMatches(token, tokenHash) && (ownerHash == nil || owner != nil && tokenMatches(*owner, ownerHash))
}

// A deletion is large above either of these: it takes longer than a moment.
const (
	largeBytes   = 64 << 20
	largeRecords = 10000
)

// largeDel reports whether a deletion is large. It is asked before the box
// is locked; one that will be refused is not, so that the answer comes at
// once.
func (s *Service) largeDel(ctx context.Context, id, token [32]byte, upto *int64, owner *[32]byte) (bool, error) {
	var tokenHash, ownerHash []byte
	var head, bytes, records int64
	err := s.pool.QueryRow(ctx, `SELECT token_hash, owner_hash, head, bytes FROM boxes WHERE id=$1`, id[:]).
		Scan(&tokenHash, &ownerHash, &head, &bytes)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil || !mayDelete(token, owner, tokenHash, ownerHash) || upto != nil && *upto > head {
		return false, err
	}
	if upto == nil && bytes > largeBytes {
		return true, nil
	}
	err = s.pool.QueryRow(ctx, `SELECT count(*), COALESCE(sum(size),0)::BIGINT FROM (SELECT size FROM records
		WHERE box=$1 AND ($2::BIGINT IS NULL OR seq<=$2) ORDER BY seq LIMIT $3) r`, id[:], upto, largeRecords+1).Scan(&records, &bytes)
	return records > largeRecords || bytes > largeBytes, err
}

// landed reports, once the database answers again, whether a write whose
// commit was lost (ErrOutcomeUnknown) was applied: query returns a bool.
// The caller still holds the box's lock, so no other put or del of this
// box comes between, and its event leaves in order. The wait outlives the
// request: the event is owed even when its connection is gone.
func (s *Service) landed(ctx context.Context, query string, args ...any) bool {
	ctx = context.WithoutCancel(ctx)
	var ok bool
	err := platform.WaitDB(ctx, s.log, func() error { return s.pool.QueryRow(ctx, query, args...).Scan(&ok) })
	return err == nil && ok
}

// deleteInvite deletes the boxes of code inv and their records; it
// returns the ids of the boxes it deleted. The caller repeats it until it
// succeeds, so it needs no WriteTx.
func (s *Service) deleteInvite(ctx context.Context, inv int64) ([][32]byte, error) {
	// Most of the time goes into the records. They go first, with no box
	// locked: writers to these boxes would wait for the locks, each with a
	// connection of the pool, until none is left for anyone else. The code
	// is disabled, so hardly any record comes after them.
	if _, err := s.pool.Exec(ctx, `DELETE FROM records WHERE box IN (SELECT id FROM boxes WHERE invite=$1)`, inv); err != nil {
		return nil, err
	}
	var ids [][32]byte
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		ids = nil
		rows, err := tx.Query(ctx, `DELETE FROM boxes WHERE invite=$1 RETURNING id`, inv)
		if err != nil {
			return err
		}
		var raw [][]byte
		for rows.Next() {
			var b []byte
			if err := rows.Scan(&b); err != nil {
				rows.Close()
				return err
			}
			raw = append(raw, b)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for _, b := range raw {
			ids = append(ids, [32]byte(b))
		}
		_, err = tx.Exec(ctx, `DELETE FROM records WHERE box = ANY($1)`, raw)
		return err
	})
	return ids, err
}

// Count returns the number of boxes.
func (s *Service) Count(ctx context.Context) (int64, error) {
	var n int64
	err := s.pool.QueryRow(ctx, `SELECT count(*) FROM boxes`).Scan(&n)
	return n, err
}

// Restored raises the head of every box by n × 2^32 after the data was
// restored from a backup, n counting the restores of this server, this
// one included. It must run before the server accepts requests (draft,
// section "Boxes").
func (s *Service) Restored(ctx context.Context, n int64) (int64, error) {
	if n < 1 || n > 1<<20 {
		return 0, errors.New("the restore count must be from 1 to 1048576")
	}
	tag, err := s.pool.Exec(ctx, `UPDATE boxes SET head = head + $1`, n<<32)
	return tag.RowsAffected(), err
}
