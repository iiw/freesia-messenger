// Package testdb gives the server's tests a clean test database. It is
// used only by tests and imports no module, so any package's tests may
// use it, platform's included.
package testdb

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

// URL returns FREESIA_TEST_DATABASE_URL, or skips the test without it.
func URL(t testing.TB) string {
	t.Helper()
	url := os.Getenv("FREESIA_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("FREESIA_TEST_DATABASE_URL is not set")
	}
	return url
}

// Reset drops every table of the server, so that the test migrates an
// empty database. A module that adds a table adds it here.
func Reset(t testing.TB, pool *pgxpool.Pool) {
	t.Helper()
	if _, err := pool.Exec(context.Background(),
		`DROP TABLE IF EXISTS push, records, boxes, invites, tls_cache, schema_migrations`); err != nil {
		t.Fatal(err)
	}
}
