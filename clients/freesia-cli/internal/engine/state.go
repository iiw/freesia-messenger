package engine

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
)

// The local state lives in a home directory. It is a full local copy
// of the account and of the history of every chat (the one-failure
// rule): the decrypted records of every messages box, the account blob,
// cursors and generations, the send queue and downloaded files. These
// files are local to this client, not protocol data, so encoding/json
// is used for them.

// Change is one change to the blob, kept until a record holding it is
// stored (section "Updating the Blob").
type Change struct {
	Op     string `json:"op"`               // one of the Op constants
	Text   string `json:"text,omitempty"`   // name or invite; for OpAdd, OpReadd, OpEntry and OpRaw the entry JSON
	Secret []byte `json:"secret,omitempty"` // OpSet: the chat
	Left   *bool  `json:"left,omitempty"`   // OpSet
	Via    string `json:"via,omitempty"`    // OpSet
	Title  string `json:"title,omitempty"`  // OpSet: a direct chat's title
}

// Blob changes (Change.Op).
const (
	OpName   = "name"   // set the display name
	OpInvite = "invite" // set the invite code
	OpAdd    = "add"    // add an entry, or show an entry marked left again
	OpReadd  = "readd"  // add an entry the blob lost; an entry it lists stays as it is
	OpSet    = "set"    // change left, via or a direct chat's title of an entry
	OpEntry  = "entry"  // replace the entry with the same secret, or add it
	OpRaw    = "raw"    // add an entry without a usable secret, once
)

// Account is the persistent state of the account.
type Account struct {
	// Format is the version of the files of the home (StateFormat). An
	// older freesia-cli would drop on its next save what it does not
	// know, so it refuses a newer home instead.
	Format   int    `json:"format"`
	Master   []byte `json:"master"`
	Server   string `json:"server"`
	Gen      uint64 `json:"gen"`    // generation of the account box; 0 if unknown
	Cursor   uint64 `json:"cursor"` // cursor of the account box
	BlobText string `json:"blob"`   // the current blob JSON
	HighRev  uint64 `json:"high_rev"`
	// LostMark is the head or seq at which a loss of records in the
	// account box was last found: the same loss is not found again while
	// the box is read again from the start, or by a later command.
	LostMark    uint64   `json:"lost_mark,omitempty"`
	Pending     []Change `json:"pending,omitempty"`
	PendingRec  []byte   `json:"pending_rec,omitempty"`   // the last blob record put, for own-record detection
	PendingRecN int      `json:"pending_rec_n,omitempty"` // how many changes it holds
	Stopped     string   `json:"stopped,omitempty"`       // why the account box can no longer be used
	Creating    bool     `json:"creating,omitempty"`      // the first blob is not stored yet
	LeakWarned  bool     `json:"leak_warned,omitempty"`
	Accepted    []string `json:"accepted,omitempty"` // servers that accepted this client before
	Refused     []string `json:"refused,omitempty"`  // servers that stopped accepting it
	// Silent holds when a server last let the whole time for an answer
	// pass, in Unix milliseconds by server key.
	Silent map[string]int64 `json:"silent,omitempty"`
	// Slow holds when a server last used up the time a sync has for it.
	Slow map[string]int64 `json:"slow,omitempty"`
	// ReadNext holds, per server, the chat whose reading ran out of that
	// server's time: the next sync begins with it, so that the chats after
	// it are read too.
	ReadNext map[string]string `json:"read_next,omitempty"`
	NextID   uint64            `json:"next_id"`
	Creates  []*Create         `json:"creates,omitempty"`
	// Continues holds what is left to do once a group that continues
	// another one is in the blob.
	Continues []*Continuation `json:"continues,omitempty"`
	Uploads   []*Upload       `json:"uploads,omitempty"`
	Outbox    []*OutItem      `json:"outbox,omitempty"`
	Rekey     *KeyChange      `json:"rekey,omitempty"`    // a change of the master secret in progress
	Offer     *Offer          `json:"offer,omitempty"`    // what this device may add to an account it signed in to again
	LeakAt    uint64          `json:"leak_at,omitempty"`  // when this device last finished a change of a leaked master secret
	Declined  []string        `json:"declined,omitempty"` // invitations the user declined, as "<chat key>:<seq>"; kept on this device only
}

