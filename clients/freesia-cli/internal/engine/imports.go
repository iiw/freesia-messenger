package engine

import (
	"archive/zip"
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

func (e *Engine) importsDir() string { return filepath.Join(e.st.Home, "imports") }

// ImportHistory checks a history file and keeps a copy in the home. It
// returns the number under which the history is listed.
func (e *Engine) ImportHistory(data []byte) (int, *History, error) {
	if len(data) > maxHistoryFile {
		return 0, nil, errors.New("the file is too large: a history file is at most 256 MiB")
	}
	// only checked and counted: its messages are read from the stored
	// copy when asked for
	h, _, err := scanHistory(bytes.NewReader(data), false, nil)
	if err != nil {
		return 0, nil, err
	}
	n, _, err := e.storeImport(data, nil, false)
	if err != nil {
		return 0, nil, err
	}
	return n, h, nil
}

// zipMagic starts every ZIP file that begins with a local file header.
const zipMagic = "PK\x03\x04"

// ImportFile imports the history file at path: a ZIP written by export
// --files (it starts with "PK\x03\x04"), or else a plain history file.
// It returns the number under which the history is listed and how many
// files of its messages it holds.
func (e *Engine) ImportFile(path string) (int, *History, int, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, nil, 0, err
	}
	defer f.Close()
	head := make([]byte, len(zipMagic))
	k, _ := io.ReadFull(f, head)
	if k == len(head) && string(head) == zipMagic {
		st, err := f.Stat()
		if err != nil {
			return 0, nil, 0, err
		}
		if _, err := f.Seek(0, io.SeekStart); err != nil || !st.Mode().IsRegular() {
			return 0, nil, 0, Advise("a ZIP can only be imported from a file, not from a pipe", "Save it to a file and import that file.")
		}
		return e.importZip(f, st.Size())
	}
	// read on from the bytes already read, so that a pipe works too
	data, err := io.ReadAll(io.LimitReader(io.MultiReader(bytes.NewReader(head[:k]), f), int64(maxHistoryFile)+1))
	if err != nil {
		return 0, nil, 0, err
	}
	n, h, err := e.ImportHistory(data)
	return n, h, 0, err
}

// errNotHistoryZip is returned for a ZIP that holds no history.
var errNotHistoryZip = Advise("the ZIP file holds no history.json: it is not a Freesia history", "Import a file written by export --files in a Freesia client.")

// importZip imports a history ZIP. Its entry history.json (the first of
// that name) is the history file, at most 256 MiB uncompressed. A file
// message's file is taken from the entry its "path" names (the first of
// that name) if that entry's size is the message's size and it reads
// whole with a matching CRC-32, computed here, so that a CRC-32 of 0 is
// checked too; otherwise the message is kept without its file. An entry
// serves only the first message whose path names it, so the files kept
// take no more room than the ZIP holds. path is only looked up among
// the entries: it never names a place on this device. Entries no
// message names are ignored.
func (e *Engine) importZip(r io.ReaderAt, size int64) (int, *History, int, error) {
	zr, err := zip.NewReader(r, size)
	if err != nil && !(errors.Is(err, zip.ErrInsecurePath) && zr != nil) {
		return 0, nil, 0, Advise("the file starts as a ZIP but cannot be read as one: "+err.Error(), "Import a file written by export in a Freesia client.")
	}
	entries := map[string]*zip.File{}
	for _, f := range zr.File {
		if _, ok := entries[f.Name]; !ok {
			entries[f.Name] = f
		}
	}
	hf := entries[zipHistory]
	if hf == nil {
		return 0, nil, 0, errNotHistoryZip
	}
	if hf.UncompressedSize64 > uint64(maxHistoryFile) {
		return 0, nil, 0, errors.New("the history in the ZIP file is too large: a history file is at most 256 MiB")
	}
	rc, err := hf.Open()
	if err != nil {
		return 0, nil, 0, fmt.Errorf("the history in the ZIP file cannot be read: %w", err)
	}
	data, err := io.ReadAll(io.LimitReader(rc, int64(maxHistoryFile)+1))
	rc.Close()
	if err == nil && crc32.ChecksumIEEE(data) != hf.CRC32 {
		err = zip.ErrChecksum
	}
	if err != nil {
		return 0, nil, 0, fmt.Errorf("the history in the ZIP file is damaged: %w", err)
	}
	// only the messages with a file are kept: the history may be long
	h, withFiles, err := historyFiles(data)
	if err != nil {
		return 0, nil, 0, err
	}
	var files []importFile
	used := map[*zip.File]bool{}
	for _, it := range withFiles {
		zf := entries[it.file.Path]
		if zf == nil || used[zf] {
			continue
		}
		used[zf] = true
		if zf.UncompressedSize64 != it.file.Size {
			continue
		}
		files = append(files, importFile{item: it.item, size: it.file.Size, open: zf.Open, crc: zf.CRC32, checkCRC: true})
	}
	n, kept, err := e.storeImport(data, files, false)
	if err != nil {
		return 0, nil, 0, err
	}
	return n, h, len(kept), nil
}

