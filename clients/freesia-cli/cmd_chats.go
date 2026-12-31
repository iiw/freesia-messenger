package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/engine"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

func cmdChats(e *engine.Engine, a []string) error {
	fs := flags("chats [--all]")
	all := fs.Bool("all", false, "list deleted chats whose history was kept, or had nothing to keep, too")
	if _, err := args(fs, a, 0, 0); err != nil {
		return err
	}
	syncOrWarn(e)
	for _, c := range e.ChatList() {
		if c.Deleted != "" && c.Archived != 0 && !*all {
			continue
		}
		var flags []string
		if c.Kind == proto.EntryDirect {
			flags = append(flags, "key by "+c.Via)
		}
		if c.Left {
			flags = append(flags, map[bool]string{true: "hidden", false: "left"}[c.Kind == proto.EntryDirect])
		}
		if c.Replaced {
			flags = append(flags, "replaced")
		}
		switch {
		case c.Deleted != "" && c.Archived > 0:
			flags = append(flags, fmt.Sprintf("deleted, history in imported %d", c.Archived))
		case c.Deleted != "" && c.Archived < 0:
			flags = append(flags, "deleted, no history to keep")
		case c.Deleted != "":
			flags = append(flags, "deleted")
		}
		if c.Closed != "" {
			flags = append(flags, engine.SafeText(c.Closed))
		}
		if c.Archive != 0 {
			flags = append(flags, fmt.Sprintf("archive %d attached", c.Archive))
		}
		if c.Creating {
			switch c.Held {
			case engine.HeldQuota:
				flags = append(flags, "being created, refused for quota: retried hourly, or cancel "+c.Short)
			case engine.HeldInvite:
				flags = append(flags, "being created, invite code refused: retried hourly, or cancel "+c.Short)
			default:
				flags = append(flags, "being created")
			}
		}
		unread := ""
		if c.Unread > 0 {
			unread = fmt.Sprintf(" [%d new]", c.Unread)
		}
		notes := ""
		if len(flags) > 0 {
			notes = "  (" + strings.Join(flags, ", ") + ")"
		}
		fmt.Fprintf(stdout, "%3d  %s  %-6s  %s%s%s\n", c.Index, c.Short, c.Kind, nameText(c.Title), unread, notes)
	}
	return nil
}

func fmtTime(ms uint64) string {
	return time.UnixMilli(int64(ms)).Local().Format("2006-01-02 15:04")
}

// printMsg prints a message of chat key with its warning.
func printMsg(key string, m *engine.ViewMsg, prefix string) {
	printMsgFile(key, m, prefix, "")
}

// printMsgFile prints a message as printMsg does. key is "" for a
// message of an imported history, which offers no command to run; file
// is then where the history keeps the message's file, "" if it does not.
func printMsgFile(key string, m *engine.ViewMsg, prefix, file string) {
	line := fmt.Sprintf("%s#%d %s", prefix, m.Seq, fmtTime(m.Msg.TS))
	head := line + " " + engine.SafeText(m.Author)
	if !m.Shown { // only its warning, which must not seem to be about the message before
		what := "message"
		if m.Msg.Type == proto.TypeReaction {
			what = "reaction"
		}
		fmt.Fprintf(stdout, "%s [a %s that is not shown]\n", line, what)
	} else {
		switch {
		case m.Event != "":
			fmt.Fprintf(stdout, "%s %s\n", head, engine.SafeText(m.Event))
		case m.Msg.Type == proto.TypeText:
			fmt.Fprintf(stdout, "%s: %s\n", head, engine.SafeText(m.Msg.Body))
		case m.Original != nil:
			fmt.Fprintln(stdout, answerLine(head, m))
		case m.Msg.File != nil:
			f := m.Msg.File
			hint := "(not in the archive)"
			if file != "" {
				hint = "(in the archive: " + file + ")"
			}
			if key != "" {
				hint = fmt.Sprintf("(file get %s %d OUT)", key[:6], m.Seq)
			}
			mime := f.Mime // often with a semicolon, but never with these
			if strings.ContainsAny(mime, "[]()\"\\\r\n") {
				mime = engine.Quoted(mime)
			}
			mime = engine.SafeText(mime)
			fmt.Fprintf(stdout, "%s: [file %s, %d bytes, %s] %s\n", head, quoted(f.Name), f.Size, mime, hint)
		case m.Msg.Type == proto.TypeInvite:
			inv := m.Msg.Invite
			hint := ""
			if key != "" {
				hint = " (group accept " + engine.ChatKey(inv.Secret)[:8] + ")"
			}
			fmt.Fprintf(stdout, "%s: [invitation to the group %s]%s\n", head, quoted(inv.Title), hint)
		case !proto.KnownType(m.Msg.Type):
			fmt.Fprintf(stdout, "%s: [this message is from a newer version of Freesia]\n", head)
		default:
			fmt.Fprintf(stdout, "%s: [%s]\n", head, engine.SafeText(m.Msg.Type))
		}
	}
	if m.Warning != "" {
		// two spaces: a further line of a text begins with four
		fmt.Fprintf(stdout, "  ! %s\n", engine.SafeText(m.Warning))
	}
}

