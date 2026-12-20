package integration

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/engine"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

// admin calls the server's admin API, which the tests use to make,
// disable and delete invite codes. The tests that need it are skipped
// unless FREESIA_ADMIN_URL and FREESIA_ADMIN_TOKEN are set.
type admin struct {
	t     *testing.T
	url   string
	token string
}

func adminAPI(t *testing.T) *admin {
	u, tok := os.Getenv("FREESIA_ADMIN_URL"), os.Getenv("FREESIA_ADMIN_TOKEN")
	if u == "" || tok == "" {
		t.Skip("FREESIA_ADMIN_URL and FREESIA_ADMIN_TOKEN are not set")
	}
	return &admin{t: t, url: strings.TrimRight(u, "/"), token: tok}
}

func (a *admin) do(method, path string, body any, out any) {
	a.t.Helper()
	var rd *bytes.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	} else {
		rd = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, a.url+path, rd)
	must(a.t, err)
	req.Header.Set("Authorization", "Bearer "+a.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	must(a.t, err)
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		a.t.Fatalf("admin %s %s: %s", method, path, resp.Status)
	}
	if out != nil {
		must(a.t, json.NewDecoder(resp.Body).Decode(out))
	}
}

// newCode makes an invite code that is deleted, with its boxes, when
// the test ends.
func (a *admin) newCode() (int64, string) {
	var inv struct {
		ID   int64  `json:"id"`
		Code string `json:"code"`
	}
	a.do("POST", "/admin/v1/invites", map[string]any{"note": "freesia-cli integration test"}, &inv)
	a.t.Cleanup(func() { a.do("DELETE", fmt.Sprintf("/admin/v1/invites/%d", inv.ID), nil, nil) })
	return inv.ID, inv.Code
}

func (a *admin) disable(id int64) {
	a.do("PATCH", fmt.Sprintf("/admin/v1/invites/%d", id), map[string]any{"enabled": false}, nil)
}

func saveTo(out *[]byte) func([]byte) error {
	return func(k []byte) error {
		*out = bytes.Clone(k)
		return nil
	}
}

func TestChangeKeyAfterLeak(t *testing.T) {
	server, _ := env(t)
	ad := adminAPI(t)
	_, code := ad.newCode()
	alice := newAccount(t, "Alice")
	bob := newAccount(t, "Bob")
	ka, kb := connect(t, alice, bob, "Bob")
	must(t, alice.SendText(ka, "before the change"))
	alice2 := open(t, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	oldKey := alice.AccountKey()

	var newKey []byte
	must(t, alice.ChangeKey(engine.RekeyOptions{Reason: engine.RekeyLeak, Invite: code, SaveKey: saveTo(&newKey)}))
	k, err := proto.ParseKey(newKey)
	must(t, err)
	if k.Server != server || !bytes.Equal(alice.AccountKey(), newKey) {
		t.Fatal("the device does not use the new key")
	}
	if b := alice.Blob(); b.Invite != code || b.Moved || len(b.Entries()) != 1 {
		t.Errorf("new blob: invite %q, %d entries", b.Invite, len(b.Entries()))
	}
	if len(alice.LeakChecklist()) != 1 {
		t.Errorf("checklist: %q", alice.LeakChecklist())
	}

	// The old key no longer opens anything.
	stale := open(t, t.TempDir())
	if err := stale.SignIn(oldKey); err == nil {
		t.Error("the old account key still signs in")
	}

	// The second device stops, signs in with the new key, keeps history.
	must(t, alice2.Sync())
	if err := alice2.SetName("Alice two"); !errors.Is(err, engine.ErrAccountStopped) {
		t.Fatalf("second device: %v", err)
	}
	must(t, alice2.SignIn(newKey))
	if got := texts(alice2, ka); len(got) != 1 {
		t.Errorf("second device history: %q", got)
	}
	if len(alice2.OfferLines()) != 1 {
		t.Fatalf("offer: %q", alice2.OfferLines())
	}
	must(t, alice2.AcceptOffer())
	must(t, alice.Sync())
	if alice.Blob().Name != "Alice two" {
		t.Errorf("name: %q", alice.Blob().Name)
	}

	// A replacement chat is created with the new code.
	key, err := alice.NewContact("Bob", proto.ViaText, ka)
	must(t, err)
	_, err = bob.AddContact(key, "", proto.ViaText, engine.ReplaceAccept)
	must(t, err)
	must(t, alice.Sync())
	if got := alice.LeakChecklist(); len(got) != 0 {
		t.Errorf("checklist after replacing: %q", got)
	}
	must(t, bob.Sync())
	if got := texts(bob, kb); len(got) != 1 {
		t.Errorf("Bob's old chat: %q", got)
	}
}

func TestMoveAccountToNewCode(t *testing.T) {
	server, _ := env(t)
	ad := adminAPI(t)
	idA, codeA := ad.newCode()
	_, codeB := ad.newCode()
	alice := open(t, t.TempDir())
	must(t, alice.CreateAccount(server, codeA, "Alice"))
	alice2 := open(t, t.TempDir())
	must(t, alice2.SignIn(alice.AccountKey()))
	ad.disable(idA)
	if err := alice.SetName("Alice moved"); !errors.Is(err, engine.ErrAccountCodeDisabled) {
		t.Fatalf("refused change: %v", err)
	}
	var newKey []byte
	must(t, alice.ChangeKey(engine.RekeyOptions{Reason: engine.RekeyMove, Invite: codeB, SaveKey: saveTo(&newKey)}))
	if b := alice.Blob(); b.Invite != codeB || b.Name != "Alice moved" {
		t.Errorf("after the move: %q %q", b.Invite, b.Name)
	}
	// New chats use the new code.
	bob := newAccount(t, "Bob")
	ka, kb := connect(t, alice, bob, "Bob")
	must(t, alice.SendText(ka, "from the moved account"))
	must(t, bob.Sync())
	if got := texts(bob, kb); len(got) != 1 {
		t.Errorf("Bob sees %q", got)
	}
	must(t, alice2.Sync())
	must(t, alice2.SignIn(newKey))
	if alice2.Blob().Name != "Alice moved" || len(alice2.Blob().Entries()) != 1 {
		t.Errorf("second device: %q, %d entries", alice2.Blob().Name, len(alice2.Blob().Entries()))
	}
}
