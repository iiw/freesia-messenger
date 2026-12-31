package engine

import (
	"archive/zip"
	"bufio"
	"bytes"
	"encoding/json"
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
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

// Export files hold the history of one chat as plaintext (section
// "Client Requirements"). Their format, freesia-history version 1, is
// shared by the Freesia clients, so a history exported by one opens in
// the other; it is outside the protocol. An imported history is kept
// apart from the chats, in the folder imports/ of the home, and is only
// shown: nothing in it is ever written to a box. It can be attached to a
// chat as an archive shown above the chat's first message; the
// attachment is kept in the chat's local state only.

// HistoryFormat is the format member of a history file.
const HistoryFormat = "freesia-history"

// HistoryVersion is the version of the history format this client
// writes and reads.
const HistoryVersion = 1

// maxHistoryFile is the largest history file that is read: a variable only
// for the tests.
var maxHistoryFile = 256 << 20

// History is an exported chat history.
type History struct {
	Format   string        `json:"format"`
	Version  int           `json:"version"`
	Exported uint64        `json:"exported"` // unix ms
	Title    string        `json:"title"`
	Kind     string        `json:"kind"` // "direct" or "group"
	Deleted  bool          `json:"deleted,omitempty"`
	Messages []HistoryItem `json:"messages"`
	// Count is the number of messages read; Messages is empty when they
	// were only counted.
	Count int `json:"-"`
}

// HistoryItem is one message of an exported history.
type HistoryItem struct {
	Seq       uint64 // the record's seq in the messages box
	TS        uint64 // the author's time, unix ms
	ServerTS  uint64 // when the server stored it
	Author    string // the author's name, without decorations; "" if unknown
	Own       bool
	Confirmed bool // groups: own, or a confirmed contact
	Type      string
	Text      string       // text, reply, quote; reaction: the emoji
	File      *HistoryFile // file; the file itself is not exported
	Title     string       // invite: the group's title; meta: the new title
	Name      string       // hello: the name announced
	Warning   string       // one of the Warn codes; a reader may meet others

	Original *HistoryOriginal // reply, quote, reaction: the message it refers to
	Fragment string           // quote: the part of the original's text it answers
	On       bool             // reaction: put, not taken back
}

// HistoryOriginal is the message a reply, a quote or a reaction refers
// to: the copy it carries, with the author by name as in a HistoryItem.
type HistoryOriginal struct {
	Seq    uint64  `json:"seq,omitempty"` // the original in this history; 0 if it is not there
	TS     uint64  `json:"ts"`
	Author string  `json:"author"`
	Own    bool    `json:"own,omitempty"`
	Text   *string `json:"text,omitempty"` // or, of a file, Name and Size
	Name   *string `json:"name,omitempty"`
	Size   *uint64 `json:"size,omitempty"`
}

// HistoryFile describes a file message.
type HistoryFile struct {
	Name string `json:"name"`
	Mime string `json:"mime"`
	Size uint64 `json:"size"`
	// Path is, in a history written as a ZIP, the name of the entry that
	// holds the file. It is only a key to look the entry up, never a
	// path on this device.
	Path string `json:"path,omitempty"`
}

// MarshalJSON writes the members of a message in the order of the
// format, and only those its type has.
func (it HistoryItem) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	sep := byte('{')
	put := func(name string, v any) error {
		data, err := json.Marshal(v)
		if err != nil {
			return err
		}
		b.WriteByte(sep)
		sep = ','
		b.WriteString(strconv.Quote(name))
		b.WriteByte(':')
		b.Write(data)
		return nil
	}
	members := []struct {
		name string
		v    any
		ok   bool
	}{
		{"seq", it.Seq, true},
		{"ts", it.TS, true},
		{"server_ts", it.ServerTS, true},
		{"author", it.Author, true},
		{"own", true, it.Own},
		{"confirmed", true, it.Confirmed},
		{"type", it.Type, true},
		{"text", it.Text, it.Type == proto.TypeText || it.Original != nil},
		{"original", it.Original, it.Original != nil},
		{"fragment", it.Fragment, it.Type == proto.TypeQuote},
		{"on", it.On, it.Type == proto.TypeReaction},
		{"file", it.File, it.Type == proto.TypeFile && it.File != nil},
		{"title", it.Title, it.Type == proto.TypeInvite || it.Type == proto.TypeMeta},
		{"name", it.Name, it.Type == proto.TypeHello},
		{"warning", it.Warning, it.Warning != ""},
	}
	for _, m := range members {
		if m.ok {
			if err := put(m.name, m.v); err != nil {
				return nil, err
			}
		}
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

// ExportChat returns the history of a chat as a history file: the
// messages this client shows, and joins, leaves and renamings; invalid
// records, unknown types and messages not shown are left out.
func (e *Engine) ExportChat(key string) ([]byte, error) {
	h, _, err := e.chatHistory(key, false)
	if err != nil {
		return nil, err
	}
	return json.MarshalIndent(h, "", " ")
}

// exportFile is a file of a chat's history whose local copy is
// complete.
type exportFile struct {
	item  int    // the index of its message in History.Messages
	local string // the local copy
}

// chatHistory returns the history of a chat in seq order. With files,
// each file message whose file is complete in the local copy (as
// FilesToDownload decides) gets the path of its ZIP entry,
// files/<seq>-<name>, and is listed in the second result.
func (e *Engine) chatHistory(key string, files bool) (*History, []exportFile, error) {
	cs := e.st.Chats[key]
	if cs == nil {
		return nil, nil, errors.New("unknown chat")
	}
	group := e.isGroup(key)
	h := &History{Format: HistoryFormat, Version: HistoryVersion, Exported: e.nowMS(), Title: e.Title(key), Kind: proto.EntryDirect,
		Deleted: cs.Deleted != "", Messages: []HistoryItem{}}
	if group {
		h.Kind = proto.EntryGroup
	}
	msgs, _ := e.Messages(key)
	var shown []*ViewMsg
	for _, m := range msgs {
		if !m.Shown || !proto.KnownType(m.Msg.Type) || !m.Msg.Valid {
			continue
		}
		// a message with a later time would not be read back (ParseHistory)
		it := HistoryItem{Seq: m.Seq, TS: min(m.Msg.TS, maxHistoryTime), ServerTS: min(m.ServerTS, maxHistoryTime), Author: m.Name, Own: m.Own,
			Confirmed: group && m.Confirmed, Type: m.Msg.Type, Warning: m.WarnCode}
		switch m.Msg.Type {
		case proto.TypeText:
			it.Text = m.Msg.Body
		case proto.TypeReply, proto.TypeQuote, proto.TypeReaction:
			it.Text, it.Fragment, it.On = m.Msg.Body, m.Msg.Fragment, m.Msg.On
			it.Original = historyOriginal(m.Original)
		case proto.TypeFile:
			if m.Msg.File == nil {
				continue
			}
			it.File = &HistoryFile{Name: m.Msg.File.Name, Mime: m.Msg.File.Mime, Size: m.Msg.File.Size}
		case proto.TypeInvite:
			if m.Msg.Invite == nil {
				continue
			}
			it.Title = m.Msg.Invite.Title
		case proto.TypeMeta:
			it.Title = m.Msg.Title
		case proto.TypeHello:
			it.Name = m.Msg.Name
		}
		h.Messages = append(h.Messages, it)
		shown = append(shown, m)
	}
	// in seq order, as a reader sorts them, so that the index of a
	// message is the same in the file read back
	order := make([]int, len(h.Messages))
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(a, b int) bool { return h.Messages[order[a]].Seq < h.Messages[order[b]].Seq })
	items := make([]HistoryItem, len(order))
	views := make([]*ViewMsg, len(order))
	for i, o := range order {
		items[i], views[i] = h.Messages[o], shown[o]
	}
	h.Messages = items
	if !files {
		return h, nil, nil
	}
	var out []exportFile
	for i, it := range h.Messages {
		if it.File == nil {
			continue
		}
		local, ok := e.completeCopy(key, views[i])
		if !ok {
			continue
		}
		h.Messages[i].File.Path = "files/" + strconv.FormatUint(it.Seq, 10) + "-" + SanitizeName(it.File.Name)
		out = append(out, exportFile{item: i, local: local})
	}
	return h, out, nil
}

// historyOriginal is an original as a history file tells it.
func historyOriginal(o *OriginalView) *HistoryOriginal {
	h := &HistoryOriginal{Seq: o.Seq, TS: min(o.TS, maxHistoryTime), Author: o.Name, Own: o.Own}
	if o.File {
		h.Name, h.Size = &o.Original.Name, &o.Size
	} else {
		h.Text = &o.Text
	}
	return h
}

// parseHistoryOriginal reads the original of a message of a history file;
// nil if it is none.
func parseHistoryOriginal(raw json.RawMessage) *HistoryOriginal {
	var m map[string]json.RawMessage
	if t := bytes.TrimSpace(raw); len(t) == 0 || t[0] != '{' || json.Unmarshal(t, &m) != nil {
		return nil
	}
	o := &HistoryOriginal{Own: jsonTrue(m["own"])}
	var ok bool
	if o.TS, ok = jsonTime(m["ts"]); !ok {
		return nil
	}
	o.Seq, _ = jsonUint(m["seq"])
	o.Author, _ = jsonString(m["author"])
	if text, ok := jsonString(m["text"]); ok {
		o.Text = &text
		return o
	}
	name, okName := jsonString(m["name"])
	size, okSize := jsonUint(m["size"])
	if !okName || !okSize {
		return nil
	}
	o.Name, o.Size = &name, &size
	return o
}

// zipHistory is the name of the history's entry in a history ZIP.
const zipHistory = "history.json"

// ExportChatZip writes the history of a chat with the files in its
// local copy to w as a ZIP: first history.json, the history file whose
// file messages name the entry of their file in "path", then each file
// as files/<seq>-<name>, stored without compression, in seq order. It
// returns the number of files written.
func (e *Engine) ExportChatZip(key string, w io.Writer) (int, error) {
	h, files, err := e.chatHistory(key, true)
	if err != nil {
		return 0, err
	}
	data, err := json.MarshalIndent(h, "", " ")
	if err != nil {
		return 0, err
	}
	zw := zip.NewWriter(w)
	hw, err := zw.CreateHeader(&zip.FileHeader{Name: zipHistory, Method: zip.Deflate, Modified: time.UnixMilli(int64(h.Exported))})
	if err != nil {
		return 0, err
	}
	if _, err := hw.Write(data); err != nil {
		return 0, err
	}
	for _, f := range files {
		it := h.Messages[f.item]
		fw, err := zw.CreateHeader(&zip.FileHeader{Name: it.File.Path, Method: zip.Store, Modified: time.UnixMilli(int64(it.TS))})
		if err != nil {
			return 0, err
		}
		if err := copyExact(fw, f.local, it.File.Size); err != nil {
			return 0, fmt.Errorf("file #%d: %w", it.Seq, err)
		}
	}
	return len(files), zw.Close()
}

// copyExact copies the file at path to w; it fails unless the file
// holds exactly size bytes.
func copyExact(w io.Writer, path string, size uint64) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	n, err := io.Copy(w, io.LimitReader(f, int64(size)+1))
	if err != nil {
		return err
	}
	if uint64(n) != size {
		return errors.New("the local copy changed")
	}
	return nil
}

