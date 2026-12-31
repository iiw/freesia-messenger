package engine

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// errNoEntry is returned for the history of a deleted chat that the
// account does not list, as after a join that was cut off: without its
// entry nobody can tell who wrote what, or read a group's messages at all.
var errNoEntry = errors.New("the account does not list the chat")

// keepDeleted keeps the history of a chat deleted on the server as an
// imported history (plan 3.8): what export --files writes, marked
// deleted, as imports/<n>.json with the files of the local copy moved
// to imports/<n>.files/. ChatState.Archived records n, or -1 when the
// chat had no message to keep; it is done once per chat. The chat's
// records stay: groups still need them, for example to confirm a
// contact. It returns ChatState.Archived.
func (e *Engine) keepDeleted(key string) (int, error) {
	cs := e.st.Chats[key]
	if cs == nil || cs.Deleted == "" || cs.Creating || cs.Archived != 0 {
		if cs == nil {
			return 0, nil
		}
		return cs.Archived, nil
	}
	if e.entry(key) == nil && len(cs.Records) > 0 {
		return 0, errNoEntry
	}
	n, keep, err := e.importChat(key, true)
	if err != nil {
		return 0, err
	}
	cs.ArchivedBy = wire.Version
	if n == 0 {
		cs.Archived = -1
		e.st.MarkChat(key)
		return -1, nil
	}
	cs.Archived = n
	e.st.MarkChat(key)
	// The local copies go only once the number is saved, so that no
	// failure loses a file; if it cannot be saved, the import goes and
	// is made again on the next sync. The chat's file is what counts: once
	// it names the import, that stays, whatever else could not be saved.
	if err := e.Save(); err != nil && e.st.Unsaved(key) {
		cs.Archived = 0
		os.Remove(e.importPath(n))
		os.RemoveAll(e.importFilesDir(n))
		return 0, fmt.Errorf("the state could not be saved: %w", err)
	}
	for _, f := range keep {
		os.Remove(f.link)
	}
	e.dropParts(key)
	return n, nil
}

// dropParts removes the parts of files whose download was cut off when
// their chat was deleted, which nothing can finish, and the chat's folder
// in files/ if nothing else is left in it.
func (e *Engine) dropParts(key string) {
	dir := filepath.Join(e.st.Home, "files", key)
	entries, _ := os.ReadDir(dir)
	for _, en := range entries {
		if strings.HasSuffix(en.Name(), ".part") || strings.HasSuffix(en.Name(), ".part.json") {
			os.Remove(filepath.Join(dir, en.Name()))
		}
	}
	os.Remove(dir)
}

// importChat keeps the history of chat key as an imported history, as
// export --files writes it (deleted marks a chat deleted on the server),
// with the files of the local copy linked or copied into it. It returns
// the history's number, 0 when the chat has no message to keep, and the
// files kept.
func (e *Engine) importChat(key string, deleted bool) (int, []importFile, error) {
	h, files, err := e.chatHistory(key, true)
	if err != nil {
		return 0, nil, err
	}
	if len(h.Messages) == 0 {
		return 0, nil, nil
	}
	h.Deleted = deleted
	data, err := json.MarshalIndent(h, "", " ")
	if err != nil {
		return 0, nil, err
	}
	// The files are stored under the index of their message as a reader
	// sees the history, which may skip messages.
	_, withFiles, err := historyFiles(data)
	if err != nil {
		return 0, nil, err
	}
	local := map[string]string{} // by path
	for _, f := range files {
		local[h.Messages[f.item].File.Path] = f.local
	}
	h = nil // not needed while the files are stored
	var keep []importFile
	for _, it := range withFiles {
		path := local[it.file.Path]
		if path == "" {
			continue
		}
		keep = append(keep, importFile{item: it.item, size: it.file.Size, link: path,
			open: func() (io.ReadCloser, error) { return os.Open(path) }})
	}
	n, _, err := e.storeImport(data, keep, true)
	return n, keep, err
}

// AttachChatHistory shows the history of chat old above the first
// message of chat key (plan 3.8: after the replacement of a direct chat,
// the old chat's history above the new one): old is kept as an imported
// history, with its downloaded files, and attached to key as an archive.
func (e *Engine) AttachChatHistory(key, old string) (int, error) {
	if key == old {
		return 0, errors.New("a chat cannot show its own history above itself")
	}
	if e.st.Chats[key] == nil {
		return 0, Advise("the chat has no local copy yet", "Run sync.")
	}
	if e.st.Chats[old] == nil {
		return 0, Advise("the old chat has no local copy", "Run sync.")
	}
	if n := e.st.Chats[old].Archived; n > 0 { // deleted: kept already, with its files
		_, err := e.AttachArchive(key, n)
		return n, err
	}
	n, _, err := e.importChat(old, false)
	if err != nil {
		return 0, err
	}
	if n == 0 {
		return 0, errors.New("the old chat has no messages to show")
	}
	_, err = e.AttachArchive(key, n)
	return n, err
}

// keepDeletedNote keeps the history of a deleted chat (keepDeleted) and
// says where it is, to end a notice about the deletion.
func (e *Engine) keepDeletedNote(key string) string {
	n, err := e.keepDeleted(key)
	switch {
	case errors.Is(err, errNoEntry):
		return "what this device had read of it stays in the home, but cannot be shown, since the chat is not in your account"
	case err != nil:
		return fmt.Sprintf("its history stays on this device, read only; keeping it as an imported history failed (%v) and is tried again on the next sync", err)
	case n > 0:
		return fmt.Sprintf("its history is kept as imported history %d, read only (imported %d prints it)", n, n)
	}
	return "it had no messages to keep"
}

