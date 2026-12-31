package main

import (
	"fmt"
	"os"
	"slices"
	"strings"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/engine"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

func cmdGroup(e *engine.Engine, a []string) error {
	sub, a, err := subcommand("group", a)
	if err != nil {
		return err
	}
	switch sub {
	case "create":
		pos, err := args(flags("group create TITLE"), a, 1, -1)
		if err != nil {
			return err
		}
		key, err := e.CreateGroup(strings.Join(pos, " "))
		if err != nil {
			return err
		}
		done(false, "created the group %s (%s)", chatName(e, key), key[:6])
		return nil
	case "invite":
		pos, err := args(flags("group invite GROUP CONTACT"), a, 2, 2)
		if err != nil {
			return err
		}
		g, err := e.Resolve(pos[0])
		if err != nil {
			return err
		}
		c, err := e.Resolve(pos[1])
		if err != nil {
			return err
		}
		if err := e.InviteToGroup(g, c); err != nil {
			return err
		}
		done(e.Queued(c), "invited %s to the group %s", chatName(e, c), chatName(e, g))
		return nil
	case "key":
		pos, err := args(flags("group key GROUP"), a, 1, 1)
		if err != nil {
			return err
		}
		g, err := e.Resolve(pos[0])
		if err != nil {
			return err
		}
		text, err := e.GroupKeyText(g)
		if err != nil {
			return err
		}
		fmt.Fprintln(os.Stderr, "Whoever sees this key can read the group. Show it only in person.")
		return printKey(text)
	case "join":
		if _, err := args(flags("group join"), a, 0, 0); err != nil {
			return err
		}
		keyText, err := readStdin()
		if err != nil {
			return err
		}
		key, err := e.JoinGroupKey(keyText)
		if err != nil {
			return err
		}
		done(false, "joined the group %s (%s)", chatName(e, key), key[:6])
		return nil
	case "invitations":
		if _, err := args(flags("group invitations"), a, 0, 0); err != nil {
			return err
		}
		syncOrWarn(e)
		printInvitations(e)
		return nil
	case "accept":
		fs := flags("group accept ID [--from CONTACT]")
		from := fs.String("from", "", "the contact whose invitation is meant, if several contacts name different servers")
		pos, err := args(fs, a, 1, 1)
		if err != nil {
			return err
		}
		key, err := e.AcceptInvitation(pos[0], *from)
		if err != nil {
			return err
		}
		stdout.workDone()
		done(false, "joined the group %s (%s)", chatName(e, key), key[:6])
		if inv, targets, err := e.ForwardTargets(pos[0]); err == nil && inv.Replaces != nil && len(targets) > 0 {
			var names []string
			for _, c := range targets {
				names = append(names, nameText(c.Title))
			}
			fmt.Fprintf(stdout, "Members of the old group who are not contacts of the new group's creator get this invitation only if it is forwarded. You can forward it, unchanged, to: %s\n  group forward %s\n", strings.Join(names, ", "), inv.ID)
		}
		return nil
	case "recreate":
		return cmdRecreate(e, a)
	case "forward":
		fs := flags("group forward ID [--to CONTACT]...")
		var to stringList
		fs.Var(&to, "to", "a contact to forward to (repeatable); default: every contact offered")
		pos, err := args(fs, a, 1, 1)
		if err != nil {
			return err
		}
		sent, err := e.ForwardInvitation(pos[0], to)
		for _, i := range sent {
			done(i.Waiting, "forwarded to %s", nameText(i.Title))
		}
		return err
	case "decline":
		pos, err := args(flags("group decline ID"), a, 1, 1)
		if err != nil {
			return err
		}
		syncOrWarn(e)
		n, title, err := e.DeclineInvitation(pos[0])
		if err != nil {
			return err
		}
		line := fmt.Sprintf("declined the invitation to the group %q", title)
		if n > 1 {
			line = fmt.Sprintf("declined %d invitations to the group %q", n, title)
		}
		done(false, "%s; nobody is told, and it is no longer listed on this device", line)
		return nil
	case "rename":
		pos, err := args(flags("group rename GROUP TITLE..."), a, 2, -1)
		if err != nil {
			return err
		}
		g, err := e.Resolve(pos[0])
		if err != nil {
			return err
		}
		old := chatName(e, g)
		title := strings.TrimSpace(strings.Join(pos[1:], " "))
		if err := e.RenameGroup(g, title); err != nil {
			return err
		}
		done(e.Queued(g), "renamed the group %s to %s", old, nameText(title))
		return nil
	case "leave":
		pos, err := args(flags("group leave GROUP"), a, 1, 1)
		if err != nil {
			return err
		}
		g, err := e.Resolve(pos[0])
		if err != nil {
			return err
		}
		if err := e.LeaveGroup(g); err != nil {
			return err
		}
		done(e.Queued(g) || e.PendingChanges() > 0, "left the group %s", chatName(e, g))
		return nil
	case "members":
		pos, err := args(flags("group members GROUP"), a, 1, 1)
		if err != nil {
			return err
		}
		g, err := e.Resolve(pos[0])
		if err != nil {
			return err
		}
		syncOrWarn(e)
		lines, err := e.MemberLines(g)
		if err != nil {
			return err
		}
		for _, line := range lines {
			fmt.Fprintln(stdout, engine.SafeText(line))
		}
		return nil
	}
	return unknown("group", sub)
}

func printInvitations(e *engine.Engine) {
	invs := e.Invitations()
	if len(invs) == 0 {
		fmt.Fprintln(stdout, "no invitations")
	}
	for _, inv := range invs {
		fmt.Fprintf(stdout, "%s  %q from %s  (%s)\n", inv.ID, engine.SafeText(inv.Title), engine.SafeText(inv.From), inv.Status)
		if slices.ContainsFunc(invs, func(o engine.Invitation) bool { return o.ID == inv.ID && !proto.SameServer(o.Server, inv.Server) }) {
			fmt.Fprintf(stdout, "    at %s; another invitation to this group names another server: ask the members which is right\n", inv.Server)
		}
		if inv.Replaces == nil {
			continue
		}
		oldTitle, belongs, excluded := e.InvitationContext(&inv)
		if belongs {
			fmt.Fprintf(stdout, "    continues your group %q (%s); accepting closes it\n", engine.SafeText(oldTitle), ijson.B64(inv.Replaces)[:6])
		} else {
			fmt.Fprintf(stdout, "    continues a group you do not belong to (%s)\n", ijson.B64(inv.Replaces)[:6])
		}
		for _, x := range excluded {
			fmt.Fprintf(stdout, "    excludes %s\n", engine.SafeText(x))
		}
	}
}

func cmdRecreate(e *engine.Engine, a []string) error {
	fs := flags("group recreate GROUP [--exclude MEMBER]... [--title T] [--into GROUP2]")
	var exclude stringList
	fs.Var(&exclude, "exclude", "a member to leave out: the id from group members, the name, or a contact's title (repeatable)")
	title := fs.String("title", "", "the new group's name (default: the old one's)")
	into := fs.String("into", "", "a group of yours that continues GROUP, instead of a new one")
	pos, err := args(fs, a, 1, 1)
	if err != nil {
		return err
	}
	g, err := e.Resolve(pos[0])
	if err != nil {
		return err
	}
	var intoKey string
	if *into != "" {
		if intoKey, err = e.Resolve(*into); err != nil {
			return err
		}
	}
	res, err := e.RecreateGroup(g, exclude, *title, intoKey)
	if err != nil {
		return err
	}
	stdout.workDone()
	fmt.Fprintf(stdout, "the group %s (%s) continues %s\n", chatName(e, res.Group), res.Group[:6], chatName(e, g))
	for _, i := range res.Invited {
		done(i.Waiting, "  invited %s", nameText(i.Title))
	}
	for _, t := range res.Skipped {
		fmt.Fprintf(stdout, "  not invited: %s\n", engine.SafeText(t))
	}
	return nil
}