// errNotHistory is returned for a file that is not a history file.
var errNotHistory = Advise("not a Freesia history file", "Import a file written by export in a Freesia client.")

// ParseHistory reads a history file. It refuses a file of another
// format or version, a file over 256 MiB and one whose messages are not
// a list; a message whose seq, ts or server_ts is not a non-negative
// integer (the times at most 8.64e15, JavaScript's last date), whose type
// is not a string, a text without a string text, a file without a file
// object with a string name and an integer size, or a reply, a quote or a
// reaction without a string text and an original with a ts and either a
// text or a name and a size, is skipped; unknown members are ignored.
// Every string in it is untrusted and shown as plain text.
func ParseHistory(data []byte) (*History, error) {
	if len(data) > maxHistoryFile {
		return nil, errors.New("the file is too large: a history file is at most 256 MiB")
	}
	return parseHistory(data)
}

// parseHistory is ParseHistory for a history this client has written or
// taken before: without the size limit, which a long chat may exceed.
func parseHistory(data []byte) (*History, error) {
	h, _, err := scanHistory(bytes.NewReader(data), true, nil)
	return h, err
}

// historyFile is a file message of a history read without its messages:
// item is its index as a reader sees the history, sorted by seq.
type historyFile struct {
	item int
	file HistoryFile
}

