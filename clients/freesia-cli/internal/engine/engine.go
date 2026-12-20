// Package engine is the Freesia client: account, chats, groups and
// files on top of the wire protocol, with a full local copy of the
// history in a home directory.
package engine

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// lostGap is the jump of a seq or head that shows that a server lost
// records (section "Boxes").
const lostGap = 1 << 31

// Engine is one client working on one home directory. It is not safe
// for concurrent use: one goroutine drives it.
type Engine struct {
	// Warn tells the user something; Timeout limits each request. Set
	// them before the first call.
	Warn    func(msg string)
	Timeout time.Duration

	st     *State
	dialer wire.Dialer
	now    func() time.Time
	// retryDelay is the first delay, doubled each time, before the next
	// box is tried when a server closes before hi, and before a new
	// connection when the server answered HTTP 429.
	retryDelay time.Duration
	// answer and answerShort are answerWithin and answerWithinShort.
	answer, answerShort time.Duration

	conns map[string]*srv
	// lostSaid: in listen, the servers it said are out of reach (server
	// key → address); their failures are not said again until they are back
	lostSaid map[string]string
	wake     chan struct{}
	// toldNewer is set once the user was told that something needs a
	// newer version of the client.
	toldNewer bool
	// lost says, by the id of a queued message or upload, why it left the
	// queue without being sent.
	lost map[uint64]string
	// fresh collects the chats that got new records, for listen.
	fresh map[string]bool
	// blobChanged is set when the current blob changes.
	blobChanged bool
	// blob is the parsed blobText, the last Account.BlobText Blob saw.
	blobText string
	blob     *proto.Blob
	// healReread marks groups whose account box was read again before
	// writing a missing hello or leave.
	healReread map[string]bool
	// nameCheck marks the groups that selfHeal compares with the name in
	// the blob: those read anew on a connection, and all after SetName. A
	// name another device changes while this one listens is that device's
	// to tell.
	nameCheck map[string]bool
	// views keeps the last GroupView of each group.
	views   map[string]cachedView
	sending uint64 // the upload SendFile waits for
	// sendingTo is the server that upload goes to, while it is sent.
	sendingTo string
	// waited holds, during a sync, what it has waited for servers that are
	// not the account's own; foreignWait limits it.
	waited      map[string]*used
	foreignWait time.Duration
	// foreignLongest limits all of it, however much arrives; shorter in tests.
	foreignLongest time.Duration

	// retryAt and backoff hold the reconnection delays of servers.
	retryAt map[string]time.Time
	backoff map[string]time.Duration
	// joining is the chat whose key the user has just entered: its box
	// names the first request to its server.
	joining string
	// toldRefused holds the servers the user was told no longer accept
	// this client.
	toldRefused map[string]bool
	// recreated holds whom continueGroups invited, by the new group's key.
	recreated map[string]*RecreateResult
	// kept holds, by chat and seq, where the files of chats deleted on
	// the server are kept.
	kept map[string]map[uint64]string
}

type srv struct {
	server     string
	conn       wire.Conn
	aside      map[[32]byte]map[uint64]wire.Rec
	subscribed map[[32]byte]bool
}

// New returns an engine for a loaded state.
func New(st *State, d wire.Dialer) *Engine {
	e := &Engine{
		st:             st,
		dialer:         d,
		now:            time.Now,
		Warn:           func(string) {},
		Timeout:        120 * time.Second,
		retryDelay:     time.Second,
		foreignWait:    foreignWait,
		foreignLongest: foreignLongest,
		answer:         answerWithin,
		answerShort:    answerWithinShort,
		conns:          map[string]*srv{},
		wake:           make(chan struct{}, 1),
		fresh:          map[string]bool{},
		healReread:     map[string]bool{},
		nameCheck:      map[string]bool{},
		views:          map[string]cachedView{},

		toldRefused: map[string]bool{},
		recreated:   map[string]*RecreateResult{},
		kept:        map[string]map[uint64]string{},
	}
	if e.acct() != nil {
		e.retryHeld(func(*OutItem) bool { return true })
		e.retryUploads(func(string) bool { return true })
	}
	return e
}

func (e *Engine) warnf(format string, args ...any) { e.Warn(fmt.Sprintf(format, args...)) }

// warnErr tells the user about an error, with its advice, where the
// work goes on regardless.
func (e *Engine) warnErr(err error) { e.Warn(Explain(err)) }

// newerVersion tells the user, once per command, that something came
// from a newer protocol version and a newer client may be needed (draft,
// "Reader Rules": a client SHOULD suggest checking for an update).
func (e *Engine) newerVersion(what string) {
	if e.toldNewer {
		return
	}
	e.toldNewer = true
	e.warnf("%s, which needs a newer version of freesia-cli: check for an update", what)
}

