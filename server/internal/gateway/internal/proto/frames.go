package proto

import (
	"encoding/binary"
	"strconv"
)

// The server writes its frames (draft, section "Server Frames") by hand:
// compact, in the member order of the draft, and with nothing but numbers,
// fixed words and base64url inside strings, so no escaping is needed.

// Hi is the greeting frame.
func Hi(version, maxRecord int, vapid string) []byte {
	b := []byte(`{"t":"hi","v":` + strconv.Itoa(version) + `,"max_record":` + strconv.Itoa(maxRecord))
	if vapid != "" {
		b = append(b, `,"vapid":"`+vapid+`"`...)
	}
	return append(b, '}')
}

// OK answers a request; seq and gen are written when gen is not 0.
func OK(n, seq, gen int64) []byte {
	b := []byte(`{"t":"ok","n":` + strconv.FormatInt(n, 10))
	if gen != 0 {
		b = append(b, `,"seq":`+strconv.FormatInt(seq, 10)+`,"gen":`+strconv.FormatInt(gen, 10)...)
	}
	return append(b, '}')
}

// End closes the answer to a get.
func End(n, head int64, more bool, gen int64) []byte {
	return []byte(`{"t":"end","n":` + strconv.FormatInt(n, 10) + `,"head":` + strconv.FormatInt(head, 10) +
		`,"more":` + strconv.FormatBool(more) + `,"gen":` + strconv.FormatInt(gen, 10) + `}`)
}

// Err answers a request with an error code; retry, in milliseconds, is
// written when it is greater than 0.
func Err(n int64, code string, retry int64) []byte {
	b := []byte(`{"t":"err","n":` + strconv.FormatInt(n, 10) + `,"code":"` + code + `"`)
	if retry > 0 {
		b = append(b, `,"retry":`+strconv.FormatInt(retry, 10)...)
	}
	return append(b, '}')
}

// Gone tells a subscriber that a box was deleted.
func Gone(box []byte) []byte {
	return []byte(`{"t":"gone","box":"` + EncodeB64u(box) + `"}`)
}

// Rec builds a binary rec frame; n is written when it is greater than 0.
func Rec(n int64, box []byte, seq, ts int64, record []byte) []byte {
	h := `{"t":"rec"`
	if n > 0 {
		h += `,"n":` + strconv.FormatInt(n, 10)
	}
	h += `,"box":"` + EncodeB64u(box) + `","seq":` + strconv.FormatInt(seq, 10) + `,"ts":` + strconv.FormatInt(ts, 10) + `}`
	out := make([]byte, 2, 2+len(h)+len(record))
	binary.BigEndian.PutUint16(out, uint16(len(h)))
	out = append(out, h...)
	return append(out, record...)
}