// importFile is a file to keep with an imported history.
type importFile struct {
	item     int    // the index of its message in History.Messages
	size     uint64 // the size its message gives
	open     func() (io.ReadCloser, error)
	link     string // a file of this device to link, if the file system can, rather than copy
	crc      uint32 // the CRC-32 the copy must have, if checkCRC
	checkCRC bool
}

// importPath is the file of imported history n.
func (e *Engine) importPath(n int) string {
	return filepath.Join(e.importsDir(), strconv.Itoa(n)+".json")
}

// importFilesDir is the folder of the files of imported history n.
func (e *Engine) importFilesDir(n int) string {
	return filepath.Join(e.importsDir(), strconv.Itoa(n)+".files")
}

// storeImport keeps a history file, its bytes as given, as imported
// history n: imports/<n>.json, and imports/<n>.files/<item> for each
// file. A file that cannot be read whole, or whose length is not its
// message's size, is left out; with all, nothing is kept then and an
// error is returned. It returns n and the items whose file is kept. The
// history file is written last, so a history is listed only once its
// files are in place.
func (e *Engine) storeImport(data []byte, files []importFile, all bool) (int, []int, error) {
	dir := e.importsDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return 0, nil, err
	}
	// one past the highest number listed or named by a chat, whose history
	// may have been removed by hand; a number whose files folder was left
	// by an interrupted import is skipped
	n := 1
	if list := e.importFiles(); len(list) > 0 {
		n = list[len(list)-1] + 1
	}
	for _, cs := range e.st.Chats {
		n = max(n, cs.Archive+1, cs.Archived+1, cs.Renewed+1)
	}
	for ; ; n++ {
		_, errJSON := os.Lstat(filepath.Join(dir, strconv.Itoa(n)+".json"))
		_, errDir := os.Lstat(e.importFilesDir(n))
		if errors.Is(errJSON, os.ErrNotExist) && errors.Is(errDir, os.ErrNotExist) {
			break
		}
	}
	fdir := e.importFilesDir(n)
	var kept []int
	if len(files) > 0 {
		if err := os.Mkdir(fdir, 0o700); err != nil {
			return 0, nil, err
		}
	}
	for _, f := range files {
		if keepFile(filepath.Join(fdir, strconv.Itoa(f.item)), f) {
			kept = append(kept, f.item)
		}
	}
	if all && len(kept) < len(files) {
		os.RemoveAll(fdir)
		return 0, nil, fmt.Errorf("%d of %d files could not be copied", len(files)-len(kept), len(files))
	}
	if len(files) > 0 && len(kept) == 0 {
		os.Remove(fdir)
	}
	if err := writeFileAtomic(filepath.Join(dir, strconv.Itoa(n)+".json"), data); err != nil {
		os.RemoveAll(fdir)
		return 0, nil, err
	}
	return n, kept, nil
}