// archiveWarnings are the texts of the warning codes of a history file.
var archiveWarnings = map[string]string{
	engine.WarnThirdParticipant: "a third participant wrote this",
	engine.WarnForgery:          "FORGERY: a contact wrote this in the name of another member",
	engine.WarnForgeryOwnName:   "FORGERY: someone wrote this in the name of the user who exported this history",
	engine.WarnContested:        "CONTESTED: several contacts wrote as this member",
}

// importedMsg is a message of an imported history, printable as a
// message of a chat, with where the history keeps its file ("" if it
// holds none).
type importedMsg struct {
	*engine.ViewMsg
	file string
}

// importedAuthor is an author of an imported history as read shows one.
func importedAuthor(name string, own, group bool) string {
	switch {
	case own && name != "":
		return engine.ShowName(name) + " (you)"
	case own:
		return "you"
	case name == "" && group:
		return "unknown member"
	case name == "":
		return "the other participant"
	}
	return engine.ShowName(name)
}

// importedOriginal is the original of a reply, a quote or a reaction of
// an imported history.
func importedOriginal(o *engine.HistoryOriginal, group bool) *engine.OriginalView {
	v := &engine.OriginalView{Seq: o.Seq, Own: o.Own, Name: o.Author, Author: importedAuthor(o.Author, o.Own, group),
		Original: &proto.Original{TS: o.TS}}
	if o.Author == "" && !o.Own {
		v.Author = "somebody" // the history does not tell a stranger from the other participant
	}
	if o.Text != nil {
		v.Text = *o.Text
	} else {
		v.File, v.Original.Name, v.Size = true, *o.Name, *o.Size
	}
	return v
}

// importedMsgs makes the messages of imported history n printable as
// messages of a chat. The author gets the decorations read gives it.
func importedMsgs(e *engine.Engine, n int, h *engine.History) []importedMsg {
	group := h.Kind == proto.EntryGroup
	named := map[string]bool{} // authors whose hello came before
	var out []importedMsg
	for i, m := range h.Messages {
		msg := &proto.Message{TS: m.TS, Type: m.Type, Body: m.Text, Name: m.Name, Title: m.Title}
		if m.File != nil {
			msg.File = &proto.FileMeta{Name: m.File.Name, Mime: m.File.Mime, Size: m.File.Size}
		}
		if m.Type == proto.TypeInvite {
			msg.Invite = &proto.InviteMsg{Title: m.Title}
		}
		msg.Fragment, msg.On = m.Fragment, m.On
		vm := &engine.ViewMsg{Seq: m.Seq, ServerTS: m.ServerTS, Msg: msg, Own: m.Own, Name: m.Author, Confirmed: m.Confirmed, Shown: true, WarnCode: m.Warning}
		vm.Author = importedAuthor(m.Author, m.Own, group)
		if m.Original != nil {
			vm.Original = importedOriginal(m.Original, group)
		}
		if group && !m.Own && !m.Confirmed {
			vm.Author += " (not confirmed)"
		}
		switch m.Type {
		case proto.TypeHello:
			who := fmt.Sprint(m.Own, m.Author)
			if named[who] {
				vm.Event = "is now called " + engine.Quoted(m.Name)
			} else {
				vm.Event = "joined as " + engine.Quoted(m.Name)
			}
			named[who] = true
		case proto.TypeLeave:
			vm.Event = "left the group"
		case proto.TypeMeta:
			vm.Event = "renamed the group to " + engine.Quoted(m.Title)
		}
		if m.Warning != "" {
			vm.Warning = archiveWarnings[m.Warning]
			if vm.Warning == "" {
				vm.Warning = "warning: " + m.Warning
			}
		}
		file := ""
		if m.File != nil {
			file = e.ImportedFile(n, i, m.File.Size)
		}
		out = append(out, importedMsg{vm, file})
	}
	return out
}

