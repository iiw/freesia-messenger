package platform

import (
	"context"
	"fmt"
	"io/fs"
	"path"
	"sort"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// NewPool creates a pool for PostgreSQL without connecting yet, with at
// most conns connections (0: pgx's default, max(4, CPUs), or the URL's
// pool_max_conns).
func NewPool(ctx context.Context, url string, conns int) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, fmt.Errorf("database URL: %w", err)
	}
	if conns > 0 {
		cfg.MaxConns = int32(conns)
	}
	return pgxpool.NewWithConfig(ctx, cfg)
}

// OpenDB connects to PostgreSQL, failing when it cannot be reached.
func OpenDB(ctx context.Context, url string) (*pgxpool.Pool, error) {
	pool, err := NewPool(ctx, url, 0)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("database: %w", err)
	}
	return pool, nil
}

// Migrations are the SQL files of one module: migrations/NNN_description.sql
// in Files.
type Migrations struct {
	Module string
	Files  fs.FS
}

// Migrate applies the migrations of the modules in the given order. The
// service table schema_migrations records the applied pairs (module,
// number); each file runs in its own transaction.
func Migrate(ctx context.Context, pool *pgxpool.Pool, modules ...Migrations) error {
	// One server migrates at a time.
	conn, err := pool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock(7239001)`); err != nil {
		return err
	}
	defer conn.Exec(context.Background(), `SELECT pg_advisory_unlock(7239001)`)
	if _, err := conn.Exec(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (
		module TEXT NOT NULL,
		number INTEGER NOT NULL,
		PRIMARY KEY (module, number))`); err != nil {
		return err
	}

	for _, m := range modules {
		names, err := fs.Glob(m.Files, "migrations/*.sql")
		if err != nil {
			return err
		}
		sort.Strings(names)
		for _, name := range names {
			num, err := strconv.Atoi(strings.SplitN(path.Base(name), "_", 2)[0])
			if err != nil {
				return fmt.Errorf("migration %s/%s: bad file name", m.Module, name)
			}
			var done bool
			if err := conn.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE module=$1 AND number=$2)`,
				m.Module, num).Scan(&done); err != nil {
				return err
			}
			if done {
				continue
			}
			sql, err := fs.ReadFile(m.Files, name)
			if err != nil {
				return err
			}
			err = pgx.BeginFunc(ctx, conn, func(tx pgx.Tx) error {
				if _, err := tx.Exec(ctx, string(sql)); err != nil {
					return err
				}
				_, err := tx.Exec(ctx, `INSERT INTO schema_migrations(module, number) VALUES ($1, $2)`, m.Module, num)
				return err
			})
			if err != nil {
				return fmt.Errorf("migration %s/%s: %w", m.Module, name, err)
			}
		}
	}
	return nil
}

// DatabaseSize returns the size of the current database in bytes.
func DatabaseSize(ctx context.Context, pool *pgxpool.Pool) (int64, error) {
	var n int64
	err := pool.QueryRow(ctx, `SELECT pg_database_size(current_database())`).Scan(&n)
	return n, err
}