// keepFile copies a file of an imported history to path. It reports
// whether the copy is whole: otherwise nothing is left at path.
func keepFile(path string, f importFile) bool {
	if f.link != "" && os.Link(f.link, path) == nil {
		if st, err := os.Lstat(path); err == nil && st.Mode().IsRegular() && uint64(st.Size()) == f.size {
			return true
		}
		os.Remove(path)
	}
	rc, err := f.open()
	if err != nil {
		return false
	}
	defer rc.Close()
	out, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return false
	}
	// reading to the end makes a ZIP entry check its CRC-32, except a
	// CRC-32 of 0, so it is computed here as well
	sum := crc32.NewIEEE()
	n, err := io.Copy(io.MultiWriter(out, sum), io.LimitReader(rc, int64(f.size)+1))
	switch {
	case err != nil:
	case uint64(n) != f.size:
		err = errors.New("wrong length")
	case f.checkCRC && sum.Sum32() != f.crc:
		err = zip.ErrChecksum
	default:
		err = out.Sync()
	}
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(path)
		return false
	}
	return true
}

// importFiles lists the numbers of the imported histories in order.
func (e *Engine) importFiles() []int {
	entries, err := os.ReadDir(e.importsDir())
	if err != nil {
		return nil
	}
	var out []int
	for _, en := range entries {
		n, err := strconv.Atoi(strings.TrimSuffix(en.Name(), ".json"))
		if err == nil && n > 0 && en.Name() == strconv.Itoa(n)+".json" {
			out = append(out, n)
		}
	}
	sort.Ints(out)
	return out
}

// ImportedInfo describes an imported history for listing.
type ImportedInfo struct {
	N        int
	Title    string
	Kind     string
	Messages int
	Exported uint64
	Err      string
}

// Imported lists the imported histories; it counts their messages
// without keeping them.
func (e *Engine) Imported() []ImportedInfo {
	var out []ImportedInfo
	for _, n := range e.importFiles() {
		h, count, err := e.readImported(n, false)
		if err != nil {
			out = append(out, ImportedInfo{N: n, Err: err.Error()})
			continue
		}
		out = append(out, ImportedInfo{N: n, Title: h.Title, Kind: h.Kind, Messages: count, Exported: h.Exported})
	}
	return out
}

// ImportedHistory reads an imported history, for reading only.
func (e *Engine) ImportedHistory(n int) (*History, error) {
	h, _, err := e.readImported(n, true)
	return h, err
}

func (e *Engine) readImported(n int, keep bool) (*History, int, error) {
	f, err := os.Open(e.importPath(n))
	if errors.Is(err, os.ErrNotExist) {
		return nil, 0, fmt.Errorf("no imported history %d (see imported)", n)
	}
	if err != nil {
		return nil, 0, err
	}
	defer f.Close()
	return scanHistory(bufio.NewReaderSize(f, 1<<16), keep, nil)
}

// ImportedFile returns where the file of message i of imported history
// n is kept, or "" if the history holds no copy of it. size is the
// message's size.
func (e *Engine) ImportedFile(n, i int, size uint64) string {
	path := filepath.Join(e.importFilesDir(n), strconv.Itoa(i))
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() || uint64(st.Size()) != size {
		return ""
	}
	return path
}

// keptFile returns where the file of a message of a chat deleted on the
// server is kept: with the chat's imported history; "" if it is not.
func (e *Engine) keptFile(key string, m *ViewMsg) string {
	cs := e.st.Chats[key]
	if cs == nil || cs.Archived <= 0 {
		return ""
	}
	if e.kept[key] == nil {
		e.kept[key] = map[uint64]string{}
		if h, err := e.ImportedHistory(cs.Archived); err == nil {
			for i, it := range h.Messages {
				if it.File != nil {
					e.kept[key][it.Seq] = e.ImportedFile(cs.Archived, i, it.File.Size)
				}
			}
		}
	}
	return e.kept[key][m.Seq]
}

// --- Archives attached to chats ---