// adviceError is an error with advice for the user. Error returns the
// problem alone; the advice says what to do, in full sentences.
type adviceError struct {
	err    error
	advice string
}

func (a *adviceError) Error() string { return a.err.Error() }
func (a *adviceError) Unwrap() error { return a.err }

// withAdvice returns err with advice for the user.
func withAdvice(err error, advice string) error { return &adviceError{err, advice} }

// Advise returns a new error with advice for the user.
func Advise(problem, advice string) error { return withAdvice(errors.New(problem), advice) }

// Advice returns the advice of err, or "".
func Advice(err error) string {
	if a, ok := errors.AsType[*adviceError](err); ok {
		return a.advice
	}
	return ""
}

// Explain returns the text of err for the user: the problem, and the
// advice on the next line.
func Explain(err error) string {
	if a := Advice(err); a != "" {
		return err.Error() + "\n" + a
	}
	return err.Error()
}

func (e *Engine) nowMS() uint64 { return uint64(e.now().UnixMilli()) }

// ctx is the context of a put or a del.
func (e *Engine) ctx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), e.Timeout)
}

// longestAnswer is how many times Timeout the whole answer to a get may
// take: 8 MB over a slow link need far more than Timeout, and nothing of
// an answer cut short is kept, so every later command would start again.
const longestAnswer = 20

// readCtx is the context of a get. The time without any record of the
// answer is limited to Timeout (retryConn).
func (e *Engine) readCtx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), longestAnswer*e.Timeout)
}

func (e *Engine) get(s *srv, r wire.GetReq) ([]wire.Rec, *wire.Frame, error) {
	ctx, cancel := e.readCtx()
	defer cancel()
	return s.conn.Get(ctx, r)
}

// Close closes every connection and saves the state.
func (e *Engine) Close() error {
	for k, s := range e.conns {
		s.conn.Close()
		delete(e.conns, k)
	}
	return e.Save()
}

// Save writes the state.
func (e *Engine) Save() error { return e.st.Save() }

// saveOrWarn writes the state and tells the user if that failed, where
// the work goes on regardless.
func (e *Engine) saveOrWarn() {
	if err := e.Save(); err != nil {
		e.warnf("the state could not be saved: %v", err)
	}
}

func (e *Engine) acct() *Account { return e.st.Account }

func (e *Engine) accountKeys() fcrypto.Keys { return fcrypto.BoxKeys(e.acct().Master) }

// ownerToken returns the owner token of an owner secret, or nil for no
// owner secret.
func ownerToken(owner []byte) []byte {
	if owner == nil {
		return nil
	}
	ot := fcrypto.OwnerToken(owner)
	return ot[:]
}

// openText opens a record and removes its padding.
func openText(k fcrypto.Keys, record []byte) ([]byte, error) {
	pt, err := fcrypto.Open(k, record)
	if err != nil {
		return nil, err
	}
	return fcrypto.Unpad(pt)
}

// sealPadded pads and seals a plaintext. ok is false when the record
// would be longer than the largest record.
func sealPadded(k fcrypto.Keys, text []byte) (record []byte, ok bool) {
	pt := fcrypto.Pad(text)
	if len(pt)+fcrypto.MinRecord > fcrypto.MaxRecord {
		return nil, false
	}
	return fcrypto.Seal(k, pt), true
}

// refused describes a put that the server refused with limit without
// retry, or with invite (section "err"); code names the invite code
// that pays for the box.
func refused(errCode, code string) string {
	if errCode == "limit" {
		return "the server is out of space for " + code
	}
	return "the server does not accept " + code + " (disabled or unknown)"
}

// --- Boxes followed ---

// boxKeys returns the keys of a followed box: "" is the account box,
// any other key a chat's messages box.
func (e *Engine) boxKeys(key string) fcrypto.Keys {
	if key == "" {
		return e.accountKeys()
	}
	return fcrypto.BoxKeys(e.st.Chats[key].Secret)
}

func (e *Engine) keyOfBox(box [32]byte) (string, bool) {
	ak := e.accountKeys()
	if box == ak.ID {
		return "", true
	}
	k := ijson.B64(box[:])
	if _, ok := e.st.Chats[k]; ok {
		return k, true
	}
	return "", false
}

func (e *Engine) cursor(key string) uint64 {
	if key == "" {
		return e.acct().Cursor
	}
	return e.st.Chats[key].Cursor
}

func (e *Engine) setCursor(key string, c uint64) {
	if key == "" {
		e.acct().Cursor = c
		return
	}
	e.st.Chats[key].Cursor = c
	e.st.MarkChat(key)
}

func (e *Engine) noteMissing(key string, seq uint64) {
	if key == "" {
		return
	}
	cs := e.st.Chats[key]
	if cs.MinMissing == 0 || seq < cs.MinMissing {
		cs.MinMissing = seq
		e.st.MarkChat(key)
	}
}