// printImported prints the messages of imported history n.
func printImported(e *engine.Engine, n int, h *engine.History) {
	for _, m := range importedMsgs(e, n, h) {
		printMsgFile("", m.ViewMsg, "", m.file)
	}
}

func cmdRead(e *engine.Engine, a []string) error {
	fs := flags("read CHAT [--all]")
	all := fs.Bool("all", false, "print every message")
	pos, err := args(fs, a, 1, 1)
	if err != nil {
		return err
	}
	key, err := e.Resolve(pos[0])
	if err != nil {
		return err
	}
	syncOrWarn(e)
	printChat(e, key, *all)
	return stdout.err
}

// printChat prints the new messages of a chat, or with all its whole
// history after the archive attached to it, and marks them read unless
// the output could not be written.
func printChat(e *engine.Engine, key string, all bool) {
	cs := e.Chat(key)
	if cs != nil && cs.Deleted != "" && cs.Archived > 0 {
		attached := ""
		if cs.Archive != 0 {
			attached = fmt.Sprintf("; the archive attached to it is imported history %d", cs.Archive)
		}
		fmt.Fprintf(stdout, "== %s (%s) was deleted on the server; its history is kept as imported history %d (imported %d prints it)%s\n",
			chatName(e, key), key[:6], cs.Archived, cs.Archived, attached)
		if stdout.err == nil {
			e.MarkRead(key)
		}
		return
	}
	fmt.Fprintf(stdout, "== %s (%s)\n", chatName(e, key), key[:6])
	if cs != nil && cs.Deleted != "" {
		fmt.Fprintf(stdout, "   ! %s; read only\n", cs.Deleted)
	}
	if by := e.ContinuedBy(key); by != "" {
		fmt.Fprintf(stdout, "   ! closed: %s\n", engine.SafeText(by))
	}
	if en := e.Entry(key); en != nil && en.Kind == proto.EntryDirect && e.Joined(key) {
		how := "as text"
		if en.Via == proto.ViaScan {
			how = "in person"
		}
		fmt.Fprintf(stdout, "   key exchanged %s\n", how)
	}
	msgs, warnings := e.Messages(key)
	for _, w := range warnings {
		fmt.Fprintf(stdout, "   ! %s\n", engine.SafeText(w))
	}
	if all {
		printArchive(e, key)
	}
	n := 0
	for _, m := range msgs {
		if !all && (cs == nil || m.Seq <= cs.ReadUpTo) {
			continue
		}
		printMsg(key, m, "")
		if all {
			printReactions(m)
		}
		n++
	}
	if n == 0 && !all {
		fmt.Fprintln(stdout, "   (no new messages; --all prints the history)")
	}
	if stdout.err == nil {
		e.MarkRead(key)
	}
}

