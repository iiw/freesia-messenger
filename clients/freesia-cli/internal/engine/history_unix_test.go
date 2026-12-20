//go:build unix

package engine

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fakeserver"
)

// A plain history file imports from a pipe; a ZIP needs a file.
func TestImportFromPipe(t *testing.T) {
	c := open(t, fakeserver.New(testInvite), t.TempDir())
	fifo := filepath.Join(t.TempDir(), "pipe")
	feed := func(data string) {
		must(t, syscall.Mkfifo(fifo, 0o600))
		go func() {
			if f, err := os.OpenFile(fifo, os.O_WRONLY, 0); err == nil {
				f.Write([]byte(data))
				f.Close()
			}
		}()
	}
	feed(`{"format":"freesia-history","version":1,"title":"Piped","messages":[]}`)
	if n, h, _, err := c.ImportFile(fifo); err != nil || n != 1 || h.Title != "Piped" {
		t.Errorf("from a pipe: %d %v", n, err)
	}
	must(t, os.Remove(fifo))
	zipped, err := os.ReadFile(writeZip(t, []zipEntry{{name: "history.json", data: "{}"}}))
	must(t, err)
	feed(string(zipped))
	if _, _, _, err := c.ImportFile(fifo); err == nil || !strings.Contains(err.Error(), "pipe") {
		t.Errorf("a ZIP from a pipe: %v", err)
	}
}
