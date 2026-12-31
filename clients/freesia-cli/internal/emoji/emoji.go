// Package emoji knows the emoji of Unicode Technical Standard #51.
package emoji

import (
	_ "embed"
	"strings"
	"sync"
)

// Version is the version of Unicode Emoji that emoji.txt holds.
const Version = "18.0"

// data holds every fully-qualified emoji of emoji-test.txt
// (https://www.unicode.org/Public/emoji/latest/), separated by white
// space, a subgroup of that file to a line. UNICODE-LICENSE.txt is its
// license.
//
//go:embed emoji.txt
var data string

// selector is U+FE0F, which asks for the emoji form of a character that
// also has a text form. Input methods leave it out at times; the
// fully-qualified form has it wherever the standard puts it.
const selector = "\uFE0F"

// qualified maps every emoji, written without selectors, to its
// fully-qualified form.
var qualified = sync.OnceValue(func() map[string]string {
	m := map[string]string{}
	for _, e := range strings.Fields(data) {
		m[strings.ReplaceAll(e, selector, "")] = e
	}
	return m
})

// Qualify returns the fully-qualified form of s. ok is false unless s is
// exactly one emoji of this version of the standard.
func Qualify(s string) (full string, ok bool) {
	full, ok = qualified()[strings.ReplaceAll(s, selector, "")]
	return full, ok
}