// historyFiles reads a history and keeps only its messages that have a
// file with a path, under their index in the sorted history.
func historyFiles(data []byte) (*History, []historyFile, error) {
	var seqs []uint64 // of every message, in the order of the file
	var files []historyFile
	h, _, err := scanHistory(bytes.NewReader(data), false, func(it *HistoryItem) {
		if it == nil {
			seqs, files = nil, nil
			return
		}
		if it.File != nil && it.File.Path != "" {
			files = append(files, historyFile{item: len(seqs), file: *it.File})
		}
		seqs = append(seqs, it.Seq)
	})
	if err != nil {
		return nil, nil, err
	}
	// the index after the stable sort by seq that scanHistory makes
	order := make([]int, len(seqs))
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(a, b int) bool { return seqs[order[a]] < seqs[order[b]] })
	rank := make([]int, len(seqs))
	for i, o := range order {
		rank[o] = i
	}
	for i := range files {
		files[i].item = rank[files[i].item]
	}
	sort.SliceStable(files, func(a, b int) bool { return files[a].item < files[b].item })
	return h, files, nil
}

// scanHistory reads a history as a stream: a history of hundreds of
// megabytes took many times its size in memory as one tree of values
// (review 18). With keep false the messages are only counted, for a
// listing; each, if given, sees every message read, in the order of the
// file, and nil when the messages start again (a member given twice). Like json.Unmarshal into a map, a member given twice counts
// as its last value, and anything after the object makes it no history.
func scanHistory(r io.Reader, keep bool, each func(*HistoryItem)) (*History, int, error) {
	dec := json.NewDecoder(r)
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil, 0, errNotHistory
	}
	h := &History{Format: HistoryFormat, Version: HistoryVersion, Messages: []HistoryItem{}}
	var format, version, exported, title, kind, deleted json.RawMessage
	var items []HistoryItem
	count := 0
	seen, list := false, false // messages given, and a list
	for dec.More() {
		t, err := dec.Token()
		if err != nil {
			return nil, 0, errNotHistory
		}
		key, _ := t.(string)
		var dst *json.RawMessage
		switch key {
		case "messages":
			if seen && each != nil {
				each(nil) // given twice: the last one counts
			}
			seen, list, items, count = true, false, nil, 0
			t, err := dec.Token()
			if err != nil {
				return nil, 0, errNotHistory
			}
			if t != json.Delim('[') {
				if err := skipValue(dec, t); err != nil {
					return nil, 0, errNotHistory
				}
				continue
			}
			list = true
			for dec.More() {
				var raw json.RawMessage
				if err := dec.Decode(&raw); err != nil {
					return nil, 0, errNotHistory
				}
				if it, ok := parseHistoryItem(raw); ok {
					count++
					if each != nil {
						each(&it)
					}
					if keep {
						items = append(items, it)
					}
				}
			}
			if _, err := dec.Token(); err != nil { // ]
				return nil, 0, errNotHistory
			}
			continue
		case "format":
			dst = &format
		case "version":
			dst = &version
		case "exported":
			dst = &exported
		case "title":
			dst = &title
		case "kind":
			dst = &kind
		case "deleted":
			dst = &deleted
		default:
			var skip json.RawMessage
			dst = &skip
		}
		if err := dec.Decode(dst); err != nil {
			return nil, 0, errNotHistory
		}
	}
	if _, err := dec.Token(); err != nil { // }
		return nil, 0, errNotHistory
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, 0, errNotHistory
	}
	if f, _ := jsonString(format); f != HistoryFormat {
		return nil, 0, errNotHistory
	}
	if v, ok := jsonUint(version); !ok || v != HistoryVersion {
		return nil, 0, Advise("the history file has a version this client does not read (it reads version 1)", "Update freesia-cli.")
	}
	if !seen || !list {
		return nil, 0, errors.New("the history file is damaged: its messages are not a list")
	}
	h.Exported, _ = jsonTime(exported)
	h.Title, _ = jsonString(title)
	h.Kind, _ = jsonString(kind)
	h.Deleted = jsonTrue(deleted)
	if items != nil {
		h.Messages = items
	}
	h.Count = count
	sort.SliceStable(h.Messages, func(i, j int) bool { return h.Messages[i].Seq < h.Messages[j].Seq })
	return h, count, nil
}

