#!/usr/bin/env python3
"""Dump the user messages of a pi session and its parentSession chain.

Usage:
  session-user-messages.py <session.jsonl>
  session-user-messages.py <session.jsonl> --verify <proposals.json>

Without --verify, prints one JSON line per user message, in timestamp order:
{"session": ..., "timestamp": ..., "text": ...}. Skill injections (text that
starts with "<skill") and custom messages are skipped.

With --verify, reads a JSON list of {rule, quote, ...} and exits 1, naming each
entry whose quote is not a verbatim substring of a user message.
"""
import argparse
import datetime
import json
import os
import sys


def warn(msg):
    print(f"warning: {msg}", file=sys.stderr)


def message_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            b.get("text", "")
            for b in content
            if isinstance(b, dict) and b.get("type") == "text"
        )
    return ""


def normalize_ts(ts):
    """Return an ISO-8601 string so numeric and string timestamps sort together."""
    if isinstance(ts, (int, float)):
        return datetime.datetime.fromtimestamp(
            ts / 1000, datetime.timezone.utc
        ).isoformat()
    return ts if isinstance(ts, str) else ""


def read_session(path):
    """Return (header, user_messages) for one session file."""
    header = {}
    messages = []
    with open(path, encoding="utf-8") as fh:
        for n, line in enumerate(fh, 1):
            line = line.strip()
            if not line:
                continue
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                warn(f"{path}:{n}: skipping malformed line")
                continue
            if not isinstance(entry, dict):
                continue
            if entry.get("type") == "session":
                header = entry
                continue
            if entry.get("type") != "message":
                continue
            msg = entry.get("message")
            if not isinstance(msg, dict) or msg.get("role") != "user":
                continue
            text = message_text(msg.get("content"))
            if not text.strip() or text.startswith("<skill"):
                continue
            messages.append(
                {"timestamp": normalize_ts(entry.get("timestamp")), "text": text}
            )
    return header, messages


def collect(path):
    """Walk parentSession links from path to the root; return sorted messages."""
    out = []
    seen = set()
    current = path
    while current:
        real = os.path.realpath(current)
        if real in seen:
            warn(f"parentSession cycle at {current}; stopping")
            break
        seen.add(real)
        if not os.path.isfile(current):
            warn(f"parent session file not found: {current}")
            break
        header, messages = read_session(current)
        label = header.get("id") or os.path.splitext(os.path.basename(current))[0]
        out.extend({"session": label, **m} for m in messages)
        parent = header.get("parentSession")
        if parent and not os.path.isabs(parent) and not os.path.exists(parent):
            parent = os.path.join(os.path.dirname(current), parent)
        current = parent
    out.sort(key=lambda m: m["timestamp"])  # stable: file order on ties
    return out


def verify(messages, proposals_path):
    with open(proposals_path, encoding="utf-8") as fh:
        proposals = json.load(fh)
    if not isinstance(proposals, list):
        print("error: proposals must be a JSON list", file=sys.stderr)
        return 2
    failed = 0
    for i, p in enumerate(proposals):
        rule = p.get("rule") if isinstance(p, dict) else None
        quote = p.get("quote") if isinstance(p, dict) else None
        if isinstance(quote, str) and quote and any(quote in m["text"] for m in messages):
            continue
        failed += 1
        print(
            f"FAIL entry {i} (rule: {rule!r}): quote is not a verbatim substring "
            f"of any user message: {quote!r}",
            file=sys.stderr,
        )
    return 1 if failed else 0


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("session", help="path to the session JSONL file")
    ap.add_argument("--verify", metavar="PROPOSALS_JSON")
    args = ap.parse_args(argv)
    if not os.path.isfile(args.session):
        print(f"error: session file not found: {args.session}", file=sys.stderr)
        return 2
    messages = collect(args.session)
    if args.verify:
        return verify(messages, args.verify)
    for m in messages:
        print(json.dumps(m, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
