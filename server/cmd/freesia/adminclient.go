package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/iiw/freesia-messenger/server/internal/admin"
	"github.com/iiw/freesia-messenger/server/internal/invite"
	"github.com/iiw/freesia-messenger/server/internal/platform"
)

func adminURL() string {
	if u := os.Getenv("FREESIA_ADMIN_URL"); u != "" {
		return strings.TrimSuffix(u, "/")
	}
	addr := os.Getenv("FREESIA_ADMIN_LISTEN")
	if addr == "" {
		addr = platform.DefaultAdminListen
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "http://" + addr
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return "http://" + net.JoinHostPort(host, port)
}

// call sends a request to the admin API and returns the raw body.
func call(method, path string, body any) ([]byte, error) {
	token := os.Getenv("FREESIA_ADMIN_TOKEN")
	if token == "" {
		return nil, errors.New("FREESIA_ADMIN_TOKEN is not set")
	}
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, adminURL()+path, rd)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := (&http.Client{Timeout: 5 * time.Minute}).Do(req)
	if err != nil {
		return nil, fmt.Errorf("the admin API does not answer (is the server running?): %w", err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<24))
	if resp.StatusCode >= 300 {
		var e struct {
			Error string `json:"error"`
		}
		json.Unmarshal(data, &e)
		return nil, fmt.Errorf("admin API: %d %s", resp.StatusCode, e.Error)
	}
	return data, nil
}

func size(n int64) string {
	units := []string{"B", "KB", "MB", "GB", "TB"}
	f, i := float64(n), 0
	for f >= 1024 && i < len(units)-1 {
		f, i = f/1024, i+1
	}
	if i == 0 {
		return fmt.Sprintf("%d B", n)
	}
	return fmt.Sprintf("%.1f %s", f, units[i])
}

func printInvites(invs []invite.Invite) {
	w := tabwriter.NewWriter(os.Stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(w, "ID\tNOTE\tENABLED\tBOXES\tBYTES\tCREATED")
	for _, i := range invs {
		fmt.Fprintf(w, "%d\t%s\t%v\t%d / %d\t%s / %s\t%s\n", i.ID, i.Note, i.Enabled, i.Boxes, i.MaxBoxes,
			size(i.Bytes), size(i.MaxBytes), time.UnixMilli(i.Created).UTC().Format("2006-01-02 15:04"))
	}
	w.Flush()
}

// inviteOpts are the options of an invite command.
type inviteOpts struct {
	fs       *flag.FlagSet
	note     *string
	maxBoxes *string
	maxBytes *string
	asJSON   *bool
	yes      *bool
}

func inviteCmd(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: freesia invite create|list|show|update|disable|enable|delete")
	}
	sub, args := args[0], args[1:]
	fs := flag.NewFlagSet("invite "+sub, flag.ContinueOnError)
	o := inviteOpts{
		fs:       fs,
		note:     fs.String("note", "", "who the code is for"),
		maxBoxes: fs.String("max-boxes", "", "quota: number of boxes"),
		maxBytes: fs.String("max-bytes", "", "quota: bytes, e.g. 50GB"),
		asJSON:   fs.Bool("json", false, "print the API's JSON"),
		yes:      fs.Bool("yes", false, "delete without asking"),
	}
	var id string
	if sub != "create" && sub != "list" {
		if len(args) == 0 {
			return fmt.Errorf("usage: freesia invite %s ID", sub)
		}
		id, args = args[0], args[1:]
		if n, err := strconv.ParseInt(id, 10, 64); err != nil || n < 1 {
			return errors.New("ID must be a positive number")
		}
	}
	if err := fs.Parse(args); err != nil {
		return err
	}
	switch sub {
	case "create":
		return o.create()
	case "list":
		return o.list()
	case "show":
		return o.showOne(id)
	case "update", "disable", "enable":
		return o.update(sub, id)
	case "delete":
		return o.delete(id)
	}
	return fmt.Errorf("unknown command: invite %s", sub)
}

