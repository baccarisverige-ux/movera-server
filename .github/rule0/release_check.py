#!/usr/bin/env python3
"""Release order check (owner 2026-12-15, Rules repo RELEASE-ORDER.md).

A pull request fails unless:
  1. its description has the three "Release order" boxes, each ticked [x]:
       - Base is main ...
       - Contract first ...
       - Owner's typed yes ...
  2. CLAUDE.md at the repo root holds the RELEASE ORDER block, unchanged:
     the text between the two marker lines must have the sha256 below.

The block's master is release-order/BLOCK.md in the Rules repo. To change
it: change the master, raise the version in the marker (v1 -> v2), put the
new sha256 in BLOCK_SHA256 here, and copy CLAUDE.md and this file to all 5
code repos (contracts, server, admin, driver, rider). The same file is in
all 5. Plain Python 3, no dependencies, no network.

Usage
  RULE0_BODY="$body" python3 .github/rule0/release_check.py   (CI: env var)
  python3 .github/rule0/release_check.py body.md              (local: a file)
  python3 .github/rule0/release_check.py - < body.md          (local: stdin)
  python3 .github/rule0/release_check.py --block-sha FILE     (print a block's sha256)

Exit 0 = pass, 1 = fail.
"""
import hashlib
import os
import re
import sys

BLOCK_VERSION = "v1"
BLOCK_SHA256 = "72511bd75d05efa00985ae214ac6395888f917f385d7bf9d51f56241b0c8d6b5"

START = re.compile(r"^<!--\s*RELEASE-ORDER:START\s+(v\d+)\s*-->$")
END = re.compile(r"^<!--\s*RELEASE-ORDER:END\s*-->$")
BOX = re.compile(r"^\s{0,3}[-*]\s+\[( |x|X)\]\s+(.*)$")

# (name shown in errors, how the box text must begin)
BOXES = [
    ("Base is main", "base is main"),
    ("Contract first", "contract first"),
    ("Owner's typed yes", "owner's typed yes"),
]


def _norm(text):
    text = re.sub(r"[*_`]", "", text).replace("’", "'")
    return re.sub(r"\s+", " ", text).strip().lower()


def check_boxes(body):
    """Return a list of error strings for the three boxes (empty = pass)."""
    body = re.sub(r"<!--.*?-->", "", body or "", flags=re.DOTALL)
    found = {}
    in_fence = False
    for line in body.replace("\r\n", "\n").split("\n"):
        if line.strip().startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        m = BOX.match(line)
        if not m:
            continue
        text = _norm(m.group(2))
        for name, start in BOXES:
            if text.startswith(start):
                ticked = m.group(1) in ("x", "X")
                found[name] = found.get(name, False) or ticked
    errors = []
    for name, _ in BOXES:
        if name not in found:
            errors.append('release order: the box "%s ..." is missing from the '
                          'PR description (copy it from the PR template)' % name)
        elif not found[name]:
            errors.append('release order: the box "%s ..." is not ticked [x]' % name)
    return errors


def block_of(text):
    """Return (version, block text) between the marker lines, or (None, None)."""
    lines = (text or "").replace("\r\n", "\n").split("\n")
    start = version = None
    for i, line in enumerate(lines):
        m = START.match(line.strip())
        if m and start is None:
            start, version = i, m.group(1)
            continue
        if start is not None and END.match(line.strip()):
            inner = [l.rstrip() for l in lines[start + 1:i]]
            return version, "\n".join(inner).strip("\n")
    return None, None


def block_sha(text):
    version, block = block_of(text)
    if block is None:
        return None, None
    return version, hashlib.sha256(block.encode("utf-8")).hexdigest()


def check_claude(text):
    """Return a list of error strings for CLAUDE.md (empty = pass)."""
    if text is None:
        return ["release order: CLAUDE.md is missing at the repo root"]
    version, sha = block_sha(text)
    if sha is None:
        return ["release order: CLAUDE.md has no RELEASE ORDER block (the two "
                "marker lines RELEASE-ORDER:START / RELEASE-ORDER:END)"]
    if version != BLOCK_VERSION or sha != BLOCK_SHA256:
        return ["release order: the RELEASE ORDER block in CLAUDE.md differs "
                "from the master (Rules repo release-order/BLOCK.md, %s). "
                "Copy the block again, byte for byte." % BLOCK_VERSION]
    return []


def escape_command_text(text):
    """Escape text for a GitHub "::error::" line: % -> %25, CR -> %0D, LF -> %0A."""
    return text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def _read(path):
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except OSError:
        return None


def main(argv):
    if len(argv) == 3 and argv[1] == "--block-sha":
        version, sha = block_sha(_read(argv[2]) or "")
        print("%s %s" % (version, sha))
        return 0 if sha else 1
    if len(argv) > 1:
        body = sys.stdin.read() if argv[1] == "-" else (_read(argv[1]) or "")
    else:
        body = os.environ.get("RULE0_BODY", "")
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    errors = check_boxes(body) + check_claude(_read(os.path.join(root, "CLAUDE.md")))
    in_ci = bool(os.environ.get("GITHUB_ACTIONS"))
    for e in errors:
        print(("::error::" + escape_command_text(e)) if in_ci else ("error: " + e))
    if errors:
        print("Release order check FAILED. Full rule: Rules repo, RELEASE-ORDER.md.")
        return 1
    print("Release order check passed: 3 boxes ticked, CLAUDE.md block %s unchanged." % BLOCK_VERSION)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
