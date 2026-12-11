"""Put the generated appendix into the draft, or check that it is there.

Usage: python3 sync_draft.py check|write APPENDIX_MD DRAFT_MD

The draft holds the appendix between the lines
<!-- BEGIN GENERATED VECTORS --> and <!-- END GENERATED VECTORS -->.
"""
import sys

BEGIN = "<!-- BEGIN GENERATED VECTORS -->\n"
END = "<!-- END GENERATED VECTORS -->"

if len(sys.argv) != 4 or sys.argv[1] not in ("check", "write"):
    sys.exit("usage: sync_draft.py check|write APPENDIX_MD DRAFT_MD")
mode, appendix_path, draft_path = sys.argv[1:]

with open(appendix_path, encoding="utf-8") as f:
    appendix = f.read()
with open(draft_path, encoding="utf-8") as f:
    draft = f.read()
start = draft.index(BEGIN) + len(BEGIN)
end = draft.index(END, start)

if mode == "check":
    if draft[start:end] != appendix:
        sys.exit("appendix: the draft differs from the generated text")
    print("appendix: same as in the draft")
else:
    with open(draft_path, "w", encoding="utf-8") as f:
        f.write(draft[:start] + appendix + draft[end:])
    print("appendix: written into the draft")
