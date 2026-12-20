// Command freesia is the Freesia server. Without arguments, or with
// `serve`, it runs the server; the other commands manage it (see usage).
package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/iiw/freesia-messenger/server/internal/admin"
	"github.com/iiw/freesia-messenger/server/internal/box"
	"github.com/iiw/freesia-messenger/server/internal/gateway"
	"github.com/iiw/freesia-messenger/server/internal/invite"
	"github.com/iiw/freesia-messenger/server/internal/platform"
	"github.com/iiw/freesia-messenger/server/internal/push"
)

const usage = `Usage:
  freesia [serve]                  run the server
  freesia invite create [--note TEXT] [--max-boxes N] [--max-bytes SIZE] [--json]
  freesia invite list [--json]
  freesia invite show ID [--json]
  freesia invite update ID [--note TEXT] [--max-boxes N] [--max-bytes SIZE] [--json]
  freesia invite disable ID | enable ID
  freesia invite delete ID [--yes]
  freesia stats [--json]
  freesia restored N               after restoring a backup, with the server stopped
  freesia vapid                    make a VAPID key pair for push
  freesia secret-path              make a random secret path
  freesia version                  print the server's version and the protocol's

The admin commands call the admin API of the running server, at
FREESIA_ADMIN_URL or the address in FREESIA_ADMIN_LISTEN, with
FREESIA_ADMIN_TOKEN. "restored" works on the database (FREESIA_DATABASE_URL).
`

// serverVersion is the version of the server: a whole number, raised with
// every release (the first in main is 1).
const serverVersion = 1

func main() {
	args := os.Args[1:]
	cmd := "serve"
	if len(args) > 0 {
		cmd, args = args[0], args[1:]
	}
	var err error
	switch cmd {
	case "serve":
		err = serve()
	case "invite":
		err = inviteCmd(args)
	case "stats":
		err = statsCmd(args)
	case "restored":
		err = restoredCmd(args)
	case "vapid":
		var priv, pub string
		if priv, pub, err = push.GenerateKey(); err == nil {
			fmt.Printf("FREESIA_VAPID_PRIVATE_KEY=%s\n# public key, sent to clients in hi: %s\n", priv, pub)
		}
	case "secret-path":
		b := make([]byte, 18)
		rand.Read(b)
		fmt.Printf("FREESIA_SECRET_PATH=/%s\n", base64.RawURLEncoding.EncodeToString(b))
	case "version", "--version":
		fmt.Printf("freesia %d, protocol %d\n", serverVersion, gateway.Version)
	case "help", "-h", "--help":
		fmt.Print(usage)
	default:
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "freesia:", err)
		os.Exit(1)
	}
}

func serve() error {
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	cfg, err := platform.LoadConfig()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// An unreachable database is not an error, at startup either (plan
	// 4.5): the server waits for it, then migrates and listens.
	pool, err := platform.NewPool(ctx, cfg.DatabaseURL, cfg.DatabaseConns)
	if err != nil {
		return err
	}
	defer pool.Close()
	if err := platform.WaitDB(ctx, log, func() error {
		if err := pool.Ping(ctx); err != nil {
			return err
		}
		return platform.Migrate(ctx, pool, platform.PlatformMigrations(), invite.Migrations(),
			box.Migrations(), push.Migrations())
	}); err != nil {
		if ctx.Err() != nil {
			return nil // stopped while waiting
		}
		return err
	}

	var rootPage []byte
	if cfg.RootPage != "" {
		if rootPage, err = os.ReadFile(cfg.RootPage); err != nil {
			return fmt.Errorf("FREESIA_ROOT_PAGE: %w", err)
		}
	}

	bus := platform.NewBus()
	invites := invite.New(pool, bus, cfg.DefaultMaxBoxes, cfg.DefaultMaxBytes)
	boxes := box.New(pool, bus, cfg.StorageLimit, log)
	pushes, err := push.New(pool, push.Options{
		Enabled: cfg.Push, PrivateKey: cfg.VAPIDPrivate, Subject: cfg.VAPIDSubject, Hosts: cfg.PushHosts,
	}, log)
	if err != nil {
		return err
	}
	gw := gateway.New(gateway.Options{
		SecretPath:       cfg.SecretPath,
		RootPage:         rootPage,
		Network:          platform.Network{BehindProxy: cfg.TLSMode == "off", Trusted: cfg.TrustedProxy},
		MaxSubscriptions: cfg.MaxSubscriptions,
		Limits:           cfg.Limits,
	}, boxes, invites, pushes, log)
	subscribe(bus, boxes, gw, pushes)

	if cfg.AdminToken == "" {
		log.Warn("FREESIA_ADMIN_TOKEN is not set: the admin API is off")
	} else {
		if platform.TokenBytes(cfg.AdminToken) < 32 {
			return errors.New("FREESIA_ADMIN_TOKEN must be at least 32 random bytes in hex or base64, for example from openssl rand -hex 32")
		}
		h := admin.New(cfg.AdminToken, admin.Deps{
			Invites:      invites,
			CountBoxes:   boxes.Count,
			DatabaseSize: func(ctx context.Context) (int64, error) { return platform.DatabaseSize(ctx, pool) },
			Connections:  gw.Connections,
		}, log)
		srv := &http.Server{Addr: cfg.AdminListen, Handler: h, ReadHeaderTimeout: 10 * time.Second,
			ErrorLog: slog.NewLogLogger(slog.DiscardHandler, slog.LevelError)}
		go func() {
			log.Info("admin API listening", "addr", cfg.AdminListen)
			if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Error("admin API", "err", err)
				stop()
			}
		}()
		go func() {
			<-ctx.Done()
			srv.Close()
		}()
	}
	err = platform.Serve(ctx, cfg, pool, gw, log)
	// Serve returns once the listener is closed; the WebSocket connections
	// it handed to the gateway are closed here.
	sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	gw.Shutdown(sctx)
	return err
}

// subscribe connects the modules' events to their handlers (docs/
// architecture.md, 4.2). Handlers run in the order of subscription: the
// subscribers of a deleted box get gone before push deletes its
// subscriptions, which waits while the database cannot be reached.
func subscribe(bus *platform.Bus, boxes *box.Service, gw *gateway.Gateway, pushes *push.Service) {
	platform.Subscribe(bus, boxes.InviteDeleted)
	platform.Subscribe(bus, gw.RecordAppended)
	platform.Subscribe(bus, gw.BoxesDeleted)
	platform.Subscribe(bus, func(e box.BoxesDeleted) { pushes.BoxesDeleted(e.Boxes) })
}

func restoredCmd(args []string) error {
	if len(args) != 1 {
		return errors.New("usage: freesia restored N (N counts the restores of this server, this one included)")
	}
	n, err := strconv.ParseInt(args[0], 10, 64)
	if err != nil {
		return errors.New("N must be a number")
	}
	url := os.Getenv("FREESIA_DATABASE_URL")
	if url == "" {
		return errors.New("FREESIA_DATABASE_URL is not set")
	}
	ctx := context.Background()
	pool, err := platform.OpenDB(ctx, url)
	if err != nil {
		return err
	}
	defer pool.Close()
	bus := platform.NewBus()
	boxes := box.New(pool, bus, 0, slog.New(slog.DiscardHandler))
	count, err := boxes.Restored(ctx, n)
	if err != nil {
		return err
	}
	fmt.Printf("raised the head of %d boxes by %d × 2^32\n", count, n)
	return nil
}