// printArchive prints the archive attached to a chat, between markers;
// an archive that cannot be read is only warned about.
func printArchive(e *engine.Engine, key string) {
	n, h, err := e.Archive(key)
	if err != nil {
		e.Warn(fmt.Sprintf("the archive attached to this chat (imported history %d) cannot be read: %s\n  detach %s removes the attachment.", n, engine.Explain(err), key[:6]))
		return
	}
	if h == nil {
		return
	}
	fmt.Fprintf(stdout, "--- archive: %s, exported %s (imported history %d, read only) ---\n", nameText(h.Title), fmtTime(h.Exported), n)
	if h.Deleted {
		fmt.Fprintln(stdout, "   ! the chat was deleted on its server when it was exported")
	}
	printImported(e, n, h)
	fmt.Fprintln(stdout, "--- end of archive ---")
}

func cmdSend(e *engine.Engine, a []string) error {
	pos, err := args(flags("send CHAT TEXT..."), a, 2, -1)
	if err != nil {
		return err
	}
	key, err := e.Resolve(pos[0])
	if err != nil {
		return err
	}
	if err := e.SendText(key, strings.Join(pos[1:], " ")); err != nil {
		return err
	}
	if e.Queued(key) {
		done(true, "the message to %s is queued", chatName(e, key))
		return nil
	}
	done(false, "sent to %s", chatName(e, key))
	return nil
}

func cmdListen(e *engine.Engine, a []string) error {
	if _, err := args(flags("listen"), a, 0, 0); err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	fmt.Fprintln(os.Stderr, "listening; Ctrl-C stops")
	return e.Listen(ctx, func(key string, m *engine.ViewMsg) error {
		printMsg(key, m, "["+chatName(e, key)+"] ")
		return stdout.err
	}, func(key, w string) {
		fmt.Fprintf(stdout, "[%s] ! %s\n", chatName(e, key), engine.SafeText(w))
	})
}

// keyWarning goes with every chat key printed.
const keyWarning = "Whoever sees this key can read the chat. Show it in person, or send it only through a channel you both trust."

// printChatKey prints the key of a chat that exists.
func printChatKey(key []byte) error {
	if err := printKey(key); err != nil {
		return engine.Advise(err.Error(), "The chat exists: print its key again with contact key CHAT.")
	}
	return nil
}

// viaFlag is the --via flag of the contact commands.
func viaFlag(fs *flag.FlagSet) *string {
	return fs.String("via", "", "how the key is exchanged: text or scan")
}

