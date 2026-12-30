"""Generate the Freesia protocol version 2 test vectors.

Independent implementation: hashlib BLAKE2b, a pure-Python HChaCha20 and the
IETF ChaCha20-Poly1305 AEAD from the `cryptography` package. No libsodium.

Writes vectors.json (the machine-readable file) and appendix.md (the text for
the Internet-Draft appendix).

Usage: python3 make_vectors.py VECTORS_JSON APPENDIX_MD
"""
import base64
import hashlib
import json
import struct
import sys

from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305

OUT_JSON = sys.argv[1]
OUT_MD = sys.argv[2]


def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


def blake2b(data: bytes, outlen: int, key: bytes = b"") -> bytes:
    return hashlib.blake2b(data, digest_size=outlen, key=key).digest()


def derive(secret: bytes, purpose: str) -> bytes:
    return blake2b(("freesia/v1/" + purpose).encode("ascii"), 32, key=secret)


# --- XChaCha20-Poly1305 (draft-irtf-cfrg-xchacha) -------------------------

def _rotl(v, c):
    return ((v << c) & 0xFFFFFFFF) | (v >> (32 - c))


def _qr(s, a, b, c, d):
    s[a] = (s[a] + s[b]) & 0xFFFFFFFF; s[d] ^= s[a]; s[d] = _rotl(s[d], 16)
    s[c] = (s[c] + s[d]) & 0xFFFFFFFF; s[b] ^= s[c]; s[b] = _rotl(s[b], 12)
    s[a] = (s[a] + s[b]) & 0xFFFFFFFF; s[d] ^= s[a]; s[d] = _rotl(s[d], 8)
    s[c] = (s[c] + s[d]) & 0xFFFFFFFF; s[b] ^= s[c]; s[b] = _rotl(s[b], 7)


def hchacha20(key: bytes, nonce16: bytes) -> bytes:
    consts = [0x61707865, 0x3320646E, 0x79622D32, 0x6B206574]
    s = consts + list(struct.unpack("<8I", key)) + list(struct.unpack("<4I", nonce16))
    for _ in range(10):
        _qr(s, 0, 4, 8, 12); _qr(s, 1, 5, 9, 13); _qr(s, 2, 6, 10, 14); _qr(s, 3, 7, 11, 15)
        _qr(s, 0, 5, 10, 15); _qr(s, 1, 6, 11, 12); _qr(s, 2, 7, 8, 13); _qr(s, 3, 4, 9, 14)
    return struct.pack("<8I", *(s[0:4] + s[12:16]))


def xchacha_seal(key: bytes, nonce24: bytes, ad: bytes, pt: bytes) -> bytes:
    sub = hchacha20(key, nonce24[:16])
    return ChaCha20Poly1305(sub).encrypt(b"\x00" * 4 + nonce24[16:], pt, ad)


def xchacha_open(key: bytes, nonce24: bytes, ad: bytes, ct: bytes) -> bytes:
    sub = hchacha20(key, nonce24[:16])
    return ChaCha20Poly1305(sub).decrypt(b"\x00" * 4 + nonce24[16:], ct, ad)


# Check HChaCha20 against draft-irtf-cfrg-xchacha-03, section 2.2.1.
_hk = bytes.fromhex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
_hn = bytes.fromhex("000000090000004a0000000031415927")
assert hchacha20(_hk, _hn).hex() == (
    "82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc")

# Check the AEAD against draft-irtf-cfrg-xchacha-03, appendix A.3.1.
_pt = bytes.fromhex(
    "4c616469657320616e642047656e746c656d656e206f662074686520636c6173"
    "73206f66202739393a204966204920636f756c64206f6666657220796f75206f"
    "6e6c79206f6e652074697020666f7220746865206675747572652c2073756e73"
    "637265656e20776f756c642062652069742e")
