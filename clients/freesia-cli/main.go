// Command freesia-cli is a console client of the Freesia messenger.
package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/engine"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/wire"
)

const usage = `freesia-cli: a console client of the Freesia messenger

Usage: freesia-cli [--home DIR] COMMAND [ARGS]

Account
  create --server URL --invite CODE --name NAME (--key-out FILE | --show-key)
  signin                       read the account key text from stdin
  key                          print the account key
  name NEW                     change your display name
  sync [--retry]               catch up every chat and send the queue
  account status               the account box, a key change in progress, what may be carried over
  account invite CODE          the invite code new chats and groups are created with
  account change-key [--invite CODE] (--key-out FILE | --show-key) [--no-other-key]
                               change the master secret after a leak (start or continue)
  account change-key --cancel  drop a key change that has not closed the old account box
  account move --invite CODE (--key-out FILE | --show-key) [--no-other-key]
                               move the account to a new invite code (the old one is disabled)
  account restore --no-other-key [--invite CODE] (--key-out FILE | --show-key)
                               create a new account box from this device's copy when the old
                               box is gone and no device has a newer key
  account carry-over [--yes | --discard]
                               after signing in with a new key: show, add or drop what this
                               device kept from the account it used before
  account checklist            what to replace after the master secret leaked
  signout --yes                erase this device's copy of the account: the key, chats, files
                               and imported histories; the server and other devices are not touched
  version                      print the version of freesia-cli and of the protocol

Chats
  chats [--all]                list chats with numbers, ids and unread counts; --all also lists
                               deleted chats, whose history is kept as an imported history
  read CHAT [--all]            sync, then print new (or all) messages
  send CHAT TEXT...            send a text message
  send-reply CHAT MSG TEXT...  answer a message (MSG: its number in read, without the #)
  send-quote CHAT MSG --fragment FRAGMENT TEXT...
                               answer a part of a message, given exactly as it is written there
  send-reaction CHAT MSG EMOJI [--remove]
                               put an emoji on a message, or take it back
  listen                       print unread messages, stay connected and print new ones
                               as they arrive
  contact new --title T [--via text|scan]          create a direct chat, print its key
  contact add [--title T] [--via text|scan] [--replace|--no-replace]
                               join a direct chat; key text on stdin
  contact key CHAT [--via text|scan]
                               print the key of a chat the other side has not joined;
                               --via text records that you give it as text
  contact replace CHAT [--title T] [--via text|scan]
                               create a chat that replaces CHAT, print its key
  contact rename CHAT TITLE...  change the name you gave a contact (only your devices see it)
  hide CHAT                    hide a direct chat (mark it left)
  delete CHAT --yes            delete a chat's boxes on the server
  cancel CHAT                  drop a chat or group whose creation has not finished
  search TEXT... [--chat CHAT] [--all]
                               search the texts and file names of messages on this device
  export CHAT FILE [--files]   write the history of a chat to a new file, as plaintext;
                               --files writes a ZIP with the files in the local copy
  import FILE                  keep a copy of an exported history (JSON or ZIP) in this home,
                               read only
  imported [N]                 list imported histories, or print history N
  imported N --delete --yes    delete imported history N and its files from this device
  attach CHAT N                show imported history N above the chat's first message (read --all)
  attach CHAT --from OLD       keep chat OLD's history as an imported history and attach it to CHAT
                               (after a replaced chat: the old one's history above the new one)
  detach CHAT                  remove the archive attached to a chat

Files
  file send CHAT PATH          send a file
  file get CHAT MSG OUT        download a file (MSG: its number in read, without the #)
  file get-all CHAT            download every file of a chat into this home's local copy
  file free CHAT --yes         delete every file of a chat from the server
  file local [CHAT] [--delete] the space downloaded files take in this home; --delete removes
                               from this home those the server still has

Groups
  group create TITLE           create a group
  group invite GROUP CONTACT   invite a contact through your direct chat
  group key GROUP              print the group key (to show in person)
  group join                   join a group; group key text on stdin
  group invitations            list invitations received
  group accept ID [--from CONTACT]
                               join the group of an invitation; --from chooses among
                               invitations that name different servers
  group decline ID             decline an invitation: no longer listed; nobody is told
  group rename GROUP TITLE...  rename a group for every member (writes a meta)
  group leave GROUP            leave a group
  group members GROUP          list members and how they are confirmed
  group recreate GROUP [--exclude MEMBER]... [--title T] [--into GROUP2]
                               create a group that continues GROUP without the excluded
                               members and invite every remaining member who is a contact
  group forward ID [--to CONTACT]...
                               forward a continuation you joined to contacts of the old group

CHAT is a number or id from "chats", or an exact title, as the list
showed it last. Options may come before or after the arguments; "--"
ends them (send Bob -- -5 degrees). COMMAND -h prints its usage.
The home defaults to $FREESIA_HOME or ~/.freesia-cli.
`

