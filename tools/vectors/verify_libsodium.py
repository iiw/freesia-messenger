"""Check vectors.json against native libsodium through ctypes.

Usage: python3 verify_libsodium.py VECTORS_JSON
The library is found by name; set LIBSODIUM to its path to override.
"""
import ctypes
import ctypes.util
import json
import os
import sys

lib = ctypes.CDLL(os.environ.get("LIBSODIUM")
                  or ctypes.util.find_library("sodium")
                  or "/opt/homebrew/lib/libsodium.dylib")
assert lib.sodium_init() >= 0
lib.sodium_version_string.restype = ctypes.c_char_p
ver = lib.sodium_version_string().decode()

V = json.load(open(sys.argv[1], encoding="utf-8"))
H = bytes.fromhex


def gh(data: bytes, outlen: int, key: bytes = b"") -> bytes:
    out = ctypes.create_string_buffer(outlen)
    rc = lib.crypto_generichash(out, ctypes.c_size_t(outlen), data, ctypes.c_ulonglong(len(data)),
                                key if key else None, ctypes.c_size_t(len(key)))
    assert rc == 0
    return out.raw


def derive(s: bytes, purpose: str) -> bytes:
    return gh(("freesia/v1/" + purpose).encode(), 32, s)


def seal(key, nonce, ad, pt):
    out = ctypes.create_string_buffer(len(pt) + 16)
    outlen = ctypes.c_ulonglong(0)
    rc = lib.crypto_aead_xchacha20poly1305_ietf_encrypt(
        out, ctypes.byref(outlen), pt, ctypes.c_ulonglong(len(pt)), ad, ctypes.c_ulonglong(len(ad)),
        None, nonce, key)
    assert rc == 0
    return out.raw[:outlen.value]


def open_(key, nonce, ad, ct):
    out = ctypes.create_string_buffer(max(len(ct) - 16, 1))
    outlen = ctypes.c_ulonglong(0)
    rc = lib.crypto_aead_xchacha20poly1305_ietf_decrypt(
        out, ctypes.byref(outlen), None, ct, ctypes.c_ulonglong(len(ct)), ad, ctypes.c_ulonglong(len(ad)),
        nonce, key)
    return None if rc != 0 else out.raw[:outlen.value]


def pad(b: bytes) -> bytes:
    maxlen = len(b) + 256
    buf = ctypes.create_string_buffer(b, maxlen)
    plen = ctypes.c_size_t(0)
    assert lib.sodium_pad(ctypes.byref(plen), buf, ctypes.c_size_t(len(b)), ctypes.c_size_t(256),
                          ctypes.c_size_t(maxlen)) == 0
    return buf.raw[:plen.value]


n = 0
for d in V["derivation"]:
    s = H(d["secret"])
    if "box_id" in d:
        assert derive(s, "id").hex() == d["box_id"]; n += 1
        assert derive(s, "token").hex() == d["token"]; n += 1
        assert derive(s, "key").hex() == d["key"]; n += 1
        assert gh(derive(s, "token"), 32).hex() == d["token_hash"]; n += 1
    if "files_secret" in d:
        assert derive(s, "files").hex() == d["files_secret"]; n += 1
    if "replaces" in d:
        assert derive(s, "replaces").hex() == d["replaces"]; n += 1
    if "owner_token" in d:
        assert derive(s, "token").hex() == d["owner_token"]; n += 1
        assert gh(H(d["owner_token"]), 32).hex() == d["owner_token_hash"]; n += 1

for p in V["padding"]:
    assert pad(H(p["input"])).hex() == p["padded"]; n += 1

for r in V["records"]:
    s = H(r["secret"])
    box_id, key = derive(s, "id"), derive(s, "key")
    ad = b"\x01" + box_id
    nonce = H(r["nonce"])
    pt = H(r["plaintext"])
    if "json" in r:
        assert pad(r["json"].encode()) == pt; n += 1
    rec = b"\x01" + nonce + seal(key, nonce, ad, pt)
    assert rec.hex() == r["record"], r["name"]; n += 1
    assert len(rec) == r["record_length"]
    assert open_(key, nonce, ad, rec[25:]) == pt; n += 1
    bad = bytearray(rec); bad[-1] ^= 1
    assert open_(key, nonce, ad, bytes(bad[25:])) is None; n += 1
    other = b"\x01" + derive(b"\xff" * 32, "id")
    assert open_(key, nonce, other, rec[25:]) is None; n += 1

fm = V["file_message"]
assert gh(H(fm["data"]), 32).hex() == fm["hash"]; n += 1

a = V["authorship"]
assert a["purpose"] == "auth/" + __import__("base64").urlsafe_b64encode(H(a["group_box_id"])).rstrip(b"=").decode()
for t in a["tags"]:
    ak = derive(H(t["secret"]), a["purpose"])
    assert ak.hex() == t["auth_key"]; n += 1
    sender = __import__("json").loads(a["msg"])["from"]
    assert derive(ak, "tag/" + sender)[:8].hex() == t["tag_id"]; n += 1
    assert gh(a["msg"].encode(), 16, ak).hex() == t["tag"]; n += 1

def unpad_ok(b: bytes) -> bool:
    n = ctypes.c_size_t(0)
    rc = lib.sodium_unpad(ctypes.byref(n), b, ctypes.c_size_t(len(b)), ctypes.c_size_t(256))
    return rc == 0 and len(b) % 256 == 0


def b64_16(v: str):
    out = ctypes.create_string_buffer(64); outlen = ctypes.c_size_t(0)
    rc = lib.sodium_base642bin(out, ctypes.c_size_t(64), v.encode(), ctypes.c_size_t(len(v)), None,
                               ctypes.byref(outlen), None, 7)
    return out.raw[:16] if rc == 0 and outlen.value == 16 else None


for pv in V["padding_invalid"]:
    assert not unpad_ok(H(pv["padded"])), pv["reason"]; n += 1
for pv in V["padding"]:
    assert unpad_ok(H(pv["padded"])); n += 1
bi = V["base64url_invalid"]
assert b64_16(bi["valid"]).hex() == bi["valid_bytes"]; n += 1
for x in bi["invalid"]:
    assert b64_16(x["value"]) is None, x["reason"]; n += 1

for ic in V["invite_codes"]:
    assert gh(ic["normalized"].encode(), 32).hex() == ic["code_hash"]; n += 1

print(f"libsodium {ver}: {n} checks passed")
