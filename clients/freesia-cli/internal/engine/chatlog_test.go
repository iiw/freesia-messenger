package engine

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A new record is appended to the chat's log: the file written again is
// the small chat file, not the whole history (review 17). What a save cut
// short appended after LogBytes does not count; a home of format 1, with
// the records in the chat file, is moved to a log by the next save; and a
// chat whose messages were erased gets a new log without them.
func TestChatRecordsAreAppended(t *testing.T) {
	home := t.TempDir()
	st, err := LoadState(home)
	must(t, err)
	st.Account = &Account{}
	cs := &ChatState{Secret: []byte("s"), Records: []StoredRecord{}}
	st.Chats["k"] = cs
	add := func(n int) {
		for range n {
			cs.Records = append(cs.Records, StoredRecord{Seq: uint64(len(cs.Records) + 1), Text: fmt.Sprintf(`{"t":"text","body":"%d"}`, len(cs.Records)+1)})
		}
		st.MarkChat("k")
		must(t, st.Save())
	}
	add(1000)
	log := filepath.Join(home, "chats", cs.Log)
	before, err := os.ReadFile(log)
	must(t, err)
	add(1)
	after, err := os.ReadFile(log)
	must(t, err)
	if !bytes.HasPrefix(after, before) || len(after)-len(before) > 100 {
		t.Fatalf("the log was not appended to: %d bytes, then %d", len(before), len(after))
	}
	if head, _ := os.Stat(filepath.Join(home, "chats", "k.json")); head.Size() > 500 {
		t.Errorf("the chat file holds %d bytes", head.Size())
	}

	// a save cut short: appended, the chat file not written
	f, err := os.OpenFile(log, os.O_APPEND|os.O_WRONLY, 0o600)
	must(t, err)
	f.Write([]byte(`{"seq":1002,"ts":0,"te`))
	f.Close()
	load := func() *ChatState {
		t.Helper()
		st2, err := LoadState(home)
		must(t, err)
		if len(st2.Damaged) > 0 {
			t.Fatalf("damaged: %v", st2.Damaged)
		}
		return st2.Chats["k"]
	}
	if got := load(); len(got.Records) != 1001 || got.Records[1000].Seq != 1001 {
		t.Fatalf("%d records after a save cut short", len(got.Records))
	}
	add(1) // over the piece cut short
	if got := load(); len(got.Records) != 1002 || got.Records[1001].Seq != 1002 {
		t.Fatalf("%d records, the last %+v", len(got.Records), got.Records[len(got.Records)-1])
	}

	// erased: a new log, the old one gone
	old := cs.Log
	cs.Records = cs.Records[:0:0]
	cs.eraseMessages()
	cs.Records = append(cs.Records, StoredRecord{Seq: 2000, Text: `{"t":"hello"}`})
	st.MarkChat("k")
	must(t, st.Save())
	if _, err := os.Stat(filepath.Join(home, "chats", old)); !os.IsNotExist(err) {
		t.Errorf("the old log stays: %v", err)
	}
	if got := load(); len(got.Records) != 1 || got.Records[0].Seq != 2000 {
		t.Fatalf("after erasing: %+v", got.Records)
	}

	// format 1: records in the chat file
	v1, err := json.Marshal(map[string]any{"secret": []byte("s"), "server": "", "cursor": 3,
		"records": []StoredRecord{{Seq: 1, Text: "a"}, {Seq: 2, Text: "b"}}})
	must(t, err)
	must(t, os.WriteFile(filepath.Join(home, "chats", "v1.json"), v1, 0o600))
	st3, err := LoadState(home)
	must(t, err)
	st3.Account = &Account{}
	if n := len(st3.Chats["v1"].Records); n != 2 {
		t.Fatalf("format 1: %d records", n)
	}
	st3.MarkChat("v1")
	must(t, st3.Save())
	raw, err := os.ReadFile(filepath.Join(home, "chats", "v1.json"))
	must(t, err)
	if bytes.Contains(raw, []byte(`"records"`)) {
		t.Errorf("the records stay in the chat file: %s", raw)
	}
	st4, err := LoadState(home)
	must(t, err)
	if rs := st4.Chats["v1"].Records; len(rs) != 2 || rs[1].Text != "b" {
		t.Errorf("format 1 moved: %+v", rs)
	}
}

// A save that stops on a later chat leaves the home at the new format
// already: an older freesia-cli refuses it instead of reading a chat
// moved to a log as empty (review 17, a reader of the fix).
func TestFormatRaisedBeforeChatsMove(t *testing.T) {
	home := t.TempDir()
	must(t, os.MkdirAll(filepath.Join(home, "chats"), 0o700))
	must(t, os.WriteFile(filepath.Join(home, "account.json"), []byte(`{"format":1,"master":"`+strings.Repeat("A", 86)+`=="}`), 0o600))
	for _, k := range []string{"a", "b"} {
		v1, _ := json.Marshal(map[string]any{"secret": []byte("s" + k), "server": "", "cursor": 2,
			"records": []StoredRecord{{Seq: 1, Text: "x"}, {Seq: 2, Text: "y"}}})
		must(t, os.WriteFile(filepath.Join(home, "chats", k+".json"), v1, 0o600))
	}
	st, err := LoadState(home)
	must(t, err)
	st.MarkChat("a")
	st.MarkChat("b")
	// chat b cannot be written (a stand-in for a full disk)
	must(t, os.Mkdir(filepath.Join(home, "chats", "b.json.tmp"), 0o700))
	if err := st.Save(); err == nil {
		t.Fatal("the save went through")
	}
	acct, err := os.ReadFile(filepath.Join(home, "account.json"))
	must(t, err)
	var f struct{ Format int }
	must(t, json.Unmarshal(acct, &f))
	if f.Format != StateFormat {
		t.Errorf("account.json says format %d after chat a moved to a log", f.Format)
	}
}