// KeyChange is a change of the master secret made on this device,
// kept until it is finished (section "Changing the Master Secret").
// Account.Master stays the old secret until the old box is deleted.
type KeyChange struct {
	Master     []byte   `json:"master"`                 // the new master secret
	Invite     string   `json:"invite"`                 // the code used for the new box, in the displayed form
	Reason     string   `json:"reason"`                 // RekeyLeak, RekeyMove or RekeyRestore
	Step       int      `json:"step"`                   // the next step: 2 to 5
	FirstRec   []byte   `json:"first_rec,omitempty"`    // the record of step 2
	CloseRecs  [][]byte `json:"close_recs,omitempty"`   // every record written in step 4
	Carried    string   `json:"carried,omitempty"`      // the old blob last carried over to the new box
	NewGen     uint64   `json:"new_gen,omitempty"`      // generation of the new box
	NewBlob    string   `json:"new_blob,omitempty"`     // the current blob of the new box as last seen
	Closed     bool     `json:"closed,omitempty"`       // the closing blob of step 4 is stored
	Tries      int      `json:"tries,omitempty"`        // failed attempts of step 4
	OtherKey   bool     `json:"other_key,omitempty"`    // another device closed the old box first
	NoOtherKey bool     `json:"no_other_key,omitempty"` // the user said no other device made a new key
	Cancelled  bool     `json:"cancelled,omitempty"`    // the user dropped the change: only its new box is left to delete
	Refused    bool     `json:"refused,omitempty"`      // the user cancelled in step 5 while the server accepted neither box
	CancelAsk  bool     `json:"cancel_ask,omitempty"`   // the user wants to drop it, once the old box proves open
}

// Offer is what a device that stopped using an account may add to the
// account the user signs in to next, if the user agrees (section
// "Changing the Master Secret"): the blob changes it still kept and the
// entries of its last blob that the new blob does not list.
type Offer struct {
	Changes []Change `json:"changes,omitempty"`
	Entries []string `json:"entries,omitempty"` // entry JSON texts
}

// Create is a chat or group being created or joined, kept until its
// entry is in the blob.
type Create struct {
	ID        uint64 `json:"id"`
	Kind      string `json:"kind"` // "direct" or "group"
	Secret    []byte `json:"secret"`
	Server    string `json:"server"`
	Me        []byte `json:"me"`
	Self      []byte `json:"self,omitempty"`
	Owner     []byte `json:"owner,omitempty"`
	Title     string `json:"title"`
	Via       string `json:"via,omitempty"`
	Replaces  []byte `json:"replaces,omitempty"`
	Created   uint64 `json:"created"`
	Gen       uint64 `json:"gen"`
	HelloSeq  uint64 `json:"hello_seq"`
	FilesDone bool   `json:"files_done"`
	MetaDone  bool   `json:"meta_done"`
	EntryDone bool   `json:"entry_done"`
}

// Continuation is kept from the moment the user recreates a group or
// accepts an invitation that continues one until the old group is closed
// and everyone is invited: if it were lost when the program is killed in
// between, the user would go on writing where an excluded member reads.
type Continuation struct {
	New     string   `json:"new"` // keys of the two groups
	Old     string   `json:"old"`
	Title   string   `json:"title"`             // of the new group
	Mine    bool     `json:"mine,omitempty"`    // recreated by this device
	Exclude [][]byte `json:"exclude,omitempty"` // with Mine: the from values not invited
	Invite  []string `json:"invite,omitempty"`  // with Mine: the direct chats to invite through
}

// OutItem is a sealed record in the send queue.
type OutItem struct {
	ID        uint64 `json:"id"`
	Server    string `json:"server"`
	Chat      string `json:"chat"` // key of the chat (b64u of its messages box id)
	Files     bool   `json:"files"`
	Purpose   string `json:"purpose"` // one of the Purpose constants
	Record    []byte `json:"record"`
	Invite    string `json:"invite,omitempty"`
	Owner     []byte `json:"owner,omitempty"`
	CreateID  uint64 `json:"create_id,omitempty"`
	NotBefore int64  `json:"not_before,omitempty"` // unix ms
	Held      string `json:"held,omitempty"`       // why the server refused it: one of the Held constants
}