// alive reports whether the box is still followed.
func (e *Engine) alive(key string) bool {
	if key == "" {
		return e.acct().Stopped == ""
	}
	cs := e.st.Chats[key]
	return cs != nil && cs.Deleted == ""
}

// checkGen compares a generation from an end or ok with the one kept
// (section "Receiving"). It returns false when the box was created
// again, which counts as a deletion.
func (e *Engine) checkGen(key string, gen uint64) bool {
	if key == "" {
		a := e.acct()
		if a.Gen == 0 {
			a.Gen = gen
			return true
		}
		if a.Gen != gen {
			e.stopAccount("the account box was deleted and created again")
			return false
		}
		return true
	}
	cs := e.st.Chats[key]
	if cs.Gen == 0 {
		cs.Gen = gen
		e.st.MarkChat(key)
		return true
	}
	if cs.Gen != gen {
		e.chatGone(key, "the chat's box was deleted and created again by someone")
		return false
	}
	return true
}

// --- Account state ---

// stopAccount makes the device stop using the account box: it was
// closed, deleted or created again (sections "Blob" and "Changing the
// Master Secret"). During this device's own change of the master
// secret, the user is asked whether another device made a new key.
func (e *Engine) stopAccount(reason string) {
	a := e.acct()
	if a.Stopped != "" {
		return
	}
	a.Stopped = reason
	if kc := a.Rekey; kc != nil && !kc.OtherKey && !kc.Cancelled {
		if kc.Step < 5 && !kc.NoOtherKey && kc.Reason != RekeyRestore {
			e.warnf("The old account box can no longer be used (%s) while this device changes the master secret. If another device of yours has made a new account key, cancel this change (account change-key --cancel) and sign in with that key; otherwise continue with account change-key --no-other-key.", reason)
		}
		return
	}
	e.warnf("This device stopped using the account: %s. The master secret was probably changed on another device: sign in with the current account key (signin, key text on stdin); this home keeps its history and the changes it could not store. If no device of yours has a newer key, account restore creates a new account box from this device's copy.", reason)
}

// Blob returns the current blob, or nil. The blob is shared: callers
// change a Clone of it.
func (e *Engine) Blob() *proto.Blob {
	a := e.acct()
	if a == nil || a.BlobText == "" {
		return nil
	}
	if a.BlobText != e.blobText {
		b, err := proto.ParseBlob([]byte(a.BlobText))
		if err != nil {
			b = nil
		}
		e.blobText, e.blob = a.BlobText, b
		if b != nil {
			for _, en := range b.Chats {
				if !en.Usable && en.Kind != "" && en.Kind != proto.EntryDirect && en.Kind != proto.EntryGroup {
					e.newerVersion("the account lists a chat of a kind this version does not know")
					break
				}
			}
		}
	}
	return e.blob
}

// processBlobRecord takes a record of the account box (section "Blob"):
// the own pending record, a closing blob with moved (section "Changing
// the Master Secret"), or a newer current blob; old versions stored
// again are ignored.
func (e *Engine) processBlobRecord(r wire.Rec) {
	a := e.acct()
	if a.PendingRec != nil && bytes.Equal(r.Record, a.PendingRec) {
		e.ownBlobStored()
	}
	text, err := openText(e.accountKeys(), r.Record)
	if err != nil {
		return
	}
	b, err := proto.ParseBlob(text)
	if err != nil {
		return
	}
	if b.Moved {
		if kc := a.Rekey; kc != nil {
			for _, own := range kc.CloseRecs {
				if bytes.Equal(own, r.Record) {
					kc.Closed = true
					return
				}
			}
			kc.OtherKey = true
		}
		e.stopAccount("the account box was closed (its master secret was changed)")
		return
	}
	if b.Rev == ijson.MaxInt && !a.LeakWarned {
		a.LeakWarned = true
		e.warnf("WARNING: the account box holds a blob with the largest revision; the master secret has leaked. Change it and replace your chats.")
	}
	if b.Rev < a.HighRev {
		return // an old version stored again
	}
	a.HighRev = b.Rev
	a.BlobText = string(text)
	e.blobChanged = true
}

func (e *Engine) ownBlobStored() {
	a := e.acct()
	a.Pending = a.Pending[min(a.PendingRecN, len(a.Pending)):]
	a.PendingRec = nil
}

// checkLostChats re-adds, as changes, entries that a previous current
// blob listed and the new one lacks (section "Blob").
func (e *Engine) checkLostChats(before *proto.Blob) {
	after := e.Blob()
	if before == nil || after == nil {
		return
	}
	for _, old := range before.Chats {
		if old.Secret == nil || after.Find(old.Secret) != nil {
			continue
		}
		e.acct().Pending = append(e.acct().Pending, Change{Op: OpReadd, Text: old.Value().String()})
	}
}