// clientVersion is the version of freesia-cli: a whole number, raised
// with every release (the first in main is 1).
const clientVersion = 2

func main() {
	os.Exit(run(os.Args[1:]))
}

// fail prints an error and its advice, and returns the exit status.
func fail(err error) int {
	if errors.Is(err, flag.ErrHelp) {
		return 0
	}
	fmt.Fprintln(os.Stderr, "freesia-cli:", engine.SafeText(engine.Explain(err)))
	return 1
}

func defaultHome() string {
	if h := os.Getenv("FREESIA_HOME"); h != "" {
		return h
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".freesia-cli"
	}
	return filepath.Join(home, ".freesia-cli")
}

// knownID reports whether an argument is the id of a chat or an
// invitation in this home; run sets it.
var knownID = func(string) bool { return false }

// isID reports whether an argument that begins with a dash is an id and
// no option of the command: ids are base64url, so one in 64 begins with
// a dash.
func isID(fs *flag.FlagSet, arg string) bool {
	name := strings.TrimPrefix(strings.TrimPrefix(arg, "-"), "-")
	return fs.Lookup(name) == nil && knownID(arg)
}

// parse parses flags that may come before or after the positional
// arguments; "--" ends the flags.
func parse(fs *flag.FlagSet, args []string) ([]string, error) {
	var pos []string
	for {
		if len(args) > 0 && strings.HasPrefix(args[0], "-") && isID(fs, args[0]) {
			pos, args = append(pos, args[0]), args[1:]
			continue
		}
		err := fs.Parse(args)
		rest := fs.Args()
		if err != nil {
			// an id after an option: fs.Parse took it for an unknown one
			if id := args[len(args)-len(rest)-1]; strings.HasPrefix(err.Error(), "flag provided but not defined") && isID(fs, id) {
				pos, args = append(pos, id), rest
				continue
			}
			return nil, err
		}
		if n := len(args) - len(rest); n > 0 && args[n-1] == "--" {
			// fs.Parse stopped at "--" and dropped it.
			return append(pos, rest...), nil
		}
		if len(rest) == 0 {
			return pos, nil
		}
		pos = append(pos, rest[0])
		args = rest[1:]
	}
}