// quota adds the quotas given as options to a request body.
func (o inviteOpts) quota(body map[string]any) error {
	if *o.maxBoxes != "" {
		n, err := strconv.ParseInt(*o.maxBoxes, 10, 64)
		if err != nil || n < 0 {
			return errors.New("--max-boxes must be a number")
		}
		body["max_boxes"] = n
	}
	if *o.maxBytes != "" {
		n, err := platform.ParseSize(*o.maxBytes)
		if err != nil {
			return errors.New("--max-bytes must be a size such as 50GB")
		}
		body["max_bytes"] = n
	}
	return nil
}

// print prints the API's answer: one code, or a list of codes.
func (o inviteOpts) print(data []byte, list bool) error {
	if *o.asJSON {
		os.Stdout.Write(data)
		return nil
	}
	if list {
		var invs []invite.Invite
		if err := json.Unmarshal(data, &invs); err != nil {
			return err
		}
		printInvites(invs)
		return nil
	}
	var inv invite.Invite
	if err := json.Unmarshal(data, &inv); err != nil {
		return err
	}
	printInvites([]invite.Invite{inv})
	if inv.Code != "" {
		fmt.Printf("\nInvite code (shown only once): %s\n", inv.Code)
	}
	return nil
}

func (o inviteOpts) create() error {
	body := map[string]any{"note": *o.note}
	if err := o.quota(body); err != nil {
		return err
	}
	data, err := call("POST", "/admin/v1/invites", body)
	if err != nil {
		return err
	}
	return o.print(data, false)
}

// list reads every code, page by page.
func (o inviteOpts) list() error {
	var all []invite.Invite
	after := int64(0)
	for {
		data, err := call("GET", fmt.Sprintf("/admin/v1/invites?after=%d&limit=1000", after), nil)
		if err != nil {
			return err
		}
		var page []invite.Invite
		if err := json.Unmarshal(data, &page); err != nil {
			return err
		}
		all = append(all, page...)
		if len(page) < 1000 {
			break
		}
		after = page[len(page)-1].ID
	}
	data, _ := json.Marshal(all)
	return o.print(append(data, '\n'), true)
}

func (o inviteOpts) showOne(id string) error {
	data, err := call("GET", "/admin/v1/invites/"+id, nil)
	if err != nil {
		return err
	}
	return o.print(data, false)
}

// update runs invite update, disable or enable.
func (o inviteOpts) update(sub, id string) error {
	body := map[string]any{}
	switch sub {
	case "disable":
		body["enabled"] = false
	case "enable":
		body["enabled"] = true
	default:
		o.fs.Visit(func(f *flag.Flag) {
			if f.Name == "note" {
				body["note"] = *o.note
			}
		})
		if err := o.quota(body); err != nil {
			return err
		}
	}
	data, err := call("PATCH", "/admin/v1/invites/"+id, body)
	if err != nil {
		return err
	}
	return o.print(data, false)
}

func (o inviteOpts) delete(id string) error {
	if !*o.yes {
		fmt.Printf("Deleting code %s deletes every box created with it, with all records. This cannot be undone.\nType the ID again to confirm: ", id)
		line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		if strings.TrimSpace(line) != id {
			fmt.Println("Not deleted.")
			return nil
		}
	}
	if _, err := call("DELETE", "/admin/v1/invites/"+id, nil); err != nil {
		return err
	}
	fmt.Println("Deleted.")
	return nil
}

func statsCmd(args []string) error {
	fs := flag.NewFlagSet("stats", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "print the API's JSON")
	if err := fs.Parse(args); err != nil {
		return err
	}
	data, err := call("GET", "/admin/v1/stats", nil)
	if err != nil {
		return err
	}
	if *asJSON {
		os.Stdout.Write(data)
		return nil
	}
	var s admin.Stats
	if err := json.Unmarshal(data, &s); err != nil {
		return err
	}
	w := tabwriter.NewWriter(os.Stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintf(w, "Invite codes\t%d\n", s.Codes)
	fmt.Fprintf(w, "Boxes\t%d (quotas allow %d)\n", s.Boxes, s.QuotaBoxes)
	fmt.Fprintf(w, "Stored\t%s (quotas allow %s)\n", size(s.Bytes), size(s.QuotaBytes))
	fmt.Fprintf(w, "Database\t%s\n", size(s.DatabaseBytes))
	fmt.Fprintf(w, "Connections\t%d\n", s.Connections)
	return w.Flush()
}
