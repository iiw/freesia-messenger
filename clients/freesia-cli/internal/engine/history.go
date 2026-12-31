package engine

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"strconv"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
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
