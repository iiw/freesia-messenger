package engine

import (
	"errors"
	"sort"
	"strings"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"
)

// SearchHit is a message found by Search.
type SearchHit struct {
	Chat string // the chat's key
	Msg  *ViewMsg
}

// Search finds the messages on this device whose text (a reply's or a
// quote's own, not the copy it carries), or file name, holds query, case
// folded, in the chat key or in every chat when key is "": as the PWA's
// search (js/chats.js) does. Only messages the client shows are searched,
// oldest first: by the server's time, then by chat and number, the PWA's
// order reversed.
func (e *Engine) Search(query, key string) ([]SearchHit, error) {
	q := strings.ToLower(query)
	if q == "" {
		return nil, errors.New("the search text is empty")
	}
	var keys []string
	if key != "" {
		keys = []string{key}
	} else {
		for _, c := range e.ChatList() {
			keys = append(keys, c.Key)
		}
	}
	var out []SearchHit
	for _, k := range keys {
		if e.st.Chats[k] == nil {
			continue
		}
		msgs, _ := e.Messages(k)
		for _, m := range msgs {
			if !m.Shown {
				continue
			}
			var hay string
			switch {
			case m.Msg.Type == proto.TypeText || m.Msg.Type == proto.TypeReply || m.Msg.Type == proto.TypeQuote:
				hay = m.Msg.Body
			case m.Msg.Type == proto.TypeFile && m.Msg.File != nil:
				hay = m.Msg.File.Name
			default:
				continue
			}
			if strings.Contains(strings.ToLower(hay), q) {
				out = append(out, SearchHit{Chat: k, Msg: m})
			}
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.Msg.ServerTS != b.Msg.ServerTS {
			return a.Msg.ServerTS < b.Msg.ServerTS
		}
		if a.Chat != b.Chat {
			return a.Chat < b.Chat
		}
		return a.Msg.Seq < b.Msg.Seq
	})
	return out, nil
}
