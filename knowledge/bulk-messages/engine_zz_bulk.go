package engine

import "github.com/iiw/freesia-messenger/clients/freesia-cli/internal/proto"

// SendBulk queues texts in batches and sends each batch with one sync
// (a throwaway load generator, not part of the CLI).
func (e *Engine) SendBulk(key string, texts []string, batch int, progress func(int)) error {
	if err := e.writable(key); err != nil {
		return err
	}
	me := e.myMe(key)
	for i := 0; i < len(texts); i += batch {
		end := min(i+batch, len(texts))
		for _, t := range texts[i:end] {
			if err := e.queueMessage(key, proto.TextJSON(randomID(), e.nowMS(), me, t), proto.TypeText, PurposeMsg); err != nil {
				return err
			}
		}
		if err := e.Sync(); err != nil {
			return err
		}
		progress(end)
	}
	return nil
}