_ad = bytes.fromhex("50515253c0c1c2c3c4c5c6c7")
_k = bytes.fromhex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f")
_n = bytes.fromhex("404142434445464748494a4b4c4d4e4f5051525354555657")
_ct = xchacha_seal(_k, _n, _ad, _pt)
assert _ct[-16:].hex() == "c0875924c1c7987947deafd8780acf49", _ct[-16:].hex()
assert _ct[:16].hex() == "bd6d179d3e83d43b9576579493c0e939"


# --- Freesia --------------------------------------------------------------

def pad256(b: bytes) -> bytes:
    n = len(b) + 1
    total = ((n + 255) // 256) * 256
    return b + b"\x80" + b"\x00" * (total - n)


def unpad256(p: bytes) -> bytes:
    assert len(p) > 0 and len(p) % 256 == 0
    i = len(p) - 1
    while i >= 0 and p[i] == 0:
        i -= 1
    assert i >= 0
    assert p[i] == 0x80 and len(p) - i <= 256
    return p[:i]


def seal(secret: bytes, nonce: bytes, plaintext: bytes) -> bytes:
    box_id = derive(secret, "id")
    key = derive(secret, "key")
    ad = b"\x01" + box_id
    rec = b"\x01" + nonce + xchacha_seal(key, nonce, ad, plaintext)
    # round trip
    assert rec[0] == 1
    assert xchacha_open(key, rec[1:25], ad, rec[25:]) == plaintext
    return rec


def jdump(o) -> str:
    return json.dumps(o, separators=(",", ":"), ensure_ascii=False)


def box_values(secret: bytes) -> dict:
    token = derive(secret, "token")
    return {
        "box_id": derive(secret, "id").hex(),
        "token": token.hex(),
        "key": derive(secret, "key").hex(),
        "token_hash": blake2b(token, 32).hex(),
    }


MASTER = bytes(range(0x00, 0x40))
CHAT = bytes(range(0x40, 0x60))
CHAT2 = bytes(range(0xA0, 0xC0))
GROUP = bytes(range(0x60, 0x80))
OWNER = bytes(range(0x80, 0xA0))
NONCE = bytes(range(0xC0, 0xD8))
MSG_ID = bytes(range(0x10, 0x20))
FROM_A = bytes(range(0x20, 0x30))
FROM_B = bytes(range(0xD0, 0xE0))
FILE_ID = bytes(range(0x30, 0x40))
ME_GROUP = bytes(range(0xE0, 0xF0))
ME_CAROL = bytes(range(0xF0, 0x100))
TS = 1764750000000
SERVER = "wss://example.org/cNzjtF0QzwQ3n6k7Yb2xVq8WdR"

V = {
    "description": "Test vectors for the Freesia protocol, version 2 "
                   "(draft-buzanov-freesia, appendix A). Byte strings are "
                   "lowercase hex. JSON texts are given as strings and are "
                   "exactly the bytes that were encrypted (UTF-8).",
    "protocol_version": 2,
}

# A.1 derivation -----------------------------------------------------------
files_secret = derive(CHAT, "files")
group_files_secret = derive(GROUP, "files")
owner_token = derive(OWNER, "token")
V["derivation"] = [
    {"name": "master secret", "secret": MASTER.hex(), **box_values(MASTER)},
    {"name": "direct chat secret", "secret": CHAT.hex(), **box_values(CHAT),
     "files_secret": files_secret.hex(), "replaces": derive(CHAT, "replaces").hex()},
    {"name": "direct chat files box", "secret": files_secret.hex(), **box_values(files_secret)},
    {"name": "group secret", "secret": GROUP.hex(), **box_values(GROUP),
     "files_secret": group_files_secret.hex()},
    {"name": "owner secret", "secret": OWNER.hex(), "owner_token": owner_token.hex(),
     "owner_token_hash": blake2b(owner_token, 32).hex()},
]

# A.2 padding --------------------------------------------------------------
pads = []
for n in (0, 5, 255, 256):
    data = bytes([0x61]) * n
    p = pad256(data)
    assert unpad256(p) == data
    pads.append({"input_length": n, "input": data.hex(), "padded_length": len(p),
                 "padded": p.hex()})
V["padding"] = pads

# A.3 direct chat text message --------------------------------------------
msg_text = jdump({"id": b64u(MSG_ID), "ts": TS, "from": b64u(FROM_A),
                  "type": "text", "text": "Hello"})
rec_text = seal(CHAT, NONCE, pad256(msg_text.encode()))
assert len(rec_text) == 297

# A.4 reply, quote and reaction --------------------------------------------
REPLY_TEXT = "Hi! Dinner at 7. Shall I buy bread?"
msg_reply = jdump({"id": b64u(bytes(range(0x90, 0xA0))), "ts": TS + 60000,
                   "from": b64u(FROM_B), "type": "reply", "text": REPLY_TEXT,
                   "original": {"from": b64u(FROM_A), "ts": TS, "text": "Hello"}})
msg_quote = jdump({"id": b64u(bytes(range(0xA0, 0xB0))), "ts": TS + 120000,
                   "from": b64u(FROM_A), "type": "quote", "text": "Yes, please",
                   "original": {"from": b64u(FROM_B), "ts": TS + 60000, "text": REPLY_TEXT},
                   "fragment": "Shall I buy bread?"})
msg_reaction = jdump({"id": b64u(bytes(range(0xB0, 0xC0))), "ts": TS + 180000,
                      "from": b64u(FROM_B), "type": "reaction", "quiet": True,
                      "text": "\U0001F44D", "on": True,
                      "original": {"from": b64u(FROM_A), "ts": TS + 120000,
                                   "text": "Yes, please"}})
rec_reaction = seal(CHAT, NONCE, pad256(msg_reaction.encode()))
# A.5 file part and placeholder -------------------------------------------
file_data = b"Freesia test file\n"
part = FILE_ID + struct.pack(">I", 0) + file_data
rec_part = seal(files_secret, NONCE, part)
rec_placeholder = seal(files_secret, NONCE, b"")
assert len(rec_placeholder) == 41
file_hash = blake2b(file_data, 32)
msg_file = jdump({"id": b64u(bytes(range(0x50, 0x60))), "ts": TS, "from": b64u(FROM_A),
                  "type": "file", "file": b64u(FILE_ID), "name": "test.txt",
                  "mime": "text/plain", "size": len(file_data), "first": 2, "last": 2,
                  "skip": [], "hash": b64u(file_hash)})

# A.4 continued: valid and invalid messages and a history -----------------
_ids = iter(range(1, 256))


def _msg(type_, text="Hi", frm=FROM_B, ts=TS + 240000, **members):
    # every message has an id of its own, so none is dropped as a duplicate
    head = {"id": b64u(bytes([next(_ids)]) * 16), "ts": ts, "from": b64u(frm), "type": type_}
    if type_ == "reaction":
        head["quiet"] = True
    if text is not None:
        head["text"] = text
    return {**head, **members}


_who = {"from": b64u(FROM_A), "ts": TS}
_hello = {**_who, "text": "Hello"}
_photo = {**_who, "name": "a.txt", "size": 1}
UP, HEART = "\U0001F44D", "\u2764\ufe0f"
_no_quiet = _msg("reaction", UP, on=True, original=_hello)
del _no_quiet["quiet"]

# What follows as a history: reactions of two senders, a stored copy of the
# original, an emoji taken back and an original that is not there.
_h = {"id": b64u(MSG_ID), "ts": TS, "from": b64u(FROM_A), "type": "text", "text": "Hello"}
_file = json.loads(msg_file)
_file_copy = {"from": _file["from"], "ts": _file["ts"], "name": _file["name"], "size": _file["size"]}
history = [
    _h,                                                        # 1
    _file,                                                     # 2
    _msg("reaction", UP, on=True, original=_hello),            # 3
    _msg("reaction", HEART, on=True, original=_hello),         # 4
    _msg("text", "Hello", frm=FROM_A, ts=TS),                  # 5, a copy of 1
    _msg("reaction", UP, on=False, original=_hello),           # 6
    _msg("reaction", UP, frm=FROM_A, on=True, original=_hello),  # 7
    _msg("reaction", UP, on=True, original=_file_copy),        # 8
    _msg("reaction", UP, on=True, original={**_who, "text": "Not here"}),  # 9
]
V["replies"] = {
    "reply": msg_reply, "quote": msg_quote, "reaction": msg_reaction,
    "valid": [{"json": jdump(m), "reason": why} for m, why in (
        (_msg("reply", original=_photo), "a reply to a file"),
        (_msg("reply", original={**_photo, "size": 0}), "a reply to an empty file"),
        (_msg("reply", original={**_hello, "later": 1}), "an unknown member in original"),
        (_msg("quote", original={**_who, "text": "ha ha"}, fragment="ha"),
         "a fragment that occurs twice"),
        (_msg("reaction", UP, on=False, original=_photo), "a reaction to a file, taken back"),
        (_msg("reaction", UP * 16, on=True, original=_hello), "a reaction of 64 bytes"),
        (_msg("reaction", "ok", on=True, original=_hello), "a reaction that is no emoji"),
        (_no_quiet, "a reaction without quiet"),
    )],
    "invalid": [{"json": jdump(m), "reason": why} for m, why in (
        (_msg("reply"), "no original"),
        (_msg("reply", original="Hello"), "original is not an object"),
        (_msg("reply", None, original=_hello), "no text"),
        (_msg("reply", original={"ts": TS, "text": "Hello"}), "original has no from"),
        (_msg("reply", original={**_hello, "from": b64u(FROM_A[:15])}),
         "original has a from of 15 bytes"),
        (_msg("reply", original={"from": b64u(FROM_A), "text": "Hello"}), "original has no ts"),
        (_msg("reply", original=_who), "original has neither text nor name and size"),
        (_msg("reply", original={**_who, "text": 1}), "original has a text that is no string"),
        (_msg("reply", original={**_who, "name": "a.txt"}), "original has a name but no size"),
        (_msg("reply", original={**_who, "size": 1}), "original has a size but no name"),
        (_msg("reply", original={**_photo, "text": "Hello"}),
         "original has text as well as name and size"),
        (_msg("reply", original={**_hello, "name": "a.txt"}), "original has text and a name"),
        (_msg("quote", original=_hello), "no fragment"),
        (_msg("quote", original=_hello, fragment=""), "fragment is empty"),
        (_msg("quote", original=_hello, fragment="hello"),
         "fragment does not occur in the original's text"),
        (_msg("quote", original=_photo, fragment="a"), "a quote of a file"),
        (_msg("reaction", "", on=True, original=_hello), "a reaction with empty text"),
        (_msg("reaction", UP * 17, on=True, original=_hello), "a reaction of 68 bytes"),
        (_msg("reaction", UP, original=_hello), "a reaction without on"),
        (_msg("reaction", UP, on=1, original=_hello), "a reaction whose on is no boolean"),
    )],
    "history": [jdump(m) for m in history],
    # seq: the message the emoji is on, null if it is not in the history
    "standing": [
        {"seq": 1, "from": b64u(FROM_B), "text": HEART},
        {"seq": 1, "from": b64u(FROM_A), "text": UP},
        {"seq": 2, "from": b64u(FROM_B), "text": UP},
        {"seq": None, "from": b64u(FROM_B), "text": UP},
    ],
}

# A.6 account blob ---------------------------------------------------------
SELF = bytes(range(0xff, 0xdf, -1))
assert len(SELF) == 32 and SELF[0] == 0xff and SELF[-1] == 0xe0
# Generations of the three messages boxes; Bob's matches the ok and end figures.
GEN_BOB, GEN_CAROL, GEN_FAMILY = 2849461975335147, 6620190587113390, 1348573926104471
blob = jdump({"v": 1, "rev": 1, "name": "Alice", "invite": "K7M2Q-9XWTR-4HD8N-PB3VF",
              "chats": [{"secret": b64u(CHAT), "server": SERVER, "me": b64u(FROM_A),
                         "title": "Bob", "kind": "direct", "via": "scan", "created": TS,
                         "gen": GEN_BOB},
                        {"secret": b64u(CHAT2), "server": SERVER, "me": b64u(ME_CAROL),
                         "title": "Carol", "kind": "direct", "via": "text", "created": TS,
                         "gen": GEN_CAROL},
                        {"secret": b64u(GROUP), "server": SERVER, "me": b64u(ME_GROUP),
                         "title": "Family", "kind": "group", "created": TS,
                         "gen": GEN_FAMILY, "owner": b64u(OWNER), "self": b64u(SELF)}]})
rec_blob = seal(MASTER, NONCE, pad256(blob.encode()))

# A.7 group message with authorship tags -----------------------------------
group_box_id = derive(GROUP, "id")
auth_purpose = "auth/" + b64u(group_box_id)
msg_group = jdump({"id": b64u(bytes(range(0x60, 0x70))), "ts": TS, "from": b64u(ME_GROUP),
                   "type": "text", "text": "Hello, group"})
tag_purpose = "tag/" + b64u(ME_GROUP)
tags = []
auth = {}
for name, s in (("Bob (direct chat secret 40..5f)", CHAT),
                ("Carol (direct chat secret a0..bf)", CHAT2),
                ("self (self secret ff..e0)", SELF)):
    ak = derive(s, auth_purpose)
    tid = derive(ak, tag_purpose)[:8]
    tag = blake2b(msg_group.encode(), 16, key=ak)
    tags.append({"name": name, "secret": s.hex(), "auth_key": ak.hex(),
                 "tag_id": tid.hex(), "tag_id_b64u": b64u(tid),
                 "tag": tag.hex(), "tag_b64u": b64u(tag)})
    auth[b64u(tid)] = b64u(tag)
wrapper = jdump({"msg": msg_group, "auth": auth})
rec_group = seal(GROUP, NONCE, pad256(wrapper.encode()))

V["records"] = [
    {"name": "direct chat text message", "secret": CHAT.hex(), "nonce": NONCE.hex(),
     "json": msg_text, "plaintext": pad256(msg_text.encode()).hex(),
     "record_length": len(rec_text), "record": rec_text.hex()},
    {"name": "file part 0 in the direct chat files box", "secret": files_secret.hex(),
     "nonce": NONCE.hex(), "file_id": FILE_ID.hex(), "part": 0, "data": file_data.hex(),
     "plaintext": part.hex(), "record_length": len(rec_part), "record": rec_part.hex()},
    {"name": "placeholder record in the direct chat files box", "secret": files_secret.hex(),
     "nonce": NONCE.hex(), "plaintext": "", "record_length": len(rec_placeholder),
     "record": rec_placeholder.hex()},
    {"name": "account blob", "secret": MASTER.hex(), "nonce": NONCE.hex(), "json": blob,
     "plaintext": pad256(blob.encode()).hex(), "record_length": len(rec_blob),
     "record": rec_blob.hex()},
    {"name": "group text message with authorship tags", "secret": GROUP.hex(),
     "nonce": NONCE.hex(), "json": wrapper, "plaintext": pad256(wrapper.encode()).hex(),
     "record_length": len(rec_group), "record": rec_group.hex()},
    {"name": "direct chat reaction", "secret": CHAT.hex(), "nonce": NONCE.hex(),
     "json": msg_reaction, "plaintext": pad256(msg_reaction.encode()).hex(),
     "record_length": len(rec_reaction), "record": rec_reaction.hex()},
]
V["file_message"] = {"json": msg_file, "data": file_data.hex(), "hash": file_hash.hex()}
V["authorship"] = {"group_box_id": group_box_id.hex(), "purpose": auth_purpose,
                   "tag_purpose": tag_purpose, "msg": msg_group, "tags": tags}

# A.8 binary frame ---------------------------------------------------------
chat_v = box_values(CHAT)
header = jdump({"t": "put", "v": 1, "n": 1, "box": b64u(bytes.fromhex(chat_v["box_id"])),
                "token": b64u(bytes.fromhex(chat_v["token"]))})
hb = header.encode()
frame = struct.pack(">H", len(hb)) + hb + rec_text
V["frames"] = [{"name": "first request: put of the direct chat text message", "header": header,
                "header_length": len(hb), "record": rec_text.hex(), "frame": frame.hex()}]

# A.9 invite code ----------------------------------------------------------
ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def normalize_code(s: str):
    out = []
    for ch in s:
        if ch in "-\x20\t\r\n":
            continue
        if "a" <= ch <= "z":
            ch = chr(ord(ch) - 32)
        ch = {"O": "0", "I": "1", "L": "1"}.get(ch, ch)
        out.append(ch)
    c = "".join(out)
    if len(c) != 20 or any(ch not in ALPHABET for ch in c):
        return None
    return c


codes = []
for entered, expect in (("k7m2q 9xwtr-4hd8n-pb3vf", "K7M2Q9XWTR4HD8NPB3VF"),
                        ("ko1i0-9xwtl-4hd8n-pb3vf", "K01109XWT14HD8NPB3VF")):
    canon = normalize_code(entered)
    assert canon == expect, canon
    codes.append({"entered": entered, "normalized": canon,
                  "code_hash": blake2b(canon.encode("ascii"), 32).hex()})
for bad in ("K7M2Q-9XWTR-4HD8N-PB3V", "K7M2Q-9XWTR-4HD8N-PB3VU", "K7M2Q\u00a09XWTR4HD8NPB3VF"):
    assert normalize_code(bad) is None
V["invite_codes"] = codes

# invalid inputs that every reader rejects
bad_pads = [
    ("length 257, not a multiple of 256 (sodium_unpad alone accepts it)", b"a" * 256 + b"\x80"),
    ("no 0x80 byte", b"\x00" * 256),
    ("the 0x80 byte is not within the last 256 bytes", b"\x80" + b"\x00" * 511),
    ("the last non-zero byte is not 0x80", b"a" * 255 + b"\x01"),
]
for _, b in bad_pads:
    try:
        unpad256(b)
        raise SystemExit("accepted bad padding")
    except AssertionError:
        pass
V["padding_invalid"] = [{"reason": r, "padded": b.hex()} for r, b in bad_pads]
good16 = b64u(FROM_A)
V["base64url_invalid"] = {
    "field_length": 16, "valid": good16, "valid_bytes": FROM_A.hex(),
    "invalid": [
        {"value": good16 + "==", "reason": "padding"},
        {"value": good16[:-1] + "x", "reason": "non-zero unused bits"},
        {"value": good16[:19] + "+" + good16[20:], "reason": "'+' is not in the alphabet"},
        {"value": good16[:16] + " " + good16[16:], "reason": "white space"},
        {"value": good16[:-1], "reason": "impossible length"},
        {"value": good16[:-2], "reason": "15 bytes instead of 16"},
    ]}

with open(OUT_JSON, "w", encoding="utf-8") as f:
    json.dump(V, f, indent=2, ensure_ascii=False)
    f.write("\n")


# --- appendix text --------------------------------------------------------

def hexblock(h: str, width: int = 64) -> str:
    return "\n".join(h[i:i + width] for i in range(0, len(h), width))


def fig(lines) -> str:
    return "~~~\n" + "\n".join(lines) + "\n~~~\n"


def kv(label, h):
    pad = " " * 2
    if len(h) <= 64:
        return [f"{label}:", pad + h]
    return [f"{label}:"] + [pad + l for l in hexblock(h).split("\n")]


def jsonblock(s: str, width: int = 66):
    # JSON text broken for display only; the vector is the unbroken string.
    return [s[i:i + width] for i in range(0, len(s), width)]


md = []
md.append("""All byte strings are in hexadecimal. A run of consecutive byte values
is written with two dots: 40..5f is the 32 bytes 0x40, 0x41, ..., 0x5f,
and ff..e0 the 32 bytes 0xff, 0xfe, ..., 0xe0. A JSON text is shown
wrapped at 66 characters and indented; the vector is the same text
without the line breaks and the indentation, encoded in UTF-8. Inputs
that the prose of a section does not name are those shown in its JSON
texts. The machine-readable
copy of these vectors, with every intermediate value, is the file
test-vectors.json published with this document.

The JSON texts are serialised as {{json}} recommends: no white space
between tokens, members in the order of this document's tables, and
only the escapes that JSON requires.

The vectors use fixed values where the protocol requires random ones,
including the nonce. An implementation MUST use fresh random values.
""")

md.append("## Derived Values {#vec-derive}\n")
for d in V["derivation"][:4]:
    lines = kv("secret", d["secret"]) + kv("box_id", d["box_id"]) + kv("token", d["token"]) \
        + kv("key", d["key"]) + kv("token hash", d["token_hash"])
    if "files_secret" in d:
        lines += kv('derive(secret, "files")', d["files_secret"])
    if "replaces" in d:
        lines += kv('derive(secret, "replaces")', d["replaces"])
    md.append(f"{d['name'].capitalize()}:\n\n" + fig(lines))
o = V["derivation"][4]
md.append("Owner secret:\n\n" + fig(kv("owner secret", o["secret"]) + kv("owner token", o["owner_token"])
                                    + kv("owner token hash", o["owner_token_hash"])))

md.append("## Padding {#vec-pad}\n")
for p in V["padding"]:
    md.append(f"Input of {p['input_length']} bytes 0x61: the padded text is "
              f"{p['padded_length']} bytes, the input followed by 0x80 and "
              f"{p['padded_length'] - p['input_length'] - 1} zero bytes.\n")

recs = V["records"]
md.append("## Direct Chat Message {#vec-text}\n")
md.append("Direct chat secret 40..5f, nonce c0..d7.\n\n" + fig(["message JSON:"] + ["  " + l for l in jsonblock(recs[0]["json"])]
          + kv(f"record ({recs[0]['record_length']} bytes)", recs[0]["record"])))

md.append("## Reply, Quote and Reaction {#vec-replies}\n")
md.append("Bob, whose `me` in the direct chat above is d0..df, replies to Alice's\nmessage, Alice quotes a part of his reply, and Bob puts U+1F44D on her\nquote.\n\n"
          + fig(["reply JSON:"] + ["  " + l for l in jsonblock(msg_reply)]
                + ["quote JSON:"] + ["  " + l for l in jsonblock(msg_quote)]
                + ["reaction JSON:"] + ["  " + l for l in jsonblock(msg_reaction)]
                + kv(f"reaction record, nonce c0..d7 ({recs[5]['record_length']} bytes)", recs[5]["record"])))
md.append("The member `replies` of test-vectors.json also lists, under `valid` and\n`invalid`, messages of these types that a reader accepts or treats as\ninvalid, each with the reason. Its `history` holds the messages of a\ndirect chat in order of `seq`, from 1, and `standing` the reactions\nthat stand after them, each with the `seq` of its original, or null if\nthe original is not there.\n")

md.append("## File Part and Placeholder {#vec-file}\n")
md.append("The files box of the direct chat above, nonce c0..d7. The file is the 17\nbytes of the text \"Freesia test file\" followed by a line feed, 18 bytes\nin total.\n\n"
          + fig(kv("file_id", FILE_ID.hex()) + kv("data", file_data.hex()) + kv("file hash", file_hash.hex())
                + kv(f"part 0 record ({recs[1]['record_length']} bytes)", recs[1]["record"])
                + kv(f"placeholder record ({recs[2]['record_length']} bytes)", recs[2]["record"])))
md.append("A file message for this file, written to the messages box after the\npart was stored with seq 2:\n\n"
          + fig(["message JSON:"] + ["  " + l for l in jsonblock(msg_file)]))

md.append("## Account Blob {#vec-blob}\n")
md.append("Master secret 00..3f, nonce c0..d7. Alice's first blob (`rev` 1) lists\nher direct chats with Bob (secret 40..5f, her `me` 20..2f) and Carol\n(secret a0..bf, her `me` f0..ff), and the group Family (secret 60..7f,\nher `me` e0..ef, her `self` ff..e0, the 32 bytes from ff down to e0),\nwhich she created with the owner secret 80..9f.\n\n" + fig(["blob JSON:"] + ["  " + l for l in jsonblock(blob)]
          + kv(f"record ({recs[3]['record_length']} bytes)", recs[3]["record"])))

md.append("## Group Message and Authorship Tags {#vec-auth}\n")
a = V["authorship"]
lines = kv("group messages box_id", a["group_box_id"]) + ["auth_key purpose:", "  " + a["purpose"], "tag_id purpose:", "  " + a["tag_purpose"]]
lines += ["message JSON (msg):"] + ["  " + l for l in jsonblock(a["msg"])]
for t in a["tags"]:
    lines += ["", t["name"] + ":"] + kv("auth_key", t["auth_key"]) + kv("tag_id", t["tag_id"]) + kv("tag", t["tag"])
md.append("Alice writes to the group Family (group secret 60..7f) with her `me`\ne0..ef. Her contacts are Bob (direct chat secret 40..5f) and Carol\n(a0..bf); her `self` for the group is ff..e0. The tags appear in\n`auth` in the order shown.\n\n" + fig(lines))
md.append("The record, nonce c0..d7:\n\n" + fig(["record plaintext JSON:"] + ["  " + l for l in jsonblock(recs[4]["json"])]
          + kv(f"record ({recs[4]['record_length']} bytes)", recs[4]["record"])))

md.append("## Binary Frame {#vec-frame}\n")
fr = V["frames"][0]
md.append("The first request of a connection, from a client that implements\nversion 1: a put of the direct chat message\nrecord from {{vec-text}} to a messages box that exists.\n\n" + fig(["header JSON:"] + ["  " + l for l in jsonblock(fr["header"])]
          + [f"header length: {fr['header_length']}"] + kv("frame", fr["frame"])))

md.append("## Invite Code {#vec-invite}\n")
for ic in V["invite_codes"]:
    md.append(fig([f"entered:    \"{ic['entered']}\"", f"normalized: \"{ic['normalized']}\""] + kv("code hash", ic["code_hash"])))

md.append("## Invalid Inputs {#vec-invalid}\n")
md.append("A reader rejects each of these padded texts ({{padding}}):\n")
for b in V["padding_invalid"]:
    md.append(f"* {b['reason'][0].upper() + b['reason'][1:]}.")
md.append("")
bi = V["base64url_invalid"]
md.append(f"A reader expecting 16 bytes accepts \"{bi['valid']}\" and rejects each\nof these values ({{{{json}}}}):\n")
md.append(fig([f"\"{x['value']}\"" + " " * max(1, 28 - len(x['value'])) + x["reason"] for x in bi["invalid"]]))

with open(OUT_MD, "w", encoding="utf-8") as f:
    f.write("\n".join(md))

print("ok", len(rec_text), len(rec_part), len(rec_placeholder), len(rec_blob), len(rec_group), len(rec_reaction), len(frame))
