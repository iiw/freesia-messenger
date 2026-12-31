package engine

import (
	"bytes"
	"maps"
	"slices"
	"sort"
	"strings"
	"unicode"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/fcrypto"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

// Contact is the other side of a direct chat that counts for tags.
type Contact struct {
	Key    string // chat key of the direct chat
	Secret []byte
	Title  string
}

// replacedSet returns derive(S, "replaces") values named by entries of
// the blob.
func replacedSet(b *proto.Blob) map[string]bool {
	set := map[string]bool{}
	for _, en := range b.Entries() {
		if en.Kind == proto.EntryDirect && en.Replaces != nil {
			set[string(en.Replaces)] = true
		}
	}
	return set
}

// contacts lists the user's contacts: direct chats neither marked left
// nor replaced, also when deleted (section "Whom to Tag").
func (e *Engine) contacts() []Contact {
	return e.directChats(false)
}

// leftUnreplaced lists direct chats marked left that are not replaced.
func (e *Engine) leftUnreplaced() []Contact {
	return e.directChats(true)
}

// contactTitles maps the chat key of every contact to its title.
func (e *Engine) contactTitles() map[string]string {
	titles := map[string]string{}
	for _, c := range e.contacts() {
		titles[c.Key] = c.Title
	}
	return titles
}

func (e *Engine) directChats(left bool) []Contact {
	b := e.Blob()
	if b == nil {
		return nil
	}
	repl := replacedSet(b)
	var out []Contact
	for _, en := range b.Entries() {
		if en.Kind != proto.EntryDirect || en.Left != left {
			continue
		}
		r := fcrypto.Replaces(en.Secret)
		if repl[string(r[:])] {
			continue
		}
		out = append(out, Contact{Key: ChatKey(en.Secret), Secret: en.Secret, Title: en.Title})
	}
	return out
}

// groupIdentity returns the user's me and self in a group.
func (e *Engine) groupIdentity(key string) (me, self []byte) {
	if en := e.entry(key); en != nil {
		return en.Me, en.Self
	}
	if c := e.createOf(key); c != nil {
		return c.Me, c.Self
	}
	return nil, nil
}

// tagsFor computes the authorship tags of a message the user writes to
// a group (section "Whom to Tag"). With full false, the tags of
// contacts that are not confirmed members are left out. all reports
// whether the message is one that tags every contact; the caller
// records that in ChatState.TaggedAll once the record is sealed.
func (e *Engine) tagsFor(key string, msg []byte, typ string, full bool) (tags []proto.TagEntry, all bool) {
	cs := e.st.Chats[key]
	me, self := e.groupIdentity(key)
	g := fcrypto.BoxKeys(cs.Secret).ID
	add := func(secret []byte) {
		ak := fcrypto.AuthKey(secret, g)
		id := fcrypto.TagID(ak, me)
		t := fcrypto.Tag(ak, msg)
		tags = append(tags, proto.TagEntry{ID: id[:], Tag: t[:]})
	}
	add(self)
	contacts := e.contacts()
	all = typ == proto.TypeHello || typ == proto.TypeLeave
	for _, c := range contacts {
		if !slices.Contains(cs.TaggedAll, c.Key) {
			all = true // the first message after a chat became a contact
		}
	}
	var list []Contact
	if all && full {
		list = contacts
		if typ == proto.TypeHello || typ == proto.TypeLeave {
			list = append(list, e.leftUnreplaced()...)
		}
	} else {
		confirmed := e.GroupView(key).Confirmed
		for _, c := range contacts {
			if confirmed[c.Key] {
				list = append(list, c)
			}
		}
	}
	for _, c := range list {
		add(c.Secret)
	}
	return tags, all
}

// --- Checking tags and building the member list ---

// Member is a sender in a group.
type Member struct {
	From      []byte
	Name      string
	HasHello  bool
	IsMember  bool
	Bound     []string // contact keys bound to this from
	Firm      bool
	Contested bool
	Own       bool
}

// ViewMsg is a message as the user sees it.
type ViewMsg struct {
	Seq       uint64
	ServerTS  uint64
	Msg       *proto.Message
	Own       bool
	Author    string // the author as shown, with decorations such as " (you)"
	Name      string // the author's name alone; "" if no name is known
	Confirmed bool   // groups: the author is confirmed
	Warning   string // forgery, contested sender or third participant
	WarnCode  string // the kind of Warning: one of the Warn constants, or ""
	Shown     bool   // false for messages not shown (the warning may still be)
	Event     string // hello, leave, meta: a short description

	Original  *OriginalView // reply, quote, reaction: the message it refers to
	Reactions []Reaction    // those that stand on the message
}

// Kinds of warnings on a message (ViewMsg.WarnCode); they are also the
// warning codes of the shared history format.
const (
	WarnThirdParticipant = "third-participant" // a third person wrote in a direct chat
	WarnForgery          = "forgery"           // a contact wrote in another member's name
	WarnForgeryOwnName   = "forgery-own-name"  // someone wrote in the user's name
	WarnContested        = "contested"         // several contacts wrote as the same member
)

// GroupView is the state of a group computed from its records.
type GroupView struct {
	Name      string
	Members   map[string]*Member // by b64u(from)
	Order     []string
	Messages  []*ViewMsg
	Confirmed map[string]bool // contact keys confirmed as members
	// TaggedBy holds, for each sender (b64u of from), the contacts whose
	// valid tags appeared on its messages, whatever the rule that judged
	// them.
	TaggedBy map[string]map[string]bool
	Warnings []string
}

// IsMember reports whether a from is currently a member.
func (v *GroupView) IsMember(from []byte) bool {
	m := v.Members[ijson.B64(from)]
	return m != nil && m.IsMember
}

// binding is what a sender is bound to by rule 3 of section "Checking
// Tags".
type binding struct {
	contacts  map[string]bool
	firm      bool
	contested bool
}

// tagCheck is what checking the tags of a group's records in order of
// seq has learned so far (section "Checking Tags").
type tagCheck struct {
	v      *GroupView
	titles map[string]string          // contact key -> title
	bind   map[string]*binding        // sender -> its binding
	froms  map[string]map[string]bool // contact key -> senders bound to it
}

// names lists the titles of contacts, sorted.
func (tc *tagCheck) names(keys []string) string {
	var out []string
	for _, k := range keys {
		out = append(out, tc.titles[k])
	}
	sort.Strings(out)
	return strings.Join(out, ", ")
}

// shown is names with each name as ShowName shows it.
func (tc *tagCheck) shown(keys []string) string {
	var out []string
	for _, k := range keys {
		out = append(out, tc.titles[k])
	}
	sort.Strings(out)
	for i, name := range out {
		out[i] = ShowName(name)
	}
	return strings.Join(out, ", ")
}

// validTag reports whether a group record carries a valid tag of the
// auth key ak for its sender.
func validTag(gr *proto.GroupRecord, ak [32]byte) bool {
	id := fcrypto.TagID(ak, gr.Msg.From)
	tag, ok, valid := gr.LookupTag(id[:])
	return ok && valid && fcrypto.CheckTag(ak, gr.Msg.Text, tag)
}

// judge applies the rules of section "Checking Tags" to a message of a
// sender f other than the user; T holds the contacts whose tags are
// valid, and mayBeFirm tells that a first binding made now is firm. It
// sets the author or a warning of vm and reports whether the message
// may change the member list.
func (tc *tagCheck) judge(f string, T []string, mayBeFirm bool, vm *ViewMsg) bool {
	bd := tc.bind[f]
	if bd != nil && bd.contested {
		vm.Warning = "CONTESTED: several of your contacts wrote as this member: " + tc.shown(keysOf(bd.contacts))
		vm.WarnCode = WarnContested
		return false
	}
	if len(T) == 0 {
		return true // not confirmed
	}
	elsewhere := false
	for _, c := range T {
		for f2 := range tc.froms[c] {
			if m := tc.v.Members[f2]; f2 != f && m != nil && m.IsMember {
				elsewhere = true
			}
		}
	}
	intersects := bd == nil || len(bd.contacts) == 0
	for _, c := range T {
		if !intersects && bd.contacts[c] {
			intersects = true
		}
	}
	switch {
	case intersects && !elsewhere:
		// Rule 3: bind F to every contact in T.
		if bd == nil {
			bd = &binding{contacts: map[string]bool{}}
			tc.bind[f] = bd
		}
		if len(bd.contacts) == 0 {
			bd.firm = mayBeFirm
		}
		for _, c := range T {
			bd.contacts[c] = true
			if tc.froms[c] == nil {
				tc.froms[c] = map[string]bool{}
			}
			tc.froms[c][f] = true
		}
		vm.Author, vm.Name = tc.shown(T), tc.names(T)
		vm.Confirmed = true
		return true
	case elsewhere || bd.firm:
		vm.Warning = "FORGERY: " + tc.shown(T) + " wrote this in the name of another member"
		vm.WarnCode = WarnForgery
		return false
	}
	bd.contested = true
	for _, c := range T {
		bd.contacts[c] = true
	}
	vm.Warning = "CONTESTED: several of your contacts wrote as this member: " + tc.shown(keysOf(bd.contacts))
	vm.WarnCode = WarnContested
	tc.v.Warnings = append(tc.v.Warnings, vm.Warning)
	return false
}

// viewInputs is what a GroupView is computed from, apart from fixed
// parts of the chat state: records are only ever appended, and the
// blob holds the entry, the contacts and the user's name.
type viewInputs struct {
	cs         *ChatState
	records    int
	minMissing uint64
	blobText   string
	create     *Create
}

type cachedView struct {
	in viewInputs
	v  *GroupView
}

// GroupView checks the tags of every record of a group in order of seq
// with the user's current contacts (section "Checking Tags") and builds
// the member list (section "Members, Name and Leaving"). The view is
// kept until its inputs change, and shared: callers must not change it.
func (e *Engine) GroupView(key string) *GroupView {
	in := viewInputs{cs: e.st.Chats[key]}
	if in.cs != nil {
		in.records, in.minMissing = len(in.cs.Records), in.cs.MinMissing
	}
	if a := e.acct(); a != nil {
		in.blobText, in.create = a.BlobText, e.createOf(key)
	}
	if c, ok := e.views[key]; ok && c.in == in {
		return c.v
	}
	v := e.groupView(key)
	e.views[key] = cachedView{in, v}
	return v
}

func (e *Engine) groupView(key string) *GroupView {
	cs := e.st.Chats[key]
	v := &GroupView{Members: map[string]*Member{}, Confirmed: map[string]bool{}, TaggedBy: map[string]map[string]bool{}}
	if en := e.entry(key); en != nil {
		v.Name = en.Title
	} else {
		v.Name = e.chatTitle(key)
	}
	if cs == nil {
		return v
	}
	me, self := e.groupIdentity(key)
	g := fcrypto.BoxKeys(cs.Secret).ID
	contacts := e.contacts()
	tc := &tagCheck{v: v, titles: e.contactTitles(), bind: map[string]*binding{}, froms: map[string]map[string]bool{}}
	authKeys := map[string][32]byte{}
	for _, c := range contacts {
		authKeys[c.Key] = fcrypto.AuthKey(c.Secret, g)
	}
	var selfKey [32]byte
	if self != nil {
		selfKey = fcrypto.AuthKey(self, g)
	}
	origs := newOriginals()
	seenID := map[string]bool{}
	seenFrom := map[string]bool{}
	member := func(f string, from []byte) *Member {
		m := v.Members[f]
		if m == nil {
			m = &Member{From: from, Own: bytes.Equal(from, me)}
			v.Members[f] = m
			v.Order = append(v.Order, f)
		}
		return m
	}
	myName := ""
	if b := e.Blob(); b != nil {
		myName = b.Name
	}

	for _, r := range bySeq(cs.Records) {
		gr, err := proto.ParseGroupRecord([]byte(r.Text))
		if err != nil {
			continue
		}
		m := gr.Msg
		if seenID[string(m.ID)] {
			continue // a duplicate
		}
		seenID[string(m.ID)] = true
		f := ijson.B64(m.From)
		first := !seenFrom[f]
		seenFrom[f] = true

		// T: contacts whose tag is valid.
		var T []string
		for _, c := range contacts {
			if validTag(gr, authKeys[c.Key]) {
				T = append(T, c.Key)
			}
		}
		isMe := me != nil && bytes.Equal(m.From, me)
		selfOK := isMe && self != nil && validTag(gr, selfKey)
		if !selfOK {
			// On the user's own message the contacts' tags are the
			// user's own: they confirm nobody.
			for _, c := range T {
				v.Confirmed[c] = true
				if v.TaggedBy[f] == nil {
					v.TaggedBy[f] = map[string]bool{}
				}
				v.TaggedBy[f][c] = true
			}
		}
		vm := &ViewMsg{Seq: r.Seq, ServerTS: r.TS, Msg: m}
		var boundBefore map[string]bool
		if bd := tc.bind[f]; bd != nil && len(bd.contacts) > 0 {
			boundBefore = maps.Clone(bd.contacts)
		}
		changes := false
		switch {
		case selfOK:
			vm.Own = true
			vm.Author = ShowName(myName) + " (you)"
			vm.Name = myName
			vm.Confirmed = true
			changes = true
		case isMe:
			vm.Warning = "FORGERY: someone wrote this in your name"
			vm.WarnCode = WarnForgeryOwnName
			if len(T) > 0 {
				vm.Warning += "; it carries valid tags of " + tc.shown(T)
			}
		default:
			firm := first && m.Type == proto.TypeHello && m.Valid && (cs.MinMissing == 0 || cs.MinMissing > r.Seq)
			changes = tc.judge(f, T, firm, vm)
		}
		mem := member(f, m.From)
		if bd := tc.bind[f]; bd != nil {
			mem.Bound = keysOf(bd.contacts)
			mem.Firm = bd.firm
			mem.Contested = bd.contested
		}
		valid, shown := judgeType(m, true)
		if changes && valid {
			switch m.Type {
			case proto.TypeHello, proto.TypeLeave:
				ok := boundBefore == nil
				for _, c := range T {
					if boundBefore[c] {
						ok = true
					}
				}
				switch {
				case !ok:
					vm.Event = "(" + m.Type + " without a tag of the bound contact: ignored)"
				case m.Type == proto.TypeHello:
					vm.Event = "joined as " + Quoted(m.Name)
					if mem.IsMember && mem.Name != m.Name {
						vm.Event = "is now called " + Quoted(m.Name) + " (was " + Quoted(mem.Name) + ")"
					}
					mem.Name = m.Name
					mem.HasHello = true
					mem.IsMember = true
				default:
					mem.IsMember = false
					vm.Event = "left the group"
				}
			case proto.TypeMeta:
				if mem.IsMember {
					v.Name = m.Title
					vm.Event = "renamed the group to " + Quoted(m.Title)
				}
			}
		}
		if vm.Author == "" {
			if mem.HasHello {
				vm.Name = mem.Name
				vm.Author = ShowName(mem.Name) + " (not confirmed)"
			} else {
				vm.Author = "unknown member " + f[:6] + " (not confirmed)"
			}
		}
		if valid {
			origs.add(vm, changes)
		}
		// of a reaction with a warning only the warning is shown (section
		// "Checking Tags")
		vm.Shown = shown && (m.Type != proto.TypeReaction || vm.Warning == "")
		if vm.Shown || vm.Warning != "" {
			v.Messages = append(v.Messages, vm)
		}
	}
	origs.finish(func(from []byte) (name, author string, own bool) {
		f := ijson.B64(from)
		if me != nil && bytes.Equal(from, me) {
			return myName, ShowName(myName) + " (you)", true
		}
		if bd := tc.bind[f]; bd != nil && len(bd.contacts) > 0 && !bd.contested {
			keys := keysOf(bd.contacts)
			return tc.names(keys), tc.shown(keys), false
		}
		if mem := v.Members[f]; mem != nil && mem.HasHello {
			return mem.Name, ShowName(mem.Name), false
		}
		return "", "unknown member " + f[:6], false
	})
	v.Warnings = append(v.Warnings, lookAlikes(v, tc.titles)...)
	return v
}

// bySeq returns a copy of a chat's records in order of seq.
func bySeq(recs []StoredRecord) []StoredRecord {
	out := slices.Clone(recs)
	sort.Slice(out, func(i, j int) bool { return out[i].Seq < out[j].Seq })
	return out
}

// judgeType reports whether a message is valid where it was found (a
// known type, valid, and allowed in a group or a direct chat), and
// whether it is shown: when valid, or of an unknown type without quiet
// (section "Reader Rules").
func judgeType(m *proto.Message, group bool) (valid, shown bool) {
	if !proto.KnownType(m.Type) {
		return false, !m.Quiet
	}
	valid = m.Valid && proto.AllowedIn(m.Type, group)
	return valid, valid
}

func keysOf(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// skeleton is a rough stand-in for the UTS #39 skeleton: case folded,
// without default-ignorable, bidirectional formatting and space
// characters.
func skeleton(s string) string {
	var b strings.Builder
	for _, r := range s {
		if unicode.Is(unicode.Cf, r) || unicode.IsSpace(r) || r == 0x034F || (r >= 0xFE00 && r <= 0xFE0F) {
			continue
		}
		b.WriteRune(unicode.ToLower(r))
	}
	return b.String()
}

// alikeShown is the most warnings about one name: anyone can join a group
// thousands of times under the same one. alikeCompared bounds the work
// where nothing is to be warned about, one contact under many ids.
const (
	alikeShown    = 5
	alikeCompared = 100
)

// lookAlikes warns about members, or a member and a confirmed contact,
// whose names look alike.
func lookAlikes(v *GroupView, titles map[string]string) []string {
	type named struct {
		label string
		ids   []string // the member's bound contacts, or the contact itself
	}
	var skels []string
	alike := map[string][]named{} // by skeleton
	add := func(kind, name string, ids []string) {
		skel := skeleton(name)
		if skel == "" {
			return
		}
		if alike[skel] == nil {
			skels = append(skels, skel)
		}
		alike[skel] = append(alike[skel], named{kind + " " + Quoted(name), ids})
	}
	// The contacts come first: with many members of one name, the warnings
	// that count are those about a contact's.
	for _, k := range keysOf(v.Confirmed) {
		add("contact", titles[k], []string{k})
	}
	for _, f := range v.Order {
		if m := v.Members[f]; m.IsMember && m.HasHello {
			add("member", m.Name, m.Bound)
		}
	}
	var out []string
	for _, skel := range skels {
		all := alike[skel]
		shown := 0
		for i := 0; i < min(len(all), alikeCompared) && shown < alikeShown; i++ {
			for j := i + 1; j < len(all) && shown < alikeShown; j++ {
				if slices.ContainsFunc(all[i].ids, func(k string) bool { return slices.Contains(all[j].ids, k) }) {
					continue // the same contact twice
				}
				out = append(out, "names look alike: "+all[i].label+" and "+all[j].label)
				shown++
			}
		}
		if shown == alikeShown && len(all) > alikeShown {
			out = append(out, "names look alike: more members like "+all[0].label)
		}
	}
	return out
}

// MemberLines describes the members of a group for printing.
func (e *Engine) MemberLines(key string) ([]string, error) {
	if !e.isGroup(key) {
		return nil, errNotGroup
	}
	v := e.GroupView(key)
	titles := e.contactTitles()
	lines := []string{"group " + Quoted(v.Name)}
	for _, f := range v.Order {
		m := v.Members[f]
		status := "member"
		switch {
		case !m.HasHello:
			status = "unknown member (no hello)"
		case !m.IsMember:
			status = "left"
		}
		name := Quoted(m.Name)
		if !m.HasHello {
			name = f[:6]
		}
		var how string
		switch {
		case m.Own:
			how = "you"
		case m.Contested:
			var ts []string
			for _, k := range m.Bound {
				ts = append(ts, ShowName(titles[k]))
			}
			how = "CONTESTED between your contacts " + strings.Join(ts, ", ")
		case len(m.Bound) > 0:
			var ts []string
			for _, k := range m.Bound {
				ts = append(ts, ShowName(titles[k]))
			}
			kind := "provisionally"
			if m.Firm {
				kind = "firmly"
			}
			how = "your contact " + strings.Join(ts, ", ") + " (" + kind + " bound)"
		default:
			how = "not confirmed"
		}
		lines = append(lines, "  "+name+": "+status+", "+how+" [id "+f[:8]+"]")
	}
	for _, w := range v.Warnings {
		lines = append(lines, "  ! "+w)
	}
	return lines, nil
}