// What a queued record is (OutItem.Purpose).
const (
	PurposeMsg         = "msg"
	PurposeHello       = "hello"
	PurposeLeave       = "leave"
	PurposePlaceholder = "placeholder" // the first record of a files box
	PurposeMeta        = "meta"
)

// Why a queued record is held (OutItem.Held, ChatInfo.Held).
const (
	HeldQuota    = "quota"             // limit without retry
	HeldInvite   = "invite"            // the invite code is disabled
	HeldFilesBox = "files box missing" // nobody here may create the files box again
)

// Upload is a file being sent.
type Upload struct {
	ID     uint64            `json:"id"`
	Chat   string            `json:"chat"`
	Path   string            `json:"path"`
	Name   string            `json:"name"`
	Mime   string            `json:"mime"`
	Size   uint64            `json:"size"`
	Hash   []byte            `json:"hash"`
	FileID []byte            `json:"file_id"`
	Gen    uint64            `json:"gen"`
	Acked  map[uint32]uint64 `json:"acked"`
	Held   string            `json:"held,omitempty"`
	// NotBefore, as of an OutItem: a refused part waits as a message does.
	NotBefore int64 `json:"not_before,omitempty"` // unix ms
}

// StoredRecord is an opened record of a messages box.
type StoredRecord struct {
	Seq  uint64 `json:"seq"`
	TS   uint64 `json:"ts"`
	Text string `json:"text"` // the unpadded plaintext
}

// ChatState is the persistent state of one chat.
type ChatState struct {
	Secret     []byte `json:"secret"`
	Server     string `json:"server"`
	Cursor     uint64 `json:"cursor"`
	Gen        uint64 `json:"gen"`
	MinMissing uint64 `json:"min_missing,omitempty"` // lowest seq known missing; 0 if none
	Deleted    string `json:"deleted,omitempty"`     // why the chat no longer exists on the server
	// Deleting is set while this device deletes the chat on the server;
	// sync finishes a deletion that was interrupted.
	Deleting bool `json:"deleting,omitempty"`
	// Records are kept in the file named by Log, one JSON line each, of
	// which the first LogBytes bytes count: a new record is appended, and
	// only this small file is written again (review 17: a chat of 50,000
	// messages took 20 MB of writes for each new one). Records in this
	// file itself are a home of format 1; the next save moves them.
	Records  []StoredRecord `json:"records,omitempty"`
	Log      string         `json:"log,omitempty"`
	LogBytes int64          `json:"log_bytes,omitempty"`
	// logged is how many of Records are in the log; rewrite asks the next
	// save for a new log, after records were taken away.
	logged    int
	rewrite   bool
	ReadUpTo  uint64   `json:"read_up_to"`
	TaggedAll []string `json:"tagged_all,omitempty"` // contacts already given a tag by an all-contacts message
	Following bool     `json:"following"`
	// Me and Self are the user's in the chat's entry, kept for a chat that
	// the account in use no longer lists: joined again, what the user wrote
	// there stays theirs.
	Me       []byte `json:"me,omitempty"`
	Self     []byte `json:"self,omitempty"`
	Creating bool   `json:"creating,omitempty"` // created by this device, entry not in the blob yet
	Closed   string `json:"closed,omitempty"`   // continued by another group
	LastUsed int64  `json:"last_used,omitempty"`
	Archive  int    `json:"archive,omitempty"` // the imported history attached as an archive; 0 if none
	// Archived is the imported history that keeps the chat's history
	// since the chat was deleted on the server: 0 until it is kept, -1
	// when the chat had no message to keep.
	Archived int `json:"archived,omitempty"`
	// ArchivedBy is the protocol version of the client that made it, 0
	// for 1: one that did not know a message type left its messages out.
	ArchivedBy int `json:"archived_by,omitempty"`
	// Renewed is the imported history that Archived replaced, until it is
	// deleted.
	Renewed int `json:"renewed,omitempty"`
	// ReadLimit is how many records a get asks for here, after an answer
	// that did not fit in the time of its server; 0: the default.
	ReadLimit uint64 `json:"read_limit,omitempty"`
}