// flags returns the flag set of a command; usage is the command's line
// in the help, such as "read CHAT [--all]".
func flags(usage string) *flag.FlagSet {
	fs := flag.NewFlagSet(usage, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	return fs
}

// args parses the arguments of a command, every command alike: flags
// before or after the positional arguments, "--" ending the flags, and
// from min to max positional arguments (max -1: any number). -h prints
// the command's usage and returns flag.ErrHelp.
func args(fs *flag.FlagSet, in []string, min, max int) ([]string, error) {
	usage := "Usage: freesia-cli " + fs.Name()
	pos, err := parse(fs, in)
	switch {
	case errors.Is(err, flag.ErrHelp):
		fmt.Fprintln(stdout, usage)
		return nil, err
	case err != nil:
		return nil, engine.Advise(err.Error(), usage)
	case len(pos) < min || max >= 0 && len(pos) > max:
		return nil, engine.Advise("wrong number of arguments", usage)
	}
	return pos, nil
}

// subcommand splits the subcommand off the arguments of a command that
// has several, such as file or group.
func subcommand(cmd string, args []string) (string, []string, error) {
	if len(args) == 0 || strings.HasPrefix(args[0], "-") {
		return "", nil, engine.Advise(cmd+" needs a subcommand", "See freesia-cli help.")
	}
	return args[0], args[1:], nil
}

func unknown(cmd, sub string) error {
	return engine.Advise(fmt.Sprintf("unknown command %q", strings.TrimSpace(cmd+" "+sub)), "See freesia-cli help.")
}

// done prints the line that says what a command changed. waiting tells
// that some of it waits in the send queue or among the blob changes
// not stored yet. The work is done, so a line that cannot be written is
// no failure of the command.
func done(waiting bool, format string, a ...any) {
	line := fmt.Sprintf(format, a...)
	if waiting {
		line += "; it waits for the next sync (see the warnings)"
	}
	fmt.Println(engine.SafeText(line))
}

// stringList is a flag that can be given several times.
type stringList []string

func (l *stringList) String() string     { return strings.Join(*l, ",") }
func (l *stringList) Set(v string) error { *l = append(*l, v); return nil }

func run(args []string) int {
	home := defaultHome()
	for len(args) > 0 && strings.HasPrefix(args[0], "-") {
		switch {
		case args[0] == "--home" || args[0] == "-home":
			if len(args) < 2 {
				return fail(errors.New("--home needs a directory"))
			}
			home, args = args[1], args[2:]
		case strings.HasPrefix(args[0], "--home="):
			home, args = strings.TrimPrefix(args[0], "--home="), args[1:]
		case args[0] == "-h" || args[0] == "--help":
			fmt.Fprint(stdout, usage)
			return 0
		case args[0] == "--version":
			args = []string{"version"}
		default:
			return fail(fmt.Errorf("unknown option %s", args[0]))
		}
	}
	if len(args) == 0 {
		fmt.Fprint(stdout, usage)
		return 2
	}
	cmd, rest := args[0], args[1:]
	if cmd == "help" {
		fmt.Fprint(stdout, usage)
		return 0
	}
	if cmd == "version" {
		fmt.Fprintf(stdout, "freesia-cli %d, protocol %d\n", clientVersion, wire.Version)
		return 0
	}
	unlock, err := engine.Lock(home)
	if err != nil {
		return fail(err)
	}
	defer unlock()
	st, err := engine.LoadState(home)
	if err != nil {
		return fail(err)
	}
	e := engine.New(st, wire.WSDialer{})
	e.Warn = func(msg string) { fmt.Fprintln(os.Stderr, "freesia-cli:", engine.SafeText(msg)) }
	for _, n := range st.Notes {
		e.Warn(n)
	}
	if cmd != "create" && cmd != "signin" && cmd != "import" && cmd != "imported" && !e.HasAccount() {
		return fail(engine.ErrNoAccount)
	}
	*stdout, knownID = output{}, e.KnownID
	err = dispatch(e, cmd, rest)
	if err == nil {
		err = stdout.err
	}
	if cerr := e.Close(); cerr != nil {
		err = errors.Join(err, fmt.Errorf("the state could not be saved: %w", cerr))
	}
	if err != nil {
		return fail(err)
	}
	return 0
}

func dispatch(e *engine.Engine, cmd string, args []string) error {
	switch cmd {
	case "create":
		return cmdCreate(e, args)
	case "signin":
		return cmdSignIn(e, args)
	case "key":
		return cmdKey(e, args)
	case "signout":
		return cmdSignOut(e, args)
	case "name":
		return cmdName(e, args)
	case "sync":
		return cmdSync(e, args)
	case "account":
		return cmdAccount(e, args)
	case "chats":
		return cmdChats(e, args)
	case "read":
		return cmdRead(e, args)
	case "send":
		return cmdSend(e, args)
	case "send-reply":
		return cmdSendReply(e, args)
	case "send-quote":
		return cmdSendQuote(e, args)
	case "send-reaction":
		return cmdSendReaction(e, args)
	case "listen":
		return cmdListen(e, args)
	case "contact":
		return cmdContact(e, args)
	case "hide":
		return cmdHide(e, args)
	case "delete":
		return cmdDelete(e, args)
	case "cancel":
		return cmdCancel(e, args)
	case "export":
		return cmdExport(e, args)
	case "import":
		return cmdImport(e, args)
	case "imported":
		return cmdImported(e, args)
	case "attach":
		return cmdAttach(e, args)
	case "detach":
		return cmdDetach(e, args)
	case "search":
		return cmdSearch(e, args)
	case "file":
		return cmdFile(e, args)
	case "group":
		return cmdGroup(e, args)
	}
	return unknown(cmd, "")
}

func readStdin() ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(os.Stdin, 1<<16))
	if err != nil {
		return nil, err
	}
	return []byte(strings.TrimSpace(string(data))), nil
}

// syncOrWarn catches up before a command that can do its work with what
// this device has when a server cannot be reached.
func syncOrWarn(e *engine.Engine) {
	if err := e.Sync(); err != nil {
		e.Warn(engine.Explain(err))
	}
}

// writeNewFileWith writes a new file with mode 0600 through write,
// refusing a file that exists: it is written to a temporary file in the
// same folder, which then takes its name, so the file appears whole or
// not at all.
func writeNewFileWith(path string, write func(io.Writer) error) error {
	if _, err := os.Lstat(path); err == nil {
		return fmt.Errorf("%s exists already", path)
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	err = tmp.Chmod(0o600)
	if err == nil {
		err = write(tmp)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		// Link fails if path appeared meanwhile, where Rename would
		// replace it; a file system without links falls back to Rename.
		if lerr := os.Link(tmp.Name(), path); lerr == nil {
			os.Remove(tmp.Name())
			return nil
		} else if errors.Is(lerr, os.ErrExist) {
			err = lerr
		} else if _, serr := os.Lstat(path); errors.Is(serr, os.ErrNotExist) {
			err = os.Rename(tmp.Name(), path)
		} else {
			err = fmt.Errorf("%s exists already", path)
		}
	}
	if err != nil {
		os.Remove(tmp.Name())
	}
	return err
}

// writeNewFile writes data to a new file with mode 0600, refusing a
// file that exists; the file is removed if it cannot be written whole.
func writeNewFile(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(path)
	}
	return err
}