func cmdContact(e *engine.Engine, a []string) error {
	sub, a, err := subcommand("contact", a)
	if err != nil {
		return err
	}
	switch sub {
	case "new":
		fs := flags("contact new --title T [--via text|scan]")
		title := fs.String("title", "", "the contact's name in your chat list")
		via := viaFlag(fs)
		if _, err := args(fs, a, 0, 0); err != nil {
			return err
		}
		if *title == "" {
			return engine.Advise("--title is needed", "Usage: freesia-cli "+fs.Name())
		}
		key, err := e.NewContact(*title, viaOrText(*via), "")
		if err != nil {
			return err
		}
		fmt.Fprintln(os.Stderr, keyWarning)
		return printChatKey(key)
	case "add":
		fs := flags("contact add [--title T] [--via text|scan] [--replace|--no-replace]")
		title := fs.String("title", "", "the contact's name in your chat list")
		via := viaFlag(fs)
		repl := fs.Bool("replace", false, "accept that the key replaces an existing chat")
		noRepl := fs.Bool("no-replace", false, "add the key as a new chat, not as a replacement")
		if _, err := args(fs, a, 0, 0); err != nil {
			return err
		}
		if *repl && *noRepl {
			return errors.New("give --replace or --no-replace, not both")
		}
		keyText, err := readStdin()
		if err != nil {
			return err
		}
		mode := engine.ReplaceAsk
		if *repl {
			mode = engine.ReplaceAccept
		} else if *noRepl {
			mode = engine.ReplaceIgnore
		}
		key, err := e.AddContact(keyText, *title, viaOrText(*via), mode)
		if err != nil {
			return err
		}
		done(false, "joined the chat %s (%s)", chatName(e, key), key[:6])
		if old := e.ReplacedChat(key); old != "" {
			// plan 3.8: the client offers to show the old chat's history
			fmt.Fprintf(os.Stderr, "It replaces the chat %s (%s). To show that chat's history above the new one: freesia-cli attach %s --from %s\n",
				chatName(e, old), old[:6], key[:6], old[:6])
		}
		return nil
	case "key":
		fs := flags("contact key CHAT [--via text|scan]")
		via := viaFlag(fs)
		pos, err := args(fs, a, 1, 1)
		if err != nil {
			return err
		}
		key, err := e.Resolve(pos[0])
		if err != nil {
			return err
		}
		// the key is not shown again once the other side's hello is
		// stored (draft "Creating a Direct Chat"): look for it first
		syncOrWarn(e)
		text, err := e.ChatKeyText(key, *via)
		if err != nil {
			return err
		}
		fmt.Fprintln(os.Stderr, keyWarning)
		return printChatKey(text)
	case "rename":
		pos, err := args(flags("contact rename CHAT TITLE..."), a, 2, -1)
		if err != nil {
			return err
		}
		key, err := e.Resolve(pos[0])
		if err != nil {
			return err
		}
		old := chatName(e, key)
		if err := e.RenameContact(key, strings.Join(pos[1:], " ")); err != nil {
			return err
		}
		done(e.PendingChanges() > 0, "renamed %s to %s", old, chatName(e, key))
		return nil
	case "replace":
		fs := flags("contact replace CHAT [--title T] [--via text|scan]")
		title := fs.String("title", "", "the contact's name in your chat list")
		via := viaFlag(fs)
		pos, err := args(fs, a, 1, 1)
		if err != nil {
			return err
		}
		old, err := e.Resolve(pos[0])
		if err != nil {
			return err
		}
		t := *title
		if t == "" {
			t = e.Title(old)
		}
		key, err := e.NewContact(t, viaOrText(*via), old)
		if err != nil {
			return err
		}
		fmt.Fprintln(os.Stderr, keyWarning)
		fmt.Fprintln(os.Stderr, "Delete the old chat once the other side has joined the new one.")
		return printChatKey(key)
	}
	return unknown("contact", sub)
}

// viaOrText returns the --via of a new chat: text unless given.
func viaOrText(via string) string {
	if via == "" {
		return proto.ViaText
	}
	return via
}

func cmdHide(e *engine.Engine, a []string) error {
	pos, err := args(flags("hide CHAT"), a, 1, 1)
	if err != nil {
		return err
	}
	key, err := e.Resolve(pos[0])
	if err != nil {
		return err
	}
	fmt.Fprintln(os.Stderr, "Hiding a chat withdraws the contact on both sides: shared groups show each other's messages as not confirmed, and invitations sent through it are not seen.")
	if err := e.Hide(key); err != nil {
		return err
	}
	done(e.PendingChanges() > 0, "hid the chat %s", chatName(e, key))
	return nil
}

func cmdDelete(e *engine.Engine, a []string) error {
	fs := flags("delete CHAT --yes")
	yes := fs.Bool("yes", false, "confirm")
	pos, err := args(fs, a, 1, 1)
	if err != nil {
		return err
	}
	key, err := e.Resolve(pos[0])
	if err != nil {
		return err
	}
	if !*yes {
		return engine.Advise("delete needs --yes", "Deleting erases the chat on the server for every participant.")
	}
	if err := e.Delete(key); err != nil {
		return err
	}
	line := "deleted the chat " + chatName(e, key) + " on the server"
	if cs := e.Chat(key); cs != nil && cs.Archived > 0 {
		line += fmt.Sprintf("; its history is kept as imported history %d, read only (imported %d prints it)", cs.Archived, cs.Archived)
	}
	done(false, "%s", line)
	return nil
}

func cmdCancel(e *engine.Engine, a []string) error {
	pos, err := args(flags("cancel CHAT"), a, 1, 1)
	if err != nil {
		return err
	}
	key, err := e.Resolve(pos[0])
	if err != nil {
		return err
	}
	if err := e.CancelCreate(key); err != nil {
		return err
	}
	done(false, "dropped the creation and deleted the boxes it created")
	return nil
}