// skipValue reads the rest of a value whose first token was t.
func skipValue(dec *json.Decoder, t json.Token) error {
	depth := 0
	if d, ok := t.(json.Delim); ok && (d == '{' || d == '[') {
		depth = 1
	}
	for depth > 0 {
		t, err := dec.Token()
		if err != nil {
			return err
		}
		switch t {
		case json.Delim('{'), json.Delim('['):
			depth++
		case json.Delim('}'), json.Delim(']'):
			depth--
		}
	}
	return nil
}

// parseHistoryItem reads one message of a history file.
func parseHistoryItem(raw json.RawMessage) (HistoryItem, bool) {
	var m map[string]json.RawMessage
	if t := bytes.TrimSpace(raw); len(t) == 0 || t[0] != '{' || json.Unmarshal(t, &m) != nil {
		return HistoryItem{}, false
	}
	var it HistoryItem
	var ok [4]bool
	it.Seq, ok[0] = jsonUint(m["seq"])
	it.TS, ok[1] = jsonTime(m["ts"])
	it.ServerTS, ok[2] = jsonTime(m["server_ts"])
	it.Type, ok[3] = jsonString(m["type"])
	if ok != [4]bool{true, true, true, true} {
		return HistoryItem{}, false
	}
	it.Author, _ = jsonString(m["author"])
	it.Own = jsonTrue(m["own"])
	it.Confirmed = jsonTrue(m["confirmed"])
	it.Warning, _ = jsonString(m["warning"])
	switch it.Type {
	case proto.TypeText:
		var ok bool
		if it.Text, ok = jsonString(m["text"]); !ok {
			return HistoryItem{}, false
		}
	case proto.TypeReply, proto.TypeQuote, proto.TypeReaction:
		var okText bool
		it.Text, okText = jsonString(m["text"])
		it.Original = parseHistoryOriginal(m["original"])
		var okFragment bool
		it.Fragment, okFragment = jsonString(m["fragment"])
		it.On = jsonTrue(m["on"])
		if !okText || it.Original == nil || it.Type == proto.TypeQuote && !okFragment {
			return HistoryItem{}, false
		}
	case proto.TypeFile:
		var f map[string]json.RawMessage
		raw := bytes.TrimSpace(m["file"])
		if len(raw) == 0 || raw[0] != '{' || json.Unmarshal(raw, &f) != nil {
			return HistoryItem{}, false
		}
		var okName, okSize bool
		it.File = &HistoryFile{}
		it.File.Name, okName = jsonString(f["name"])
		it.File.Mime, _ = jsonString(f["mime"])
		it.File.Size, okSize = jsonUint(f["size"])
		it.File.Path, _ = jsonString(f["path"])
		if !okName || !okSize {
			return HistoryItem{}, false
		}
	case proto.TypeInvite, proto.TypeMeta:
		it.Title, _ = jsonString(m["title"])
	case proto.TypeHello:
		it.Name, _ = jsonString(m["name"])
	}
	return it, true
}

