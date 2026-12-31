package emoji

import (
	"strings"
	"testing"
)

func TestQualify(t *testing.T) {
	for in, want := range map[string]string{
		"👍":               "👍",
		"👍🏽":              "👍🏽",
		"\u2764":          "\u2764\uFE0F", // the heart without its selector
		"❤️":              "\u2764\uFE0F",
		"1\u20E3":         "1\uFE0F\u20E3",
		"🇺🇦":              "🇺🇦",
		"👨\u200D👩\u200D👧": "👨\u200D👩\u200D👧",
		// minimally qualified: the last selector is missing
		"\U0001F575\uFE0F\u200D\u2642": "\U0001F575\uFE0F\u200D\u2642\uFE0F",
	} {
		if got, ok := Qualify(in); !ok || got != want {
			t.Errorf("%+q: %+q, %v", in, got, ok)
		}
	}
	for _, in := range []string{"", " ", "ok", "1", "👍👍", "👍 ", "\uFE0F", "\u2764\uFE0E", "🏽", "🇺", "+1", "👍\u200D"} {
		if got, ok := Qualify(in); ok {
			t.Errorf("%+q was taken for the emoji %+q", in, got)
		}
	}
}

// Every emoji fits into a reaction (64 bytes) and no two share a form
// without selectors.
func TestData(t *testing.T) {
	all := strings.Fields(data)
	if len(all) < 3900 || len(all) != len(qualified()) {
		t.Fatalf("%d emoji, %d without selectors", len(all), len(qualified()))
	}
	for _, e := range all {
		if got, ok := Qualify(e); !ok || got != e || len(e) > 64 {
			t.Errorf("%+q: %+q, %v", e, got, ok)
		}
	}
}