// AttachArchive attaches imported history n to a chat, in place of the
// one attached before. The attachment lives in the chat's local state
// only: it is never written to a box or to the blob.
func (e *Engine) AttachArchive(key string, n int) (*History, error) {
	cs := e.st.Chats[key]
	if cs == nil {
		return nil, Advise("the chat has no local copy yet", "Run sync.")
	}
	h, _, err := e.readImported(n, false) // checked, not kept

	if err != nil {
		return nil, err
	}
	cs.Archive = n
	e.st.MarkChat(key)
	return h, e.Save()
}

// DetachArchive removes the archive attached to a chat and returns its
// number.
func (e *Engine) DetachArchive(key string) (int, error) {
	cs := e.st.Chats[key]
	if cs == nil || cs.Archive == 0 {
		return 0, errors.New("no archive is attached to this chat")
	}
	n := cs.Archive
	cs.Archive = 0
	e.st.MarkChat(key)
	return n, e.Save()
}

// Archive returns the number and the history of the archive attached
// to a chat; n is 0 if none is. An error tells that the attached history
// cannot be read (it may have been removed from imports/).
func (e *Engine) Archive(key string) (int, *History, error) {
	cs := e.st.Chats[key]
	if cs == nil || cs.Archive == 0 {
		return 0, nil, nil
	}
	h, err := e.ImportedHistory(cs.Archive)
	return cs.Archive, h, err
}

// DeleteImported deletes imported history n from this device: its file,
// its files, and the attachments that name it (plan 3.8: an archive is
// kept "until the user deletes it"). A chat deleted on the server whose
// history it kept loses its messages too, and stays out of the chat list
// with nothing to read, as one with no message to keep. It returns the
// history's title, or "" when the history could not be read.
func (e *Engine) DeleteImported(n int) (string, error) {
	path := e.importPath(n)
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("no imported history %d (see imported)", n)
	}
	// a damaged chat file may name it, and could not be told it is gone:
	// a later import would take its number
	for k, why := range e.st.Damaged {
		return "", Advise(fmt.Sprintf("chats/%s.json could not be read (%s) and may name this history", k, why),
			"Repair that file or restore it from a backup first.")
	}
	// a history that another one replaced goes first; the new one holds
	// its messages too, so that goes with it
	for _, k := range e.chatKeys() {
		if cs := e.st.Chats[k]; cs.Renewed == n {
			n = cs.Archived
			path = e.importPath(n)
		}
		if err := e.finishRenewal(k); err != nil {
			return "", err
		}
	}
	title := ""
	if h, _, err := e.readImported(n, false); err == nil {
		title = h.Title
	}
	var erased []string
	// No chat names it any more before it goes, so a failure in between
	// leaves an unlisted history, never a chat pointing at nothing.
	for _, k := range e.chatKeys() {
		cs := e.st.Chats[k]
		if cs.Archive == n {
			cs.Archive = 0
			e.st.MarkChat(k)
		}
		if cs.Archived == n {
			cs.Archived = -1
			cs.eraseMessages()
			delete(e.views, k)
			delete(e.kept, k)
			e.st.MarkChat(k)
			erased = append(erased, k)
		}
	}
	if err := e.Save(); err != nil {
		return "", err
	}
	for _, k := range erased {
		if err := os.RemoveAll(filepath.Join(e.st.Home, "files", k)); err != nil {
			return "", err
		}
	}
	if err := os.Remove(path); err != nil {
		return "", err
	}
	return title, os.RemoveAll(e.importFilesDir(n))
}

// eraseMessages drops what was written in a chat: every record but those
// groups and invitations are read from (joins, leaves, group names,
// invitations), which hold nothing anyone wrote to the other.
func (cs *ChatState) eraseMessages() {
	cs.rewrite = true // the log must lose them too
	cs.Records = slices.DeleteFunc(cs.Records, func(r StoredRecord) bool {
		m := storedMessage(r)
		if m == nil {
			return true
		}
		switch m.Type {
		case proto.TypeHello, proto.TypeLeave, proto.TypeMeta, proto.TypeInvite:
			return false
		}
		return true
	})
}