// jsonString returns a JSON string value; ok is false for any other
// value or none.
func jsonString(raw json.RawMessage) (string, bool) {
	raw = bytes.TrimSpace(raw)
	var s string
	if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, true
}

// jsonUint returns a non-negative integer written in plain digits; ok
// is false for any other value or none.
func jsonUint(raw json.RawMessage) (uint64, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return 0, false
	}
	for _, c := range raw {
		if c < '0' || c > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseUint(string(raw), 10, 64)
	return n, err == nil
}

// maxHistoryTime is the latest time a history file may hold (unix ms),
// the end of JavaScript's Date, so the PWA can show every time this
// client accepts.
const maxHistoryTime = 8_640_000_000_000_000

// jsonTime returns a time in unix ms, at most maxHistoryTime.
func jsonTime(raw json.RawMessage) (uint64, bool) {
	v, ok := jsonUint(raw)
	return v, ok && v <= maxHistoryTime
}

func jsonTrue(raw json.RawMessage) bool { return string(bytes.TrimSpace(raw)) == "true" }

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
	// one past the highest number ever listed, so a number an attached
	// archive still names is not given to another history; a number
	// whose files folder was left by an interrupted import is skipped
	n := 1
	if list := e.importFiles(); len(list) > 0 {
		n = list[len(list)-1] + 1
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

// --- Deleted chats ---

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
	if e.entry(key) == nil {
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
	os.Remove(filepath.Join(e.st.Home, "files", key)) // if nothing else is left in it
	return n, nil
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
		return done() // its number may be given to another history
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
	e.warnf("chat %q was deleted on the server and its history kept by an older freesia-cli, without the replies and reactions: they are added, and it is now imported history %d, in place of %d",
		e.chatTitle(key), cs.Archived, old)
	return nil
}

// keepAllDeleted keeps the history of every chat deleted before this
// was done on deletion, or whose keeping failed. A chat that the account
// does not list waits (errNoEntry).
func (e *Engine) keepAllDeleted() {
	for _, k := range e.chatKeys() {
		if cs := e.st.Chats[k]; cs.Archived > 0 && cs.ArchivedBy < wire.Version {
			if err := e.renewArchive(k); err != nil {
				e.warnf("adding the replies and reactions to the history of the deleted chat %q failed (%v); it is tried again on the next sync", e.chatTitle(k), err)
			}
		}
		if err := e.finishRenewal(k); err != nil {
			e.warnf("replacing the history of the deleted chat %q failed (%v); it is tried again on the next sync", e.chatTitle(k), err)
		}
		if cs := e.st.Chats[k]; cs.Deleted != "" && cs.Archived == 0 && !cs.Creating && e.entry(k) != nil {
			e.warnf("chat %q was deleted on the server (%s): %s", e.chatTitle(k), cs.Deleted, e.keepDeletedNote(k))
		}
	}
}

// --- Search ---

// SearchHit is a message found by Search.
type SearchHit struct {
	Chat string // the chat's key
	Msg  *ViewMsg
}

// Search finds the messages on this device whose text (a reply's or a
// quote's own, not the copy it carries), or file name, holds query, case folded, in the chat key or in every chat when key is
// "": as the PWA's search (js/chats.js) does. Only messages the client
// shows are searched, oldest first: by the server's time, then by chat and
// number, the PWA's order reversed.
func (e *Engine) Search(query, key string) ([]SearchHit, error) {
	q := strings.ToLower(query)
	if q == "" {
		return nil, errors.New("the search text is empty")
	}
	var keys []string
	if key != "" {
		keys = []string{key}
	} else {
		for _, c := range e.ChatList() {
			keys = append(keys, c.Key)
		}
	}
	var out []SearchHit
	for _, k := range keys {
		if e.st.Chats[k] == nil {
			continue
		}
		msgs, _ := e.Messages(k)
		for _, m := range msgs {
			if !m.Shown {
				continue
			}
			var hay string
			switch {
			case m.Msg.Type == proto.TypeText || m.Msg.Type == proto.TypeReply || m.Msg.Type == proto.TypeQuote:
				hay = m.Msg.Body
			case m.Msg.Type == proto.TypeFile && m.Msg.File != nil:
				hay = m.Msg.File.Name
			default:
				continue
			}
			if strings.Contains(strings.ToLower(hay), q) {
				out = append(out, SearchHit{Chat: k, Msg: m})
			}
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.Msg.ServerTS != b.Msg.ServerTS {
			return a.Msg.ServerTS < b.Msg.ServerTS
		}
		if a.Chat != b.Chat {
			return a.Chat < b.Chat
		}
		return a.Msg.Seq < b.Msg.Seq
	})
	return out, nil
}