// State is everything in the home directory.
type State struct {
	Home    string
	Account *Account
	Chats   map[string]*ChatState
	dirty   map[string]bool
	// Notes says what loading found wrong, for the user.
	Notes []string
	// Damaged holds the chats whose file could not be read, with why.
	// Such a chat is left out (the chat list, sync, the send queue) and
	// its file is never written: only the file knew some of the chat's
	// state (a group closed for a continuation, a creation under way, the
	// history kept of a deleted chat), and a chat read again from its
	// server without it could, for one, open a closed group again to a
	// member who was left out.
	Damaged map[string]string
}

// StateFormat is the version of the home's files this freesia-cli writes.
// Raise it when a member of account.json or chats/*.json changes its
// meaning, or one whose loss on a save by an older version would harm.
const StateFormat = 2

// ChatKey returns the local key of a chat: b64u of its messages box id.
func ChatKey(secret []byte) string {
	k := fcrypto.BoxKeys(secret)
	return ijson.B64(k.ID[:])
}

// ErrNoAccount is returned when the home holds no account.
var ErrNoAccount = Advise("no account in this home", "Use create or signin.")

// writeFileAtomic replaces the file at path with data: after a crash or a
// power loss, the file holds either the old data or the new.
func writeFileAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	syncDir(filepath.Dir(path))
	return nil
}

// syncDir makes a rename in dir durable: without it, a power loss soon
// after a save can bring back the file as it was before (review 16). Some
// systems cannot sync a folder (Windows); the rename stands there anyway.
func syncDir(dir string) {
	if d, err := os.Open(dir); err == nil {
		d.Sync()
		d.Close()
	}
}

// EnsureHome creates the home directory with mode 0700. It refuses a
// folder that already holds other files: a home is this client's alone,
// and signing out deletes its folders chats, files and imports, which may
// be the user's own in a folder chosen by mistake (review 17).
func EnsureHome(home string) error {
	if err := ownHome(home); err != nil {
		return err
	}
	return makeHome(home)
}

// makeHome creates the folders of a home.
func makeHome(home string) error {
	if err := os.MkdirAll(filepath.Join(home, "chats"), 0o700); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(home, "files"), 0o700); err != nil {
		return err
	}
	os.Chmod(home, 0o700)
	return nil
}

// The names this client gives what it writes in the folders of a home: a
// chat's file and log are named by its key (b64u of 32 bytes), downloaded
// files lie in files/<key>/, imported histories are imports/<n>.json and
// imports/<n>.files/; .tmp is an atomic save under way.
var (
	ownChatFile   = regexp.MustCompile(`^[A-Za-z0-9_-]{43}(\.json|\.json\.tmp|\.[0-9a-z]+\.log)$`)
	ownFilesDir   = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
	ownImportFile = regexp.MustCompile(`^[0-9]+(\.json|\.json\.tmp|\.files)$`)
)

// removeOwn deletes what this client wrote in the folders chats, files and
// imports of a home, and each folder once empty. Anything else stays: the
// folder may have held the user's own files before it became a home
// (review 17).
func removeOwn(home string) error {
	for _, d := range []struct {
		name string
		own  *regexp.Regexp
	}{{"chats", ownChatFile}, {"files", ownFilesDir}, {"imports", ownImportFile}} {
		dir := filepath.Join(home, d.name)
		entries, err := os.ReadDir(dir)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		for _, e := range entries {
			if d.own.MatchString(e.Name()) {
				if err := os.RemoveAll(filepath.Join(dir, e.Name())); err != nil {
					return err
				}
			}
		}
		os.Remove(dir) // if nothing else is left in it
	}
	return nil
}

func isDir(path string) bool {
	fi, err := os.Stat(path)
	return err == nil && fi.IsDir()
}

// isAccountFile reports whether path holds an account of this client, not
// another program's file of that name.
func isAccountFile(path string) bool {
	data, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	// homes before review 12 wrote no format, but always a master secret
	var a struct {
		Format *int            `json:"format"`
		Master json.RawMessage `json:"master"`
	}
	return json.Unmarshal(data, &a) == nil && (a.Format != nil || len(a.Master) > 0)
}

