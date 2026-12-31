package main

import (
	"bytes"
	"errors"
	"flag"
	"fmt"
	"os"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/engine"
)

func cmdCreate(e *engine.Engine, a []string) error {
	fs := flags("create --server URL --invite CODE --name NAME (--key-out FILE | --show-key)")
	server := fs.String("server", "", "server address")
	invite := fs.String("invite", "", "invite code")
	name := fs.String("name", "", "display name")
	keyOut := fs.String("key-out", "", "file to save the account key to")
	show := fs.Bool("show-key", false, "print the account key")
	if _, err := args(fs, a, 0, 0); err != nil {
		return err
	}
	if *server == "" || *invite == "" || *name == "" {
		return engine.Advise("--server, --invite and --name are needed", "Usage: freesia-cli "+fs.Name())
	}
	if *keyOut == "" && !*show {
		return engine.Advise("the account key must be saved", "Give --key-out FILE or --show-key.")
	}
	var f *os.File
	if *keyOut != "" {
		var err error
		f, err = os.OpenFile(*keyOut, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err != nil {
			return err
		}
		defer f.Close()
	}
	if err := e.CreateAccount(*server, *invite, *name); err != nil {
		if f != nil {
			f.Close()
			os.Remove(*keyOut)
		}
		return err
	}
	key := e.AccountKey()
	if f != nil {
		_, err := f.Write(key)
		if err == nil {
			err = f.Sync()
		}
		if err != nil {
			return err
		}
		fmt.Fprintln(os.Stderr, "Keep the account key off this device too (a password manager, paper): without it the account cannot be recovered.")
		done(false, "created the account %s; its key is in %s", *name, *keyOut)
	}
	if *show {
		fmt.Fprintln(os.Stderr, "Account created. Save this key off the device; whoever sees it can read every chat:")
		if err := printKey(key); err != nil {
			return engine.Advise(err.Error(), "The account exists and this home holds its key: print it again with the key command.")
		}
	}
	return nil
}

func cmdSignIn(e *engine.Engine, a []string) error {
	if _, err := args(flags("signin"), a, 0, 0); err != nil {
		return err
	}
	key, err := readStdin()
	if err != nil {
		return err
	}
	again := e.SignedIn()
	if err := e.SignIn(key); err != nil {
		return err
	}
	stdout.workDone()
	done(false, "signed in as %s", nameText(e.Blob().Name))
	if again {
		fmt.Fprintln(stdout, "this home keeps its history")
		printOffer(e)
	}
	return nil
}

func cmdKey(e *engine.Engine, a []string) error {
	if _, err := args(flags("key"), a, 0, 0); err != nil {
		return err
	}
	if e.KeyDead() {
		return engine.Advise("the account key in this home no longer works: "+e.Stopped(), currentKey(e))
	}
	if stopped := e.Stopped(); stopped != "" {
		fmt.Fprintf(os.Stderr, "freesia-cli: %s: this key may no longer work. Run sync --retry to try the server again.\n", stopped)
	}
	fmt.Fprintln(os.Stderr, "WARNING: whoever sees this key can read every chat of the account. Do not photograph it or send it through an untrusted channel.")
	return printKey(e.AccountKey())
}

// currentKey is the way back to an account this device stopped using.
func currentKey(e *engine.Engine) string {
	if kc := e.Rekey(); kc != nil && !kc.Cancelled {
		return "A key change is in progress on this device: account status tells how to continue it."
	}
	return "Export the current key on another device of yours (key) and sign in with it here (signin), or, if no device of yours has one, make a new account box with account restore --no-other-key."
}

func cmdSignOut(e *engine.Engine, a []string) error {
	fs := flags("signout --yes")
	yes := fs.Bool("yes", false, "confirm")
	if _, err := args(fs, a, 0, 0); err != nil {
		return err
	}
	records, uploads, changes := e.Unsent()
	lost := ""
	if records+uploads+changes > 0 {
		lost = fmt.Sprintf(" This device has %d records, %d file uploads and %d account changes not stored on a server yet: they would be lost; run sync first.", records, uploads, changes)
	}
	if !*yes {
		back := " Signing back in needs the account key: key prints it."
		if e.KeyDead() {
			back = " The account key in this home no longer works (" + e.Stopped() + "), so signing out does not lead back to the account. " + currentKey(e)
		}
		return engine.Advise("signout needs --yes",
			"It erases the account key, every chat's history, the downloaded files and the imported histories from this home."+back+lost)
	}
	if err := e.SignOut(); err != nil {
		return err
	}
	done(false, "signed out on this device: its copy of the account is erased; the servers and your other devices are not touched")
	if lost != "" {
		fmt.Fprintf(os.Stderr, "freesia-cli: %d records, %d file uploads and %d account changes that were not stored were lost\n", records, uploads, changes)
	}
	return nil
}

func cmdName(e *engine.Engine, a []string) error {
	pos, err := args(flags("name NEW"), a, 1, 1)
	if err != nil {
		return err
	}
	if err := e.SetName(pos[0]); err != nil {
		return err
	}
	done(e.PendingChanges() > 0, "your name is now %s", quoted(pos[0]))
	return nil
}

func cmdSync(e *engine.Engine, a []string) error {
	fs := flags("sync [--retry]")
	retry := fs.Bool("retry", false, "also retry servers that stopped accepting this client")
	if _, err := args(fs, a, 0, 0); err != nil {
		return err
	}
	sync := e.Sync
	if *retry {
		sync = e.SyncRetry
	}
	if err := sync(); err != nil {
		return err
	}
	done(false, "synced")
	return nil
}

// keyFlags are the flags of the account commands that make a new
// account key.
type keyFlags struct {
	invite, keyOut *string
	show, noOther  *bool
}

func newKeyFlags(fs *flag.FlagSet) keyFlags {
	return keyFlags{
		invite:  fs.String("invite", "", "a new invite code from the server's operator"),
		keyOut:  fs.String("key-out", "", "file to save the new account key to"),
		show:    fs.Bool("show-key", false, "print the new account key"),
		noOther: fs.Bool("no-other-key", false, "no other device of yours has made a new account key"),
	}
}

func cmdAccount(e *engine.Engine, a []string) error {
	sub, a, err := subcommand("account", a)
	if err != nil {
		return err
	}
	switch sub {
	case "status":
		if _, err := args(flags("account status"), a, 0, 0); err != nil {
			return err
		}
		return accountStatus(e)
	case "checklist":
		if _, err := args(flags("account checklist"), a, 0, 0); err != nil {
			return err
		}
		syncOrWarn(e)
		printChecklist(e, false)
		return nil
	case "carry-over":
		fs := flags("account carry-over [--yes | --discard]")
		yes := fs.Bool("yes", false, "add what this device kept")
		discard := fs.Bool("discard", false, "drop what this device kept")
		if _, err := args(fs, a, 0, 0); err != nil {
			return err
		}
		switch {
		case *yes && *discard:
			return errors.New("give --yes or --discard, not both")
		case *yes:
			if err := e.AcceptOffer(); err != nil {
				return err
			}
			done(e.PendingChanges() > 0, "added what this device kept")
		case *discard:
			if err := e.DiscardOffer(); err != nil {
				return err
			}
			done(false, "dropped what this device kept")
		default:
			if len(e.OfferLines()) == 0 {
				fmt.Fprintln(stdout, "there is nothing to carry over")
				return nil
			}
			printOffer(e)
		}
		return nil
	case "invite":
		pos, err := args(flags("account invite CODE"), a, 1, 1)
		if err != nil {
			return err
		}
		shown, err := e.SetInvite(pos[0])
		if err != nil {
			return err
		}
		done(e.PendingChanges() > 0, "new chats and groups are now created with the invite code %s; the chats you have stay where they are", shown)
		return nil
	case "change-key", "move", "restore":
		usage := map[string]string{
			"change-key": "account change-key [--invite CODE] (--key-out FILE | --show-key) [--no-other-key] | --cancel",
			"move":       "account move --invite CODE (--key-out FILE | --show-key) [--no-other-key]",
			"restore":    "account restore --no-other-key [--invite CODE] (--key-out FILE | --show-key)",
		}[sub]
		fs := flags(usage)
		kf := newKeyFlags(fs)
		var cancel *bool
		if sub == "change-key" {
			cancel = fs.Bool("cancel", false, "drop the key change")
		}
		if _, err := args(fs, a, 0, 0); err != nil {
			return err
		}
		if cancel != nil && *cancel {
			if err := e.CancelKeyChange(); err != nil {
				return err
			}
			done(false, "dropped the key change: the new account box was deleted and the new key forgotten")
			return nil
		}
		return changeKey(e, sub, kf)
	}
	return unknown("account", sub)
}

// changeKey starts or continues a change of the master secret.
func changeKey(e *engine.Engine, sub string, kf keyFlags) error {
	reason := map[string]string{"change-key": engine.RekeyLeak, "move": engine.RekeyMove, "restore": engine.RekeyRestore}[sub]
	var save func([]byte) error
	if *kf.keyOut != "" || *kf.show {
		save = keySaver(*kf.keyOut, *kf.show)
	}
	kc := e.Rekey()
	if kc != nil && kc.Cancelled {
		kc = nil // a new change starts
	}
	if kc == nil && save == nil {
		return engine.Advise("the new account key must be saved", "Give --key-out FILE or --show-key.")
	}
	if kc != nil {
		reason = kc.Reason
		fmt.Fprintf(os.Stderr, "continuing the unfinished key change (%s)\n", reason)
	}
	err := e.ChangeKey(engine.RekeyOptions{Reason: reason, Invite: *kf.invite, SaveKey: save, NoOtherKey: *kf.noOther})
	if err != nil {
		return err
	}
	stdout.workDone()
	fmt.Fprintln(stdout, "The master secret was changed: this device uses the new account box, and the old key no longer works. Sign in on your other devices with the new key (signin); they keep their history.")
	switch reason {
	case engine.RekeyLeak:
		printChecklist(e, true)
	case engine.RekeyRestore:
		fmt.Fprintln(stdout, "Only a holder of the master secret can delete the account box or create it again: if neither you nor the operator deleted it, the master secret has leaked, and you also replace your chats:")
		printChecklist(e, false)
	}
	return nil
}

func accountStatus(e *engine.Engine) error {
	if b := e.Blob(); b != nil {
		fmt.Fprintf(stdout, "account %s, invite code %s, blob revision %d\n", nameText(b.Name), nameText(b.Invite), b.Rev)
	}
	if stopped := e.Stopped(); stopped != "" {
		fmt.Fprintf(stdout, "this device stopped using the account box: %s\n", stopped)
		if kc := e.Rekey(); kc == nil || kc.Cancelled {
			fmt.Fprintln(stdout, "  sign in with the current account key (signin), or, if no device of yours has one, account restore --no-other-key")
		}
	}
	if kc := e.Rekey(); kc != nil && kc.Cancelled {
		fmt.Fprintln(stdout, "a master secret change was dropped; the next sync deletes its new account box")
	} else if kc != nil {
		steps := map[int]string{2: "create the new account box", 3: "save the new account key", 4: "close the old account box", 5: "delete the old account box"}
		fmt.Fprintf(stdout, "a master secret change (%s) is in progress with the invite code %s; next step: %s\n", kc.Reason, engine.SafeText(kc.Invite), steps[kc.Step])
		fmt.Fprintln(stdout, "  continue it with account change-key (--key-out FILE | --show-key until the key is saved)")
		if kc.Step < 5 && !kc.Closed {
			fmt.Fprintln(stdout, "  or drop it with account change-key --cancel")
		}
	}
	if n := e.PendingChanges(); n > 0 {
		fmt.Fprintf(stdout, "%d blob change(s) not stored yet\n", n)
	}
	printOffer(e)
	return nil
}

// keySaver returns the step that makes the user save a new account key:
// to a new file (0600), or to stdout. A file that holds the same key
// already, from an interrupted run, is taken as saved.
func keySaver(keyOut string, show bool) func([]byte) error {
	return func(key []byte) error {
		if keyOut != "" {
			if old, err := os.ReadFile(keyOut); err == nil && bytes.Equal(bytes.TrimSpace(old), key) {
				fmt.Fprintf(os.Stderr, "The new account key is in %s already.\n", keyOut)
				return nil
			}
			if err := writeNewFile(keyOut, key); err != nil {
				return err
			}
			fmt.Fprintf(os.Stderr, "The new account key is in %s: keep it off this device too (a password manager, paper). The old key stops working when the change is finished.\n", keyOut)
		}
		if show {
			fmt.Fprintln(os.Stderr, "The new account key follows. Save it off the device; whoever sees it can read every chat:")
			return printKey(key)
		}
		return nil
	}
}

func printOffer(e *engine.Engine) {
	lines := e.OfferLines()
	if len(lines) == 0 {
		return
	}
	fmt.Fprintln(stdout, "This device kept the following from the account it used before; members of a group know its secret and your id in it, so check that this account is really yours before adding them:")
	for _, l := range lines {
		fmt.Fprintf(stdout, "  - %s\n", engine.SafeText(l))
	}
	fmt.Fprintln(stdout, "Add them with account carry-over --yes, or drop them with account carry-over --discard.")
}

func printChecklist(e *engine.Engine, after bool) {
	lines := e.LeakChecklist()
	if after {
		fmt.Fprintln(stdout, "The old master secret leaked, and with it the old invite code and the secret of every chat in the blob; the holder may also have changed the blob. Now:")
	}
	if len(lines) == 0 {
		fmt.Fprintln(stdout, "  nothing to replace")
		return
	}
	for _, l := range lines {
		fmt.Fprintf(stdout, "  - %s\n", engine.SafeText(l))
	}
	fmt.Fprintln(stdout, "The new chats start empty; the old ones stay readable until they are deleted. Deletion does not revoke what an attacker has already read.")
}
