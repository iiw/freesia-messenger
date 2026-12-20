// Package wire implements the Freesia transport: frames, requests and a
// WebSocket connection to one server.
package wire

import (
	"encoding/binary"
	"errors"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/ijson"
)

// MaxText is the largest text frame payload.
const MaxText = 65535

// ErrMalformed is returned for a malformed binary frame.
var ErrMalformed = errors.New("malformed binary frame")

// EncodeBinary builds a binary frame: uint16(L) || header || record.
func EncodeBinary(header, record []byte) []byte {
	out := make([]byte, 0, 2+len(header)+len(record))
	out = binary.BigEndian.AppendUint16(out, uint16(len(header)))
	out = append(out, header...)
	return append(out, record...)
}

// DecodeBinary splits a binary frame and parses its header.
func DecodeBinary(frame []byte) (*ijson.Value, []byte, error) {
	if len(frame) < 3 {
		return nil, nil, ErrMalformed
	}
	l := int(binary.BigEndian.Uint16(frame))
	if l == 0 || l > len(frame)-2 {
		return nil, nil, ErrMalformed
	}
	h, err := ijson.ParseObject(frame[2 : 2+l])
	if err != nil {
		return nil, nil, ErrMalformed
	}
	return h, frame[2+l:], nil
}

// Frame is a parsed server frame.
type Frame struct {
	T    string
	N    uint64
	HasN bool

	V         uint64 // hi
	MaxRecord uint64 // hi

	Seq    uint64 // ok (put), rec
	Gen    uint64 // ok (put), end
	HasSeq bool
	HasGen bool

	Box    []byte // rec, gone
	TS     uint64 // rec
	Record []byte // rec

	Head uint64 // end
	More bool   // end

	Code     string // err
	Retry    uint64 // err
	HasRetry bool
}

var errFrame = errors.New("server frame cannot be parsed")

// ParseFrame interprets a server frame header. A frame of an unknown t
// parses with only T set. An error means the frame breaks the rules
// strictly enough that the connection must be closed.
func ParseFrame(h *ijson.Value, record []byte, binaryFrame bool) (*Frame, error) {
	f := &Frame{}
	var ok bool
	if f.T, ok = h.Get("t").AsString(); !ok {
		return nil, errFrame
	}
	if nv := h.Get("n"); nv != nil {
		if f.N, ok = nv.AsInt(); ok && f.N >= 1 {
			f.HasN = true
		}
	}
	switch f.T {
	case "hi":
		if f.V, ok = h.Get("v").AsInt(); !ok {
			return nil, errFrame
		}
		if f.MaxRecord, ok = h.Get("max_record").AsInt(); !ok {
			return nil, errFrame
		}
	case "ok", "end", "err":
		if !f.HasN {
			return nil, errFrame
		}
		switch f.T {
		case "ok":
			if s := h.Get("seq"); s != nil {
				if f.Seq, ok = s.AsInt(); !ok {
					return nil, errFrame
				}
				f.HasSeq = true
			}
			if g := h.Get("gen"); g != nil {
				if f.Gen, ok = g.AsInt(); !ok {
					return nil, errFrame
				}
				f.HasGen = true
			}
		case "end":
			if f.Head, ok = h.Get("head").AsInt(); !ok {
				return nil, errFrame
			}
			if f.More, ok = h.Get("more").AsBool(); !ok {
				return nil, errFrame
			}
			if f.Gen, ok = h.Get("gen").AsInt(); !ok {
				return nil, errFrame
			}
			f.HasGen = true
		case "err":
			if f.Code, ok = h.Get("code").AsString(); !ok {
				return nil, errFrame
			}
			if r := h.Get("retry"); r != nil {
				f.Retry, f.HasRetry = r.AsInt()
			}
		}
	case "rec":
		if !binaryFrame {
			return nil, errFrame
		}
		if f.Box, ok = h.Get("box").AsBinary(32); !ok {
			return nil, errFrame
		}
		if f.Seq, ok = h.Get("seq").AsInt(); !ok {
			return nil, errFrame
		}
		f.HasSeq = true
		if f.TS, ok = h.Get("ts").AsInt(); !ok {
			return nil, errFrame
		}
		f.Record = record
	case "gone":
		if f.Box, ok = h.Get("box").AsBinary(32); !ok {
			return nil, errFrame
		}
	}
	return f, nil
}