// ownHome reports an error for a folder that is neither missing, nor
// empty, nor a home of this client: one has its lock file from the first
// command on, or its account, or at least its empty folders.
func ownHome(home string) error {
	entries, err := os.ReadDir(home)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	// Lock makes the folders before the lock file, so a home's lock has
	// chats beside it; a lone file of that name is another program's
	for _, e := range entries {
		if e.Name() == "lock" && isDir(filepath.Join(home, "chats")) ||
			e.Name() == "account.json" && isAccountFile(filepath.Join(home, e.Name())) {
			return nil
		}
	}
	for _, e := range entries {
		switch e.Name() {
		case ".DS_Store":
			continue
		case "chats", "files", "imports": // as a sign-out leaves them
			if in, err := os.ReadDir(filepath.Join(home, e.Name())); err == nil && len(in) == 0 {
				continue
			}
		}
		return Advise(home+" is a folder with other files in it, not a home of this client",
			"Choose a new or empty folder with --home.")
	}
	return nil
}

// LoadState reads the state from home. A missing account file gives a
// state with a nil Account.
func LoadState(home string) (*State, error) {
	if err := EnsureHome(home); err != nil {
		return nil, err
	}
	s := &State{Home: home, Chats: map[string]*ChatState{}, dirty: map[string]bool{}, Damaged: map[string]string{}}
	data, err := os.ReadFile(filepath.Join(home, "account.json"))
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	s.Account = &Account{}
	// the format first: a newer one may give a member another type
	var f struct {
		Format int `json:"format"`
	}
	if json.Unmarshal(data, &f) == nil && f.Format > StateFormat {
		return nil, Advise(fmt.Sprintf("this home was written by a newer freesia-cli (format %d, this one knows %d)", f.Format, StateFormat),
			"Use that version or a newer one.")
	}
	if err := json.Unmarshal(data, s.Account); err != nil {
		return nil, fmt.Errorf("account.json: %w", err)
	}
	entries, err := os.ReadDir(filepath.Join(home, "chats"))
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		// tar on a Mac adds a file "._<name>" with the attributes of <name>
		if !strings.HasSuffix(e.Name(), ".json") || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		key := strings.TrimSuffix(e.Name(), ".json")
		cs := &ChatState{}
		data, err := os.ReadFile(filepath.Join(home, "chats", e.Name()))
		if err == nil {
			err = json.Unmarshal(data, cs)
		}
		if err == nil && len(cs.Secret) == 0 {
			err = errors.New("it holds no chat")
		}
		if err == nil {
			err = cs.readLog(filepath.Join(home, "chats"))
		}
		if err != nil {
			// One damaged file (a disk fault, a hand edit) must not lock
			// the user out of every command, key and export included.
			s.Damaged[key] = err.Error()
			s.Notes = append(s.Notes, fmt.Sprintf("chats/%s could not be read (%v): that chat is left out until the file is repaired or restored from a backup; the other chats work",
				e.Name(), err))
			continue
		}
		s.Chats[key] = cs
	}
	s.dropLogs()
	return s, nil
}