func cmdExport(e *engine.Engine, a []string) error {
	fs := flags("export CHAT FILE [--files]")
	withFiles := fs.Bool("files", false, "write a ZIP with the files in the local copy")
	pos, err := args(fs, a, 2, 2)
	if err != nil {
		return err
	}
	key, err := e.Resolve(pos[0])
	if err != nil {
		return err
	}
	syncOrWarn(e)
	if *withFiles {
		var n int
		err := writeNewFileWith(pos[1], func(w io.Writer) error {
			var err error
			n, err = e.ExportChatZip(key, w)
			return err
		})
		if err != nil {
			return err
		}
		fmt.Fprintf(os.Stderr, "WARNING: %s holds the history and %s as PLAINTEXT, without encryption: whoever reads the file reads the chat and its files. Keep it as safe as the device.\n", pos[1], files(n))
		done(false, "wrote the history of %s with %s to %s", chatName(e, key), files(n), pos[1])
		return nil
	}
	data, err := e.ExportChat(key)
	if err != nil {
		return err
	}
	if err := writeNewFile(pos[1], data); err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "WARNING: %s holds the history as PLAINTEXT, without encryption: whoever reads the file reads the chat. Keep it as safe as the device.\n", pos[1])
	done(false, "wrote the history of %s to %s", chatName(e, key), pos[1])
	return nil
}

func cmdImport(e *engine.Engine, a []string) error {
	pos, err := args(flags("import FILE"), a, 1, 1)
	if err != nil {
		return err
	}
	n, h, kept, err := e.ImportFile(pos[0])
	if err != nil {
		return err
	}
	withFiles := ""
	if n := kept; n > 0 {
		withFiles = " and " + files(n)
	}
	done(false, "imported %d: %s, %d messages%s, read only (imported %d prints it)", n, nameText(h.Title), h.Count, withFiles, n)
	return nil
}

// files says how many files there are: "1 file", "2 files".
func files(n int) string {
	if n == 1 {
		return "1 file"
	}
	return fmt.Sprintf("%d files", n)
}

func cmdImported(e *engine.Engine, a []string) error {
	fs := flags("imported [N [--delete --yes]]")
	del := fs.Bool("delete", false, "delete imported history N from this device")
	yes := fs.Bool("yes", false, "confirm --delete")
	pos, err := args(fs, a, 0, 1)
	if err != nil {
		return err
	}
	if *del {
		if len(pos) == 0 {
			return engine.Advise("--delete needs N", "Usage: freesia-cli "+fs.Name())
		}
		n, err := strconv.Atoi(pos[0])
		if err != nil {
			return engine.Advise("N is not a number", "Usage: freesia-cli "+fs.Name())
		}
		if !*yes {
			return engine.Advise("--delete needs --yes", "It erases the history and its files from this device; it cannot be undone.")
		}
		title, err := e.DeleteImported(n)
		if err != nil {
			return err
		}
		if title != "" {
			title = " (" + nameText(title) + ")"
		}
		done(false, "deleted imported history %d%s from this device, with its files", n, title)
		return nil
	}
	if len(pos) == 0 {
		list := e.Imported()
		if len(list) == 0 {
			fmt.Fprintln(stdout, "no imported histories")
		}
		for _, it := range list {
			if it.Err != "" {
				fmt.Fprintf(stdout, "%3d  (unreadable: %s)\n", it.N, engine.SafeText(it.Err))
				continue
			}
			kind := it.Kind
			if kind != proto.EntryDirect && kind != proto.EntryGroup {
				kind = quoted(kind) // the file says it
			}
			fmt.Fprintf(stdout, "%3d  %-6s  %s  %d messages, exported %s\n", it.N, kind, nameText(it.Title), it.Messages, fmtTime(it.Exported))
		}
		return nil
	}
	n, err := strconv.Atoi(pos[0])
	if err != nil {
		return engine.Advise("N is not a number", "Usage: freesia-cli "+fs.Name())
	}
	h, err := e.ImportedHistory(n)
	if err != nil {
		return err
	}
	fmt.Fprintf(stdout, "== %s (imported, read only, exported %s)\n", nameText(h.Title), fmtTime(h.Exported))
	if h.Deleted {
		fmt.Fprintln(stdout, "   ! the chat was deleted on its server when it was exported")
	}
	printImported(e, n, h)
	return nil
}

