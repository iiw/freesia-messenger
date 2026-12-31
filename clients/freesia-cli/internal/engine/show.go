package engine

import (
	"fmt"
	"strings"
	"unicode"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/emoji"
	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
)

// SafeText makes untrusted text safe to print to a terminal: control
// characters and bidirectional formatting characters are shown as
// escapes, so they cannot move the cursor or reorder the line.
func SafeText(s string) string {
	var b strings.Builder
	for _, r := range ijson.CleanString(s) {
		switch {
		case r == '\n':
			b.WriteString("\n    ")
		case r == '\t':
			b.WriteRune(' ')
		case unicode.IsControl(r) || isBidiControl(r):
			fmt.Fprintf(&b, "\\u{%04X}", r)
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// Quoted puts a text of others in quotation marks for a line of output:
// on one line, with its own quotation marks and backslashes escaped, so
// that it ends where it seems to end. SafeText still has to be applied.
func Quoted(s string) string {
	return `"` + strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ", `\`, `\\`, `"`, `\"`).Replace(s) + `"`
}

// ShowName returns a name or a title as lines of output show it: as it
// is, or Quoted if it is blank or holds a character that means something
// there, or looks like one, as in "Bob, Carol" or "Alice (you)".
func ShowName(name string) string {
	special := func(r rune) bool {
		return strings.ContainsRune("\"\\,;:#，；：＃\r\n", r) || unicode.In(r, unicode.Ps, unicode.Pe)
	}
	if !strings.ContainsFunc(name, visible) || strings.ContainsFunc(name, special) {
		return Quoted(name)
	}
	return name
}

// visible reports whether a character leaves ink: not the spaces, format
// characters and fillers that a name can be made of to look empty.
func visible(r rune) bool {
	return unicode.IsGraphic(r) && !unicode.IsSpace(r) && !unicode.In(r, unicode.Other_Default_Ignorable_Code_Point, unicode.Variation_Selector) && r != 0x2800
}

// ShowEmoji returns the text of a reaction as it is if it is an emoji
// this client knows, with all of its U+FE0F or none, and Quoted
// otherwise: any text of 64 bytes may stand there.
func ShowEmoji(s string) string {
	if full, ok := emoji.Qualify(s); ok && (s == full || !strings.ContainsRune(s, '\uFE0F')) {
		return s
	}
	return Quoted(s)
}

// isBidiControl reports bidirectional formatting characters.
func isBidiControl(r rune) bool {
	switch {
	case r == 0x061C, r == 0x200E, r == 0x200F:
		return true
	case r >= 0x202A && r <= 0x202E:
		return true
	case r >= 0x2066 && r <= 0x2069:
		return true
	}
	return false
}