// readLog appends the records of the chat's log to those of its file.
func (cs *ChatState) readLog(dir string) error {
	if len(cs.Records) > 0 {
		cs.rewrite = true // format 1: the next save moves them to a log
	}
	if cs.Log != "" {
		if strings.ContainsAny(cs.Log, `/\`) || !strings.HasSuffix(cs.Log, ".log") {
			return fmt.Errorf("it names the log %q", cs.Log)
		}
		data, err := os.ReadFile(filepath.Join(dir, cs.Log))
		if err != nil {
			return err
		}
		if int64(len(data)) < cs.LogBytes || cs.LogBytes < 0 {
			return fmt.Errorf("its log %s is %d bytes long, not %d", cs.Log, len(data), cs.LogBytes)
		}
		// what lies beyond LogBytes was appended by a save cut short
		for i, line := range strings.Split(strings.TrimSuffix(string(data[:cs.LogBytes]), "\n"), "\n") {
			if line == "" && cs.LogBytes == 0 {
				break
			}
			var r StoredRecord
			if err := json.Unmarshal([]byte(line), &r); err != nil {
				return fmt.Errorf("line %d of its log %s: %w", i+1, cs.Log, err)
			}
			cs.Records = append(cs.Records, r)
		}
	}
	if cs.Records == nil {
		cs.Records = []StoredRecord{}
	}
	cs.logged = len(cs.Records)
	return nil
}

// dropLogs removes the logs no chat file names: those of removed chats,
// and old ones whose replacement was saved. A log of a chat whose file
// could not be read stays, for its repair.
func (s *State) dropLogs() {
	named := map[string]bool{}
	for _, cs := range s.Chats {
		named[cs.Log] = true
	}
	dir := filepath.Join(s.Home, "chats")
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		name := e.Name()
		key, _, _ := strings.Cut(name, ".")
		if strings.HasSuffix(name, ".log") && !named[name] && s.Damaged[key] == "" {
			os.Remove(filepath.Join(dir, name))
		}
	}
}

// saveLog writes the records the chat's log lacks: all of them to a new
// log when records were taken away or none has a log yet, else the new
// ones appended. The chat's file, written next, makes them count.
func (cs *ChatState) saveLog(dir, key string) (old string, err error) {
	lines := func(rs []StoredRecord) ([]byte, error) {
		var b []byte
		for _, r := range rs {
			line, err := json.Marshal(r)
			if err != nil {
				return nil, err
			}
			b = append(append(b, line...), '\n')
		}
		return b, nil
	}
	if cs.rewrite || cs.Log == "" || cs.logged > len(cs.Records) {
		data, err := lines(cs.Records)
		if err != nil {
			return "", err
		}
		name := key + "." + strconv.FormatInt(time.Now().UnixNano(), 36) + ".log"
		f, err := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err != nil {
			return "", err
		}
		_, err = f.Write(data)
		if err == nil {
			err = f.Sync()
		}
		if cerr := f.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			os.Remove(filepath.Join(dir, name))
			return "", err
		}
		old, cs.Log, cs.LogBytes = cs.Log, name, int64(len(data))
		cs.logged, cs.rewrite = len(cs.Records), false
		return old, nil
	}
	if cs.logged == len(cs.Records) {
		return "", nil
	}
	data, err := lines(cs.Records[cs.logged:])
	if err != nil {
		return "", err
	}
	f, err := os.OpenFile(filepath.Join(dir, cs.Log), os.O_WRONLY, 0o600)
	if err != nil {
		return "", err
	}
	// over what a save cut short may have left after LogBytes
	err = f.Truncate(cs.LogBytes)
	if err == nil {
		_, err = f.WriteAt(data, cs.LogBytes)
	}
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return "", err
	}
	cs.LogBytes += int64(len(data))
	cs.logged = len(cs.Records)
	return "", nil
}

// MarkChat records that a chat's file must be written.
func (s *State) MarkChat(key string) { s.dirty[key] = true }

// Unsaved reports whether the file of a chat lacks its last change.
func (s *State) Unsaved(key string) bool { return s.dirty[key] }

// Save writes the account and every changed chat.
func (s *State) Save() error {
	if s.Account == nil {
		return nil
	}
	// A home of an older format says the new one before any chat file
	// moves to it: an older freesia-cli must refuse the home, not read a
	// moved chat as empty, also when this save stops halfway (review 17).
	if f := s.Account.Format; f > 0 && f < StateFormat {
		s.Account.Format = StateFormat
		if err := s.saveAccount(); err != nil {
			s.Account.Format = f
			return err
		}
	}
	keys := make([]string, 0, len(s.dirty))
	for k := range s.dirty {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		cs := s.Chats[k]
		if cs == nil || s.Damaged[k] != "" {
			continue
		}
		dir := filepath.Join(s.Home, "chats")
		old, err := cs.saveLog(dir, k)
		if err != nil {
			return err
		}
		head := *cs
		head.Records = nil
		data, err := json.Marshal(&head)
		if err != nil {
			return err
		}
		if err := writeFileAtomic(filepath.Join(dir, k+".json"), data); err != nil {
			return err
		}
		if old != "" {
			os.Remove(filepath.Join(dir, old))
		}
		delete(s.dirty, k)
	}
	s.Account.Format = StateFormat
	return s.saveAccount()
}

func (s *State) saveAccount() error {
	data, err := json.MarshalIndent(s.Account, "", " ")
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(s.Home, "account.json"), data)
}

func addUnique(list []string, s string) []string {
	if slices.Contains(list, s) {
		return list
	}
	return append(list, s)
}

func remove(list []string, s string) []string {
	out := list[:0:0]
	for _, x := range list {
		if x != s {
			out = append(out, x)
		}
	}
	return out
}
