package engine

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"mime"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"

	"golang.org/x/crypto/blake2b"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/emoji"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// filesKeys returns the keys of a chat's files box.
func filesKeys(chatSecret []byte) fcrypto.Keys {
	fs := fcrypto.FilesSecret(chatSecret)
	return fcrypto.BoxKeys(fs[:])
}

// SendFile uploads a file to a chat and then writes its file message
// (section "Sending a File").
func (e *Engine) SendFile(key, path string) error {
	if err := e.writable(key); err != nil {
		return err
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	f, err := os.Open(abs)
	if err != nil {
		return err
	}
	hash, size, err := hashAll(f)
	f.Close()
	if err != nil {
		return err
	}
	name := ijson.CleanString(filepath.Base(abs))
	mt := mime.TypeByExtension(filepath.Ext(abs))
	up := &Upload{ID: e.newID(), Chat: key, Path: abs, Name: name, Mime: ijson.CleanString(mt), Size: uint64(size),
		Hash: hash, FileID: fcrypto.Random(16), Acked: map[uint32]uint64{}}
	e.acct().Uploads = append(e.acct().Uploads, up)
	if err := e.Save(); err != nil {
		return err
	}
	e.sending = up.ID
	defer func() { e.sending = 0 }()
	if err := e.sentOrQueued(up.ID, e.Sync()); err != nil {
		return err
	}
	for _, u := range e.acct().Uploads {
		if u.ID == up.ID {
			if u.Held != "" {
				return withAdvice(fmt.Errorf("the file is queued: %s", u.Held), "It is retried on the next sync: do not send it again.")
			}
			return Advise("the upload did not finish; the file stays queued", "It continues on the next sync: do not send it again.")
		}
	}
	return nil
}

// resumeUploads continues every unfinished upload.
func (e *Engine) resumeUploads() bool {
	progress := false
	uploads := slices.Clone(e.acct().Uploads)
	// the one the user waits for first
	sort.SliceStable(uploads, func(i, j int) bool { return uploads[i].ID == e.sending && uploads[j].ID != e.sending })
	for _, u := range uploads {
		done, err := e.upload(u)
		// SendFile itself tells why its file waits
		if err != nil && !(u.Held != "" && u.ID == e.sending) {
			e.warnf("file %q: %v", u.Name, err)
		}
		if done {
			progress = true
			if err != nil {
				e.lose(u.ID, strings.TrimPrefix(err.Error(), "not sent: "))
			}
			e.removeUpload(u.ID)
		}
	}
	return progress
}

// retryUploads lets the next sync send the files that a server of match
// refused to store for now, like retryHeld for records.
func (e *Engine) retryUploads(match func(server string) bool) {
	for _, u := range e.acct().Uploads {
		if cs := e.st.Chats[u.Chat]; cs != nil && match(cs.Server) {
			u.NotBefore = 0
		}
	}
}

func (e *Engine) removeUpload(id uint64) {
	e.acct().Uploads = slices.DeleteFunc(e.acct().Uploads, func(u *Upload) bool { return u.ID == id })
}

// hashAll returns the hash and the length of what can be read from r.
func hashAll(r io.Reader) ([]byte, int64, error) {
	h, _ := blake2b.New256(nil)
	n, err := io.Copy(h, r)
	return h.Sum(nil), n, err
}

// maxSkip is how many records of others may lie between the parts of a
// file being sent. Their numbers go into the file message, which is at most
// 1 MiB long. The server chooses the numbers: without a limit, two parts
// far apart would make a list larger than the memory.
const maxSkip = 100_000

var errFarApart = errors.New("not sent: the server numbers the parts of the file too far apart")

// skipped returns how many records lie between the parts acknowledged.
func skipped(acked map[uint32]uint64) uint64 {
	if len(acked) == 0 {
		return 0
	}
	first, last := ^uint64(0), uint64(0)
	for _, sq := range acked {
		first, last = min(first, sq), max(last, sq)
	}
	return last - first - min(last-first, uint64(len(acked)-1))
}

// upload sends the parts of a file that were not acknowledged. It
// reports whether the upload is over (finished or dropped).
func (e *Engine) upload(u *Upload) (bool, error) {
	cs := e.st.Chats[u.Chat]
	if cs == nil && e.st.Damaged[u.Chat] != "" {
		return false, nil // kept until the chat's file is repaired
	}
	if cs == nil || cs.Deleted != "" {
		return true, errors.New("the chat no longer exists")
	}
	if by := e.ContinuedBy(u.Chat); by != "" {
		return true, errors.New("not sent: the group is " + by)
	}
	if e.Refused(cs.Server) {
		e.tellRefused(cs.Server)
		return false, nil
	}
	if u.ID == e.sending {
		e.sendingTo = cs.Server
		defer func() { e.sendingTo = "" }()
	}
	s, err := e.conn(cs.Server)
	if err != nil {
		return false, err
	}
	// asked after connecting, which reads the account box: another device
	// may have left the chat
	if en := e.entry(u.Chat); en != nil && en.Left {
		if en.Kind == proto.EntryGroup {
			return true, errors.New("not sent: you left the group")
		}
		return true, errors.New("not sent: you hid the chat")
	}
	// asked after connecting, which ends the wait
	now := e.now().UnixMilli()
	if u.NotBefore > now {
		return false, nil
	}
	fk := filesKeys(cs.Secret)
	parts := proto.Parts(u.Size)
	f, err := os.Open(u.Path)
	if err != nil {
		return true, fmt.Errorf("cannot read the file any more: %v", err)
	}
	defer f.Close()
	buf := make([]byte, proto.PartSize)
	wait := func(why string) (bool, error) {
		u.Held = why
		u.NotBefore = now + hourMS
		return false, errors.New(why + "; the file stays queued and is retried later")
	}
	// The file is sent again from the start when the files box was
	// created again or lost records (section "Sending a File"); a box
	// that keeps changing stops the upload until the next sync.
	restarts := 0
	restart := func() error {
		restarts++
		if restarts > 3 {
			return errors.New("the files box keeps changing")
		}
		u.Acked = map[uint32]uint64{}
		return nil
	}
	for i := uint64(0); i < parts; i++ {
		if _, ok := u.Acked[uint32(i)]; ok {
			continue
		}
		n, err := f.ReadAt(buf[:min(proto.PartSize, u.Size-i*proto.PartSize)], int64(i*proto.PartSize))
		if err != nil && !(errors.Is(err, io.EOF) && uint64(n) == min(proto.PartSize, u.Size-i*proto.PartSize)) {
			return true, fmt.Errorf("the file changed while it was sent: %v", err)
		}
		rec := fcrypto.Seal(fk, proto.FilePart(u.FileID, uint32(i), buf[:n]))
		ctx, cancel := e.ctx()
		ok, err := s.conn.Put(ctx, wire.PutReq{Box: fk.ID, Token: fk.Token, Record: rec})
		cancel()
		switch code := wire.Code(err); code {
		case "":
			if err != nil {
				e.dropConn(s)
				return false, err
			}
			u.Held = ""
			var maxSeq uint64
			for _, sq := range u.Acked {
				maxSeq = max(maxSeq, sq)
			}
			if (u.Gen != 0 && ok.HasGen && ok.Gen != u.Gen) || (maxSeq > 0 && ok.Seq > maxSeq+lostGap) {
				// The files box was created again, or the server lost
				// records.
				if err := restart(); err != nil {
					return false, err
				}
				u.Gen = ok.Gen
				u.Acked[uint32(i)] = ok.Seq
				i = ^uint64(0) // restart the loop at 0
				e.saveOrWarn()
				continue
			}
			if ok.HasGen {
				u.Gen = ok.Gen
			}
			u.Acked[uint32(i)] = ok.Seq
			if skipped(u.Acked) > maxSkip {
				return true, errFarApart
			}
			if i%8 == 7 {
				e.saveOrWarn()
			}
		case "limit", "invite":
			if ms, ok := wire.RetryAfter(err); ok {
				u.NotBefore = now + int64(ms)
				return false, nil
			}
			return wait(refused(code, "the chat creator's invite code"))
		case "notfound":
			if !e.recreateFilesBox(s, u.Chat) {
				return wait("the files box was deleted and only the chat's creator (or a participant with an account on its server) can create it again")
			}
			if err := restart(); err != nil {
				return false, err
			}
			u.Gen = 0
			i = ^uint64(0)
			continue
		default:
			return true, fmt.Errorf("the server refused a part (%s)", code)
		}
	}
	if skipped(u.Acked) > maxSkip {
		return true, errFarApart // all acknowledged to an earlier version
	}
	// Every part is acknowledged. A file edited since it was queued would
	// not match its hash: nobody could download it.
	if h, _, err := hashAll(io.NewSectionReader(f, 0, int64(u.Size))); err != nil || !bytes.Equal(h, u.Hash) {
		return true, errors.New("the file changed while it was sent")
	}
	// Write the file message, which takes the place of the upload.
	fm := &proto.FileMeta{File: u.FileID, Name: u.Name, Mime: u.Mime, Size: u.Size, Hash: u.Hash, Skip: []uint64{}}
	if parts > 0 {
		seqs := map[uint64]bool{}
		fm.First = ^uint64(0)
		for _, sq := range u.Acked {
			seqs[sq] = true
			fm.First = min(fm.First, sq)
			fm.Last = max(fm.Last, sq)
		}
		for sq := fm.First + 1; sq < fm.Last; sq++ {
			if !seqs[sq] {
				fm.Skip = append(fm.Skip, sq)
			}
		}
	}
	me := e.myMe(u.Chat)
	tagged := slices.Clone(cs.TaggedAll)
	if err := e.queueMessageAs(u.ID, u.Chat, proto.FileJSON(randomID(), e.nowMS(), me, fm), proto.TypeFile, PurposeMsg); err != nil {
		return true, err
	}
	e.removeUpload(u.ID)
	// Saved before it is sent: a command killed after the server stored the
	// message would find the upload again and write a second message.
	if err := e.Save(); err != nil {
		e.removeOut(u.ID)
		cs.TaggedAll = tagged
		e.st.MarkChat(u.Chat)
		e.acct().Uploads = append(e.acct().Uploads, u)
		return false, fmt.Errorf("the state could not be saved: %w", err)
	}
	e.flushOutbox(cs.Server)
	return true, nil
}

// recreateFilesBox creates a deleted files box again with a placeholder
// (section "Files Box"), if this user may: the account's server is the
// chat's server, and for a group the user is its owner.
func (e *Engine) recreateFilesBox(s *srv, key string) bool {
	en := e.entry(key)
	b := e.Blob()
	if en == nil || b == nil || !proto.SameServer(en.Server, e.acct().Server) {
		return false
	}
	if en.Kind == proto.EntryGroup && en.Owner == nil {
		return false
	}
	fk := filesKeys(en.Secret)
	ctx, cancel := e.ctx()
	defer cancel()
	_, err := s.conn.Put(ctx, wire.PutReq{Box: fk.ID, Token: fk.Token, Invite: b.Invite, Owner: ownerToken(en.Owner), Record: fcrypto.Seal(fk, nil)})
	if err != nil {
		e.warnf("creating the files box again failed: %v", err)
		return false
	}
	return true
}

// FreeFiles deletes every record of a chat's files box (section "Files
// Box"): the file messages stay, the files can no longer be downloaded.
func (e *Engine) FreeFiles(key string) error {
	en := e.entry(key)
	cs := e.st.Chats[key]
	if en == nil || cs == nil {
		return errors.New("unknown chat")
	}
	if en.Kind == proto.EntryGroup && en.Owner == nil {
		return errors.New("only the owner can free the files of a group")
	}
	s, err := e.conn(cs.Server)
	if err != nil {
		return err
	}
	fk := filesKeys(cs.Secret)
	_, end, err := e.get(s, wire.GetReq{Box: fk.ID, Token: fk.Token, Limit: 1})
	if err != nil {
		return err
	}
	if end.Head == 0 {
		return nil
	}
	ctx, cancel := e.ctx()
	defer cancel()
	// An upload under way loses the parts already there: it sends them
	// again. Saved first, so that a lost answer cannot hide it.
	for _, u := range e.acct().Uploads {
		if u.Chat == key {
			maps.DeleteFunc(u.Acked, func(_ uint32, seq uint64) bool { return seq <= end.Head })
		}
	}
	if err := e.Save(); err != nil {
		return err
	}
	return s.conn.Del(ctx, wire.DelReq{Box: fk.ID, Token: fk.Token, Upto: end.Head, Owner: ownerToken(en.Owner)})
}

// FindFile returns the file message of a chat with the given seq (the
// #number read prints), or the start of its message or file id. The
// seq of any message wins over an id that starts with the same
// characters.
func (e *Engine) FindFile(key, ref string) (*ViewMsg, error) {
	if ref == "" {
		return nil, errors.New("name the file message by its #number")
	}
	msgs, _ := e.Messages(key)
	isFile := func(m *ViewMsg) bool { return m.Msg.Type == proto.TypeFile && m.Msg.File != nil && m.Shown }
	for _, m := range msgs {
		if strconv.FormatUint(m.Seq, 10) == ref {
			if !isFile(m) {
				return nil, fmt.Errorf("#%s is not a file message", ref)
			}
			return m, nil
		}
	}
	var found []*ViewMsg
	for _, m := range msgs {
		if isFile(m) && (strings.HasPrefix(ijson.B64(m.Msg.ID), ref) || strings.HasPrefix(ijson.B64(m.Msg.File.File), ref)) {
			found = append(found, m)
		}
	}
	switch len(found) {
	case 0:
		return nil, fmt.Errorf("no file message %q in this chat", ref)
	case 1:
		return found[0], nil
	}
	return nil, fmt.Errorf("%q names several file messages", ref)
}

// localFile returns the path of a file message's file in the local
// copy.
func (e *Engine) localFile(key string, vm *ViewMsg) string {
	return filepath.Join(e.st.Home, "files", key, ijson.B64(vm.Msg.ID))
}

// FilesToDownload lists the file messages of a chat whose file is not
// in the local copy, newest first, as the PWA's downloadAll
// (js/files.js) picks them: every file message shown, whoever wrote it.
func (e *Engine) FilesToDownload(key string) []*ViewMsg {
	msgs, _ := e.Messages(key)
	var out []*ViewMsg
	for i := len(msgs) - 1; i >= 0; i-- {
		m := msgs[i]
		if !m.Shown || m.Msg.Type != proto.TypeFile || m.Msg.File == nil {
			continue
		}
		if _, ok := e.completeCopy(key, m); ok {
			continue
		}
		out = append(out, m)
	}
	return out
}

// completeCopy returns the local copy of a file message's file, if it
// is complete: as GetFile, a local copy counts only if its size and
// hash match the message. A chat deleted on the server has its files in
// its imported history.
func (e *Engine) completeCopy(key string, m *ViewMsg) (string, bool) {
	if m.Msg.File == nil {
		return "", false
	}
	local := e.localFile(key, m)
	if kept := e.keptFile(key, m); kept != "" {
		local = kept
	}
	st, err := os.Stat(local)
	if err != nil || !st.Mode().IsRegular() || uint64(st.Size()) != m.Msg.File.Size || hashFile(local) != string(m.Msg.File.Hash) {
		return "", false
	}
	return local, true
}

// ErrFileUnavailable is returned when parts of a file are missing.
var ErrFileUnavailable = errors.New("the file is no longer available on the server")

// ErrFileDamaged is returned when a downloaded file fails a check.
var ErrFileDamaged = errors.New("the file is damaged")

// GetFile downloads a file (section "Receiving a File") into the local
// copy and returns its path there. A file downloaded before is not
// downloaded again. A download that loses its connection keeps the parts
// it has (<file>.part, with what it reached in <file>.part.json) and the
// next GetFile asks the server only for the rest (plan 5.8); a file
// found missing or damaged starts over.
func (e *Engine) GetFile(key string, vm *ViewMsg) (string, error) {
	cs := e.st.Chats[key]
	fm := vm.Msg.File
	if here, ok := e.completeCopy(key, vm); ok {
		return here, nil
	}
	dir := filepath.Join(e.st.Home, "files", key)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	local := e.localFile(key, vm)
	tmp := local + ".part"
	side := tmp + ".json"
	ps := loadPartState(side, fm)
	flag := os.O_CREATE | os.O_RDWR
	if _, err := os.Stat(tmp); ps == nil || err != nil {
		flag |= os.O_TRUNC // no earlier attempt, or its parts are gone: start over
		ps = &partState{File: ijson.B64(fm.File), After: fm.First - 1}
	}
	parts := proto.Parts(fm.Size)
	if n := len(ps.Have); n > 0 {
		e.warnf("resuming the download of %s: %d of %d parts are already here", SanitizeName(fm.Name), n, parts)
	}
	out, err := os.OpenFile(tmp, flag, 0o600)
	if err != nil {
		return "", err
	}
	keep := false
	defer func() {
		out.Close()
		if !keep {
			os.Remove(tmp)
			os.Remove(side)
		}
	}()
	if parts > 0 {
		err := e.fetchParts(cs, fm, out, ps, func() error {
			if err := out.Sync(); err != nil {
				return err
			}
			data, err := json.Marshal(ps)
			if err != nil {
				return err
			}
			return writeFileAtomic(side, data)
		})
		if err != nil {
			// a lost connection or a full disk keeps what is here
			keep = !errors.Is(err, ErrFileUnavailable) && !errors.Is(err, ErrFileDamaged)
			return "", err
		}
	}
	if err := out.Truncate(int64(fm.Size)); err != nil {
		return "", err
	}
	if err := out.Sync(); err != nil {
		return "", err
	}
	out.Close()
	if hashFile(tmp) != string(fm.Hash) {
		return "", fmt.Errorf("%w: its hash does not match", ErrFileDamaged)
	}
	if err := os.Rename(tmp, local); err != nil {
		return "", err
	}
	syncDir(filepath.Dir(local))
	return local, nil
}

// partState is how far an interrupted download got: the files box's
// generation, the position read up to, and the parts written.
type partState struct {
	File    string   `json:"file"` // the file id, b64u
	Gen     uint64   `json:"gen"`
	After   uint64   `json:"after"`
	Have    []uint32 `json:"have"`
	Damaged bool     `json:"damaged,omitempty"`
}

// loadPartState reads the state of an interrupted download of fm, or
// nil when there is none for this file.
func loadPartState(path string, fm *proto.FileMeta) *partState {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	ps := &partState{}
	if json.Unmarshal(data, ps) != nil || ps.File != ijson.B64(fm.File) || ps.After < fm.First-1 || ps.After > fm.Last {
		return nil
	}
	return ps
}

// partsBatch is how many parts of a file to ask for next, given how long
// the last answer took. A lost connection loses the whole answer, so on a
// slow link it holds one part.
func partsBatch(took time.Duration) uint64 {
	if took < 2*time.Second {
		return 4
	}
	return 1
}

// fetchParts reads the parts of a file from its files box into out,
// from where ps says an earlier attempt stopped, and calls saved after
// each answer so that ps can be kept.
func (e *Engine) fetchParts(cs *ChatState, fm *proto.FileMeta, out *os.File, ps *partState, saved func() error) error {
	if e.Refused(cs.Server) {
		return ErrNoLongerAccepted
	}
	s, err := e.conn(cs.Server)
	if err != nil {
		return err
	}
	fk := filesKeys(cs.Secret)
	parts := proto.Parts(fm.Size)
	skip := map[uint64]bool{}
	for _, sq := range fm.Skip {
		skip[sq] = true
	}
	have := map[uint32]bool{}
	for _, n := range ps.Have {
		have[n] = true
	}
	damaged := ps.Damaged
	after := ps.After
	gen := ps.Gen
	limit := uint64(1)
	for after < fm.Last {
		asked, from := time.Now(), after
		recs, end, err := e.get(s, wire.GetReq{Box: fk.ID, Token: fk.Token, After: after, Limit: limit})
		limit = partsBatch(time.Since(asked))
		if wire.Code(err) == "notfound" {
			return ErrFileUnavailable
		}
		if err != nil {
			return err
		}
		if gen != 0 && end.Gen != gen {
			return ErrFileUnavailable
		}
		gen = end.Gen
		sort.Slice(recs, func(i, j int) bool { return recs[i].Seq < recs[j].Seq })
		for _, r := range recs {
			after = max(after, r.Seq)
			if r.Seq > fm.Last || r.Seq < fm.First || skip[r.Seq] {
				continue
			}
			pt, err := fcrypto.Open(fk, r.Record)
			if err != nil {
				continue
			}
			id, num, data, ok := proto.ParseFilePart(pt)
			if !ok || string(id) != string(fm.File) || uint64(num) >= parts || have[num] {
				continue
			}
			have[num] = true
			want := uint64(proto.PartSize)
			if uint64(num) == parts-1 {
				want = fm.Size - (parts-1)*proto.PartSize
			}
			if uint64(len(data)) != want {
				damaged = true
				continue
			}
			if _, err := out.WriteAt(data, int64(num)*proto.PartSize); err != nil {
				delete(have, num)
				return err
			}
		}
		ps.After, ps.Gen, ps.Damaged = after, gen, damaged
		ps.Have = ps.Have[:0]
		for n := range have {
			ps.Have = append(ps.Have, n)
		}
		slices.Sort(ps.Have)
		if err := saved(); err != nil {
			return err
		}
		if !end.More {
			break
		}
		if after == from {
			return errEmptyAnswer
		}
	}
	if uint64(len(have)) < parts {
		return ErrFileUnavailable
	}
	if damaged {
		return fmt.Errorf("%w: a part has the wrong length", ErrFileDamaged)
	}
	return nil
}

func hashFile(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	h, _ := blake2b.New256(nil)
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	return string(h.Sum(nil))
}

// --- File names ---

var reservedNames = map[string]bool{
	"CON": true, "PRN": true, "AUX": true, "NUL": true, "CONIN$": true, "CONOUT$": true,
	"COM1": true, "COM2": true, "COM3": true, "COM4": true, "COM5": true, "COM6": true, "COM7": true, "COM8": true, "COM9": true,
	"LPT1": true, "LPT2": true, "LPT3": true, "LPT4": true, "LPT5": true, "LPT6": true, "LPT7": true, "LPT8": true, "LPT9": true,
}

// isBidiControl reports bidirectional formatting characters.
func isBidiControl(r rune) bool {
	switch {
	case r == 0x061C, r == 0x200E, r == 0x200F:
		return true
	case r >= 0x202A && r <= 0x202E:
		return true
	case r >= 0x2066 && r <= 0x2069:
		return true
	}
	return false
}

// SanitizeName reduces a received file name to a plain file name that
// cannot point into another folder (section "Client Requirements"). A
// leading dot is replaced: the file would be hidden, and some names are
// run or obeyed by other programs where they lie (.zshenv, .npmrc).
func SanitizeName(name string) string {
	var b strings.Builder
	for _, r := range ijson.CleanString(name) {
		switch {
		case unicode.IsControl(r), isBidiControl(r), unicode.Is(unicode.Cf, r):
			continue
		case r == '/', r == '\\', r == ':', r == '*', r == '?', r == '"', r == '<', r == '>', r == '|':
			b.WriteRune('_')
		default:
			b.WriteRune(r)
		}
	}
	s := strings.TrimRight(b.String(), ". ")
	s = strings.TrimLeft(s, " ")
	if len(s) > 200 {
		cut := 200
		for cut > 0 && !utf8Start(s[cut]) {
			cut--
		}
		s = strings.TrimRight(s[:cut], ". ")
	}
	if s == "" || s == "." || s == ".." {
		return "file"
	}
	if s[0] == '.' {
		s = "_" + s[1:]
	}
	base := strings.ToUpper(s)
	if i := strings.IndexByte(base, '.'); i >= 0 {
		base = base[:i]
	}
	if reservedNames[strings.TrimRight(base, " ")] {
		s = "_" + s
	}
	return s
}

// notAFile reports whether a name among the downloaded files is a
// download not finished, or what tar on a Mac adds for a file ("._<name>").
func notAFile(name string) bool {
	return strings.Contains(name, ".part") || strings.HasPrefix(name, "._")
}

func utf8Start(c byte) bool { return c&0xC0 != 0x80 }

// SafeText makes untrusted text safe to print to a terminal: control
// characters and bidirectional formatting characters are shown as
// escapes, so they cannot move the cursor or reorder the line.
func SafeText(s string) string {
	var b strings.Builder
	for _, r := range ijson.CleanString(s) {
		switch {
		case r == '\n':
			b.WriteString("\n    ")
		case r == '\t':
			b.WriteRune(' ')
		case unicode.IsControl(r) || isBidiControl(r):
			fmt.Fprintf(&b, "\\u{%04X}", r)
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// Quoted puts a text of others in quotation marks for a line of output:
// on one line, with its own quotation marks and backslashes escaped, so
// that it ends where it seems to end. SafeText still has to be applied.
func Quoted(s string) string {
	return `"` + strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ", `\`, `\\`, `"`, `\"`).Replace(s) + `"`
}

// ShowName returns a name or a title as lines of output show it: as it
// is, or Quoted if it is blank or holds a character that means something
// there, or looks like one, as in "Bob, Carol" or "Alice (you)".
func ShowName(name string) string {
	special := func(r rune) bool {
		return strings.ContainsRune("\"\\,;:#，；：＃\r\n", r) || unicode.In(r, unicode.Ps, unicode.Pe)
	}
	if strings.TrimSpace(name) == "" || strings.ContainsFunc(name, special) {
		return Quoted(name)
	}
	return name
}

// ShowEmoji returns the text of a reaction as it is if it is an emoji
// this client knows, with all of its U+FE0F or none, and Quoted
// otherwise: any text of 64 bytes may stand there.
func ShowEmoji(s string) string {
	if full, ok := emoji.Qualify(s); ok && (s == full || !strings.ContainsRune(s, '\uFE0F')) {
		return s
	}
	return Quoted(s)
}

// LocalCopy is what the local copy of a chat's files takes.
type LocalCopy struct {
	Chat  string // the chat's key
	Files int
	Bytes int64
}

// LocalFiles reports the downloaded files of each chat that has any in
// the local copy (files/<chat>/), for key or, when key is "", for every
// chat (plan 5.8, "Local copies": the space they take).
func (e *Engine) LocalFiles(key string) []LocalCopy {
	keys := e.chatKeys()
	if key != "" {
		keys = []string{key}
	}
	var out []LocalCopy
	for _, k := range keys {
		entries, err := os.ReadDir(filepath.Join(e.st.Home, "files", k))
		if err != nil {
			continue
		}
		c := LocalCopy{Chat: k}
		for _, en := range entries {
			if notAFile(en.Name()) {
				continue
			}
			if st, err := en.Info(); err == nil && st.Mode().IsRegular() {
				c.Files++
				c.Bytes += st.Size()
			}
		}
		if c.Files > 0 {
			out = append(out, c)
		}
	}
	return out
}

// DropLocalFiles removes the downloaded files of a chat that the server
// still holds from the local copy: file get or get-all downloads them
// again. A file the server no longer has stays, since this copy may be
// the only one. It returns what was removed and how many files were kept.
// When the server cannot be asked, nothing is removed. A chat deleted on
// the server whose history is not kept yet is refused, since its files
// exist nowhere else.
func (e *Engine) DropLocalFiles(key string) (dropped LocalCopy, kept int, err error) {
	dropped.Chat = key
	cs := e.st.Chats[key]
	if cs == nil {
		return dropped, 0, errors.New("unknown chat")
	}
	dir := filepath.Join(e.st.Home, "files", key)
	var held serverFiles // a deleted chat: the server holds nothing
	switch {
	case cs.Deleted == "":
		if held, err = e.filesOnServer(cs); err != nil {
			return dropped, 0, err
		}
	case cs.Archived == 0:
		return dropped, 0, Advise("the chat was deleted on the server and its files are the only copy",
			"Run sync: its history and files are then kept as an imported history.")
	}
	onServer := map[string]bool{} // names of the copies the server has too
	// from the records, not from Messages: a group the account no longer
	// lists shows none. A copy is kept when any record with its id names
	// a file the server no longer has: another sender may reuse the id of
	// a file message the view shows (review 18).
	for _, r := range cs.Records {
		if m := storedMessage(r); m != nil && m.File != nil {
			id := ijson.B64(m.ID)
			if held.has(m.File, r.TS) {
				if _, seen := onServer[id]; !seen {
					onServer[id] = true
				}
			} else {
				onServer[id] = false
			}
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return dropped, 0, err
	}
	for _, en := range entries {
		part := notAFile(en.Name())
		if !part && !onServer[en.Name()] {
			kept++
			continue
		}
		st, err := en.Info()
		if err != nil {
			return dropped, kept, err
		}
		if err := os.RemoveAll(filepath.Join(dir, en.Name())); err != nil {
			return dropped, kept, err
		}
		if !part {
			dropped.Files++
			dropped.Bytes += st.Size()
		}
	}
	return dropped, kept, nil
}

// serverFiles is what a chat's files box holds: the seq numbers of its
// first and last record, both 0 for none, and when the server stored the
// first one.
type serverFiles struct{ first, last, since uint64 }

// has reports whether the box holds the file of a message the server
// stored at ts. Records are only ever deleted from the first one up (del
// with upto), so a file whose parts lie in between is whole. Parts are
// stored before their message: a box whose first record is later than
// the message was created again since, and its numbers mean other parts.
// A jump between the file and the head means a server restored from a
// backup, which may have lost the file: it counts as not there.
func (h serverFiles) has(f *proto.FileMeta, ts uint64) bool {
	return h.first > 0 && f.First >= h.first && f.Last <= h.last && h.last-f.Last < lostGap && ts >= h.since
}

// storedMessage returns the message of a stored record, of a direct chat
// or a group; nil if it cannot be read.
func storedMessage(r StoredRecord) *proto.Message {
	if m, err := proto.ParseMessage([]byte(r.Text)); err == nil {
		return m
	}
	if g, err := proto.ParseGroupRecord([]byte(r.Text)); err == nil {
		return g.Msg
	}
	return nil
}

// filesOnServer asks what a chat's files box holds.
func (e *Engine) filesOnServer(cs *ChatState) (serverFiles, error) {
	s, err := e.conn(cs.Server)
	if err != nil {
		return serverFiles{}, err
	}
	fk := filesKeys(cs.Secret)
	recs, end, err := e.get(s, wire.GetReq{Box: fk.ID, Token: fk.Token, Limit: 1})
	if wire.Code(err) == "notfound" {
		return serverFiles{}, nil
	}
	if err != nil || len(recs) == 0 {
		return serverFiles{}, err
	}
	return serverFiles{first: recs[0].Seq, last: end.Head, since: recs[0].TS}, nil
}
