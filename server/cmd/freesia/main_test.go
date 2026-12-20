package main

// The admin commands of the server binary (plan, 6.5) against a running
// admin API over the test database. The test runs this test binary as
// the freesia binary: with FREESIA_RUN_MAIN=1 it calls main() instead of
// the tests. Needs FREESIA_TEST_DATABASE_URL; without it the test is
// skipped.

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/iiw/freesia-messenger/server/internal/admin"
	"github.com/iiw/freesia-messenger/server/internal/box"
	"github.com/iiw/freesia-messenger/server/internal/invite"
	"github.com/iiw/freesia-messenger/server/internal/platform"
	"github.com/iiw/freesia-messenger/server/internal/push"
	"github.com/iiw/freesia-messenger/server/internal/testdb"
)

func TestMain(m *testing.M) {
	if os.Getenv("FREESIA_RUN_MAIN") == "1" {
		os.Args = append([]string{"freesia"}, strings.Fields(os.Getenv("FREESIA_ARGS"))...)
		main()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

type adminEnv struct {
	url, token string
	invites    *invite.Service
	pool       interface{ Close() }
}

// run runs the binary with args, the admin URL and token, and stdin.
func (a adminEnv) run(t *testing.T, stdin string, args ...string) (string, error) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^$")
	cmd.Env = append(os.Environ(), "FREESIA_RUN_MAIN=1", "FREESIA_ARGS="+strings.Join(args, " "),
		"FREESIA_ADMIN_URL="+a.url, "FREESIA_ADMIN_TOKEN="+a.token)
	cmd.Stdin = strings.NewReader(stdin)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

// The version needs no database: the server's version, then the protocol's.
func TestVersion(t *testing.T) {
	for _, arg := range []string{"version", "--version"} {
		out, err := adminEnv{}.run(t, "", arg)
		if err != nil || out != "freesia 1, protocol 1\n" {
			t.Errorf("%s: %v, printed %q", arg, err, out)
		}
	}
}

func startAdmin(t *testing.T) adminEnv {
	t.Helper()
	url := testdb.URL(t)
	ctx := context.Background()
	pool, err := platform.OpenDB(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	testdb.Reset(t, pool)
	if err := platform.Migrate(ctx, pool, platform.PlatformMigrations(), invite.Migrations(),
		box.Migrations(), push.Migrations()); err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.DiscardHandler)
	bus := platform.NewBus()
	invites := invite.New(pool, bus, 1000, 50<<30)
	boxes := box.New(pool, bus, 0, log)
	platform.Subscribe(bus, boxes.InviteDeleted)
	token := strings.Repeat("ab", 32)
	srv := httptest.NewServer(admin.New(token, admin.Deps{
		Invites:      invites,
		CountBoxes:   boxes.Count,
		DatabaseSize: func(ctx context.Context) (int64, error) { return platform.DatabaseSize(ctx, pool) },
		Connections:  func() int { return 0 },
	}, log))
	t.Cleanup(srv.Close)
	return adminEnv{url: srv.URL, token: token, invites: invites}
}

func TestAdminCommands(t *testing.T) {
	a := startAdmin(t)
	ok := func(stdin string, args ...string) string {
		t.Helper()
		out, err := a.run(t, stdin, args...)
		if err != nil {
			t.Fatalf("freesia %s: %v\n%s", strings.Join(args, " "), err, out)
		}
		return out
	}
	type inv struct {
		ID       int64  `json:"id"`
		Code     string `json:"code"`
		Note     string `json:"note"`
		MaxBoxes int64  `json:"max_boxes"`
		MaxBytes int64  `json:"max_bytes"`
		Enabled  bool   `json:"enabled"`
	}
	parse := func(out string) inv {
		t.Helper()
		var v inv
		if err := json.Unmarshal([]byte(out), &v); err != nil {
			t.Fatalf("not JSON: %v\n%s", err, out)
		}
		return v
	}

	// create, as a table and as JSON
	out := ok("", "invite", "create", "--note", "first", "--max-boxes", "7", "--max-bytes", "1GB")
	if !strings.Contains(out, "Invite code (shown only once): ") || !strings.Contains(out, "first") {
		t.Errorf("create:\n%s", out)
	}
	second := parse(ok("", "invite", "create", "--note", "second", "--json"))
	if second.Code == "" || second.MaxBoxes != 1000 || second.MaxBytes != 50<<30 || !second.Enabled {
		t.Errorf("create --json: %+v", second)
	}
	id := fmt.Sprint(second.ID)

	// list and show never print a code
	out = ok("", "invite", "list")
	if !strings.Contains(out, "first") || !strings.Contains(out, "second") || strings.Contains(out, second.Code) {
		t.Errorf("list:\n%s", out)
	}
	if got := parse(ok("", "invite", "show", id, "--json")); got.Note != "second" || got.Code != "" {
		t.Errorf("show: %+v", got)
	}

	// update, disable, enable
	if got := parse(ok("", "invite", "update", id, "--note", "renamed", "--max-boxes", "3", "--json")); got.Note != "renamed" || got.MaxBoxes != 3 {
		t.Errorf("update: %+v", got)
	}
	ok("", "invite", "disable", id)
	if got := parse(ok("", "invite", "show", id, "--json")); got.Enabled {
		t.Error("still enabled")
	}
	ok("", "invite", "enable", id)
	if got := parse(ok("", "invite", "show", id, "--json")); !got.Enabled {
		t.Error("still disabled")
	}

	// stats
	var st map[string]any
	if err := json.Unmarshal([]byte(ok("", "stats", "--json")), &st); err != nil || st["codes"] != 2.0 || st["quota_boxes"] != 10.0 {
		t.Errorf("stats: %v %v", err, st)
	}

	// delete without confirmation does nothing
	exists := func() bool {
		_, err := a.invites.Get(context.Background(), second.ID)
		return err == nil
	}
	for _, stdin := range []string{"", "\n", "1" + id + "\n", "yes\n"} {
		if out := ok(stdin, "invite", "delete", id); !strings.Contains(out, "Not deleted.") || !exists() {
			t.Errorf("delete with %q:\n%s", stdin, out)
		}
	}
	if out := ok(id+"\n", "invite", "delete", id); !strings.Contains(out, "Deleted.") || exists() {
		t.Errorf("delete confirmed:\n%s", out)
	}
	first := parse(ok("", "invite", "create", "--json"))
	ok("", "invite", "delete", fmt.Sprint(first.ID), "--yes")
	if _, err := a.invites.Get(context.Background(), first.ID); err == nil {
		t.Error("delete --yes left the code")
	}

	// a wrong token and a missing server are errors, with exit status 1
	bad := a
	bad.token = strings.Repeat("cd", 32)
	if out, err := bad.run(t, "", "invite", "list"); err == nil || !strings.Contains(out, "admin API: 401") {
		t.Errorf("wrong token: %v\n%s", err, out)
	}
	gone := a
	gone.url = "http://127.0.0.1:1"
	if out, err := gone.run(t, "", "stats"); err == nil || !strings.Contains(out, "is the server running?") {
		t.Errorf("no server: %v\n%s", err, out)
	}
}

// freesia restored N after loading a backup, then again after loading
// the same backup once more (plan 8): every head ends above every
// sequence number given out before.
func TestRestoredCommand(t *testing.T) {
	url := testdb.URL(t)
	ctx := context.Background()
	pool, err := platform.OpenDB(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	testdb.Reset(t, pool)
	if err := platform.Migrate(ctx, pool, platform.PlatformMigrations(), invite.Migrations(),
		box.Migrations(), push.Migrations()); err != nil {
		t.Fatal(err)
	}
	inv, err := invite.New(pool, platform.NewBus(), 1000, 50<<30).Create(ctx, "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	head := func() int64 {
		var h int64
		if err := pool.QueryRow(ctx, `SELECT head FROM boxes`).Scan(&h); err != nil {
			t.Fatal(err)
		}
		return h
	}
	loadBackup := func() {
		if _, err := pool.Exec(ctx, `UPDATE boxes SET head = 5`); err != nil {
			t.Fatal(err)
		}
	}
	restored := func(args ...string) (string, error) {
		cmd := exec.Command(os.Args[0], "-test.run=^$")
		cmd.Env = append(os.Environ(), "FREESIA_RUN_MAIN=1", "FREESIA_ARGS=restored "+strings.Join(args, " "),
			"FREESIA_DATABASE_URL="+url)
		out, err := cmd.CombinedOutput()
		return string(out), err
	}
	if _, err := pool.Exec(ctx, `INSERT INTO boxes (id, gen, token_hash, invite, head, created) VALUES ('\x01', 1, '\x02', $1, 5, 0)`, inv.ID); err != nil {
		t.Fatal(err)
	}

	if out, err := restored(); err == nil || !strings.Contains(out, "usage") {
		t.Errorf("without N: %v\n%s", err, out)
	}
	if out, err := restored("1"); err != nil || !strings.Contains(out, "raised the head of 1 boxes") {
		t.Fatalf("restored 1: %v\n%s", err, out)
	}
	if h := head(); h != 5+1<<32 {
		t.Fatalf("head after the first restore: %d", h)
	}
	given := head() + 10 // records written after the first restore
	loadBackup()
	if out, err := restored("2"); err != nil {
		t.Fatalf("restored 2: %v\n%s", err, out)
	}
	if h := head(); h <= given {
		t.Fatalf("head %d after the second restore, but seq %d was given out before", h, given)
	}
}