func cmdAttach(e *engine.Engine, a []string) error {
	fs := flags("attach CHAT (N | --from OLD)")
	from := fs.String("from", "", "a chat whose history to show above CHAT, for example the chat CHAT replaces")
	pos, err := args(fs, a, 1, 2)
	if err != nil {
		return err
	}
	key, err := e.Resolve(pos[0])
	if err != nil {
		return err
	}
	if *from != "" {
		if len(pos) != 1 {
			return engine.Advise("give N or --from, not both", "Usage: freesia-cli "+fs.Name())
		}
		old, err := e.Resolve(*from)
		if err != nil {
			return err
		}
		n, err := e.AttachChatHistory(key, old)
		if err != nil {
			return err
		}
		done(false, "kept the history of %s as imported history %d and attached it to %s as an archive; read %s --all shows it", chatName(e, old), n, chatName(e, key), key[:6])
		return nil
	}
	if len(pos) != 2 {
		return engine.Advise("attach needs N or --from OLD", "Usage: freesia-cli "+fs.Name()+"; imported lists the numbers.")
	}
	n, err := strconv.Atoi(pos[1])
	if err != nil {
		return engine.Advise("N is not a number", "Usage: freesia-cli "+fs.Name()+"; imported lists the numbers.")
	}
	prev := 0
	if cs := e.Chat(key); cs != nil {
		prev = cs.Archive
	}
	h, err := e.AttachArchive(key, n)
	if err != nil {
		return err
	}
	line := fmt.Sprintf("attached the imported history %d (%s) to %s as an archive; read %s --all shows it", n, nameText(h.Title), chatName(e, key), key[:6])
	if prev != 0 && prev != n {
		line += fmt.Sprintf(" in place of %d", prev)
	}
	done(false, "%s", line)
	return nil
}

func cmdDetach(e *engine.Engine, a []string) error {
	pos, err := args(flags("detach CHAT"), a, 1, 1)
	if err != nil {
		return err
	}
	key, err := e.Resolve(pos[0])
	if err != nil {
		return err
	}
	n, err := e.DetachArchive(key)
	if err != nil {
		return err
	}
	done(false, "detached the archive (imported history %d) from %s; the imported history stays", n, chatName(e, key))
	return nil
}

// searchShown is how many of the newest messages found search prints
// without --all.
const searchShown = 50

func cmdSearch(e *engine.Engine, a []string) error {
	fs := flags("search TEXT... [--chat CHAT] [--all]")
	chat := fs.String("chat", "", "search one chat only")
	all := fs.Bool("all", false, "print every message found, not only the newest")
	pos, err := args(fs, a, 1, -1)
	if err != nil {
		return err
	}
	key := ""
	if *chat != "" {
		if key, err = e.Resolve(*chat); err != nil {
			return err
		}
	}
	query := strings.Join(pos, " ")
	hits, err := e.Search(query, key)
	if err != nil {
		return err
	}
	if len(hits) == 0 {
		fmt.Fprintf(stdout, "no message holds %q\n", engine.SafeText(query))
	}
	if len(hits) > searchShown && !*all {
		fmt.Fprintf(stdout, "%d messages hold %q; the newest %d follow (--all prints every one)\n", len(hits), engine.SafeText(query), searchShown)
		hits = hits[len(hits)-searchShown:]
	}
	for _, h := range hits {
		printMsg(h.Chat, h.Msg, "["+chatName(e, h.Chat)+"] ")
	}
	return nil
}
