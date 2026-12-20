package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/engine"
)

func cmdFile(e *engine.Engine, a []string) error {
	sub, a, err := subcommand("file", a)
	if err != nil {
		return err
	}
	switch sub {
	case "send":
		pos, err := args(flags("file send CHAT PATH"), a, 2, 2)
		if err != nil {
			return err
		}
		key, err := e.Resolve(pos[0])
		if err != nil {
			return err
		}
		syncOrWarn(e)
		if err := e.SendFile(key, pos[1]); err != nil {
			return err
		}
		if e.Queued(key) {
			done(true, "the file %s for %s is uploaded and its message is queued", filepath.Base(pos[1]), e.Title(key))
			return nil
		}
		done(false, "sent the file %s to %s", filepath.Base(pos[1]), e.Title(key))
		return nil
	case "get":
		pos, err := args(flags("file get CHAT MSG OUT"), a, 3, 3)
		if err != nil {
			return err
		}
		key, err := e.Resolve(pos[0])
		if err != nil {
			return err
		}
		syncOrWarn(e)
		vm, err := e.FindFile(key, strings.TrimPrefix(pos[1], "#"))
		if err != nil {
			return err
		}
		local, err := e.GetFile(key, vm)
		if err != nil {
			return err
		}
		out := pos[2]
		if st, err := os.Stat(out); err == nil && st.IsDir() {
			out = filepath.Join(out, engine.SanitizeName(vm.Msg.File.Name))
		}
		if err := copyFile(local, out); err != nil {
			return err
		}
		done(false, "saved %s (%d bytes, hash verified)", out, vm.Msg.File.Size)
		if vm.Warning != "" || !vm.Confirmed {
			fmt.Fprintln(os.Stderr, "note: the author of this file is not confirmed")
		}
		return nil
	case "get-all":
		pos, err := args(flags("file get-all CHAT"), a, 1, 1)
		if err != nil {
			return err
		}
		key, err := e.Resolve(pos[0])
		if err != nil {
			return err
		}
		syncOrWarn(e)
		return getAll(e, key)
	case "free":
		fs := flags("file free CHAT --yes")
		yes := fs.Bool("yes", false, "confirm")
		pos, err := args(fs, a, 1, 1)
		if err != nil {
			return err
		}
		key, err := e.Resolve(pos[0])
		if err != nil {
			return err
		}
		if !*yes {
			return engine.Advise("file free needs --yes", "It deletes every file of the chat from the server.")
		}
		if err := e.FreeFiles(key); err != nil {
			return err
		}
		done(false, "deleted every file of %s from the server", e.Title(key))
		return nil
	case "local":
		fs := flags("file local [CHAT] [--delete]")
		del := fs.Bool("delete", false, "remove the downloaded files the server still has from this home")
		pos, err := args(fs, a, 0, 1)
		if err != nil {
			return err
		}
		key := ""
		if len(pos) == 1 {
			if key, err = e.Resolve(pos[0]); err != nil {
				return err
			}
		}
		list := e.LocalFiles(key)
		if !*del {
			if len(list) == 0 {
				fmt.Fprintln(stdout, "no downloaded files in this home")
				return nil
			}
			var total int64
			for _, c := range list {
				total += c.Bytes
				fmt.Fprintf(stdout, "%-24s  %s  %s\n", engine.SafeText(e.Title(c.Chat)), files(c.Files), sizeText(c.Bytes))
			}
			if len(list) > 1 {
				fmt.Fprintf(stdout, "%-24s  %s\n", "total", sizeText(total))
			}
			return nil
		}
		n, kept, freed := 0, 0, int64(0)
		for _, c := range list {
			dropped, k, err := e.DropLocalFiles(c.Chat)
			n += dropped.Files
			freed += dropped.Bytes
			kept += k
			if err != nil {
				if key != "" {
					return err
				}
				fmt.Fprintf(os.Stderr, "freesia-cli: kept the files of %s: %s\n", engine.SafeText(e.Title(c.Chat)), engine.SafeText(engine.Explain(err)))
				continue
			}
		}
		if kept > 0 {
			fmt.Fprintf(os.Stderr, "freesia-cli: kept %s that the server may no longer have: no other copy may exist\n", files(kept))
			if n == 0 {
				return nil
			}
		}
		done(false, "removed %s (%s) from this home; file get or get-all downloads them again", files(n), sizeText(freed))
		return nil
	}
	return unknown("file", sub)
}

// sizeText is a size for people: "812 B", "4.2 KB", "95.4 MB", in steps
// of 1024 as the PWA shows them (formatSize in js/i18n.js).
func sizeText(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	f := float64(n)
	for _, u := range []string{"KB", "MB", "GB", "TB"} {
		f /= unit
		if f < unit || u == "TB" {
			return fmt.Sprintf("%.1f %s", f, u)
		}
	}
	return ""
}

// getAll downloads every file of a chat that is not in the local copy,
// with the checks of file get, and goes on when one fails.
func getAll(e *engine.Engine, key string) error {
	todo := e.FilesToDownload(key)
	if len(todo) == 0 {
		done(false, "every file of %s is in the local copy already", e.Title(key))
		return nil
	}
	failed := 0
	for i, vm := range todo {
		f := vm.Msg.File
		what := fmt.Sprintf("[%d/%d] #%d %q (%d bytes)", i+1, len(todo), vm.Seq, engine.SafeText(f.Name), f.Size)
		if _, err := e.GetFile(key, vm); err != nil {
			failed++
			e.Warn(what + ": " + engine.Explain(err))
			continue
		}
		note := ""
		if vm.Warning != "" || !vm.Confirmed {
			note = "; its author is not confirmed"
		}
		fmt.Fprintf(stdout, "%s: downloaded, hash verified%s\n", what, note)
	}
	done(false, "downloaded %d of %d files of %s into the local copy (file get %s MSG OUT saves one)", len(todo)-failed, len(todo), e.Title(key), key[:6])
	if failed > 0 {
		return engine.Advise(fmt.Sprintf("%d of %d files could not be downloaded", failed, len(todo)),
			"See the warnings. file get-all tries them again; a file no longer on the server cannot be downloaded.")
	}
	return nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		os.Remove(dst)
		return err
	}
	return out.Close()
}