// renewArchive adds to the kept history of a deleted chat the replies,
// quotes and reactions that an older client, which did not know them, left
// out of it: they are among the chat's records. What the history holds
// stays as it is, with the names and warnings of its day, and so does
// every file. It becomes a new imported history, and the old one goes
// (finishRenewal).
func (e *Engine) renewArchive(key string) error {
	cs := e.st.Chats[key]
	if e.entry(key) == nil {
		return nil // errNoEntry: later, if ever
	}
	old := cs.Archived
	missing := slices.ContainsFunc(cs.Records, func(r StoredRecord) bool {
		m := storedMessage(r)
		return m != nil && m.Original != nil
	})
	done := func() error {
		cs.ArchivedBy = wire.Version
		e.st.MarkChat(key)
		return nil
	}
	if !missing {
		return done()
	}
	if _, err := os.Lstat(e.importPath(old)); errors.Is(err, os.ErrNotExist) {
		return done() // removed by hand
	}
	h, err := e.ImportedHistory(old)
	if err != nil {
		return nil // damaged, as imported says: it stays as it is
	}
	now, _, err := e.chatHistory(key, false)
	if err != nil {
		return err
	}
	held := map[uint64]bool{}
	from := map[uint64]int{} // of a message with a file: its index in the old history
	for i, it := range h.Messages {
		held[it.Seq] = true
		if it.File != nil {
			from[it.Seq] = i
		}
	}
	count := len(h.Messages)
	for _, it := range now.Messages {
		if it.Original != nil && !held[it.Seq] {
			h.Messages = append(h.Messages, it)
		}
	}
	if len(h.Messages) == count {
		return done()
	}
	sort.SliceStable(h.Messages, func(a, b int) bool { return h.Messages[a].Seq < h.Messages[b].Seq })
	data, err := json.MarshalIndent(h, "", " ")
	if err != nil {
		return err
	}
	var files []importFile
	for i, it := range h.Messages {
		at, ok := from[it.Seq]
		if it.File == nil || !ok {
			continue
		}
		path := filepath.Join(e.importFilesDir(old), strconv.Itoa(at))
		st, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		// as it is, also with a size that is not its message's
		files = append(files, importFile{item: i, size: uint64(st.Size()), link: path,
			open: func() (io.ReadCloser, error) { return os.Open(path) }})
	}
	n, _, err := e.storeImport(data, files, true)
	if err != nil {
		return err
	}
	// The chat's file is what counts: once it names both, finishRenewal
	// does the rest, now or in a later command.
	by := cs.ArchivedBy
	cs.Archived, cs.ArchivedBy, cs.Renewed = n, wire.Version, old
	e.st.MarkChat(key)
	if err := e.Save(); err != nil && e.st.Unsaved(key) {
		cs.Archived, cs.ArchivedBy, cs.Renewed = old, by, 0
		os.Remove(e.importPath(n))
		os.RemoveAll(e.importFilesDir(n))
		return fmt.Errorf("the state could not be saved: %w", err)
	}
	delete(e.kept, key)
	return nil
}

// finishRenewal deletes the kept history that renewArchive replaced, once
// no saved file names it.
func (e *Engine) finishRenewal(key string) error {
	cs := e.st.Chats[key]
	if cs.Renewed == 0 || len(e.st.Damaged) > 0 { // a damaged file may name it, see DeleteImported
		return nil
	}
	old := cs.Renewed
	for _, k := range e.chatKeys() {
		if other := e.st.Chats[k]; other.Archive == old {
			other.Archive = cs.Archived
			e.st.MarkChat(k)
		}
	}
	if err := e.Save(); err != nil {
		return err
	}
	if err := os.Remove(e.importPath(old)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.RemoveAll(e.importFilesDir(old)); err != nil {
		return err
	}
	cs.Renewed = 0
	e.st.MarkChat(key)
	e.warnf("chat %s was deleted on the server and its history kept by an older freesia-cli, without the replies and reactions: they are added, and it is now imported history %d, in place of %d",
		Quoted(e.chatTitle(key)), cs.Archived, old)
	return nil
}

// keepAllDeleted keeps the history of every chat deleted before this
// was done on deletion, or whose keeping failed. A chat that the account
// does not list waits (errNoEntry).
func (e *Engine) keepAllDeleted() {
	for _, k := range e.chatKeys() {
		if cs := e.st.Chats[k]; cs.Archived > 0 && cs.ArchivedBy < wire.Version {
			if err := e.renewArchive(k); err != nil {
				e.warnf("adding the replies and reactions to the history of the deleted chat %s failed (%v); it is tried again on the next sync", Quoted(e.chatTitle(k)), err)
			}
		}
		if e.st.Chats[k].Archived > 0 {
			e.dropParts(k) // an older version left them
		}
		if err := e.finishRenewal(k); err != nil {
			e.warnf("replacing the history of the deleted chat %s failed (%v); it is tried again on the next sync", Quoted(e.chatTitle(k)), err)
		}
		if cs := e.st.Chats[k]; cs.Deleted != "" && cs.Archived == 0 && !cs.Creating && e.entry(k) != nil {
			e.warnf("chat %s was deleted on the server (%s): %s", Quoted(e.chatTitle(k)), cs.Deleted, e.keepDeletedNote(k))
		}
	}
}
