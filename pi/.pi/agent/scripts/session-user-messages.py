#!/usr/bin/env python3
"""Dump the user messages of a pi session and its parentSession chain.

Usage:
  session-user-messages.py <session.jsonl>
  session-user-messages.py <session.jsonl> --verify <proposals.json>

Without --verify, prints one JSON line per user message, in timestamp order:
{"session": ..., "timestamp": ..., "text": ...}. A leading skill block
(<skill ...>...</skill>, which pi prepends for /skill:<name> <args>) is
stripped and the user's own text after it is kept; a message that is only a
skill block, and custom messages, are skipped. The first user message after a
`session-rotate-kickoff` entry (type custom or custom_message) is skipped too
when it is that entry's data.kickoff (raw, or a /skill:<name> <args> kickoff
expanded into a skill block): it is the model-authored rotation kickoff, not the
user's words. Any other message there is kept, with a warning on stderr.

With --verify, reads a JSON list of {rule, quote, ...} and exits 1, naming each
entry whose quote is not a verbatim substring of a user message.

A relative parentSession is resolved against the directory of the session file
that names it, never against the process working directory.

Exit codes: 0 success; 1 some quotes are not verbatim; 2 input error (missing
or unreadable session or proposals file, malformed proposals JSON, session
file that is not valid UTF-8, proposals that are not a JSON list; with
--verify, also a parent chain that is incomplete because an ancestor file is
missing or a parentSession value is invalid; any other unexpected failure while
reading the input). Dump mode only warns about an incomplete chain.
"""
import argparse
import datetime
import json
import os
import re
import sys


KICKOFF_MARKER = "session-rotate-kickoff"
SKILL_BLOCK = re.compile(r"<skill\b[^>]*>.*?</skill>", re.DOTALL)
SKILL_NAME = re.compile(r"<skill\b[^>]*?\bname=\"([^\"]*)\"")
SKILL_KICKOFF = re.compile(r"/skill:([\w-]+)(?: (.*))?", re.DOTALL)


def warn(msg):
    print(f"warning: {msg}", file=sys.stderr)


def message_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            b["text"]
            for b in content
            if isinstance(b, dict)
            and b.get("type") == "text"
            and isinstance(b.get("text"), str)
        )
    return ""


def is_kickoff(text, kickoff):
    """True if text is the kickoff, raw or expanded into a skill block."""
    if text == kickoff:
        return True
    cmd = SKILL_KICKOFF.fullmatch(kickoff)
    block = SKILL_BLOCK.match(text)
    if not cmd or not block:
        return False
    name = SKILL_NAME.match(block.group(0))
    return (
        name is not None
        and name.group(1) == cmd.group(1)
        and text[block.end():].strip() == (cmd.group(2) or "").strip()
    )


def normalize_ts(ts):
    """Return an ISO-8601 string so numeric and string timestamps sort together."""
    if isinstance(ts, (int, float)):
        try:
            return datetime.datetime.fromtimestamp(
                ts / 1000, datetime.timezone.utc
            ).isoformat()
        except (ValueError, OverflowError, OSError):
            return ""
    return ts if isinstance(ts, str) else ""


def read_session(path):
    """Return (header, user_messages) for one session file."""
    header = {}
    messages = []
    pending_kickoff = None  # kickoff text of an unconsumed marker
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
            if (
                entry.get("type") in ("custom", "custom_message")
                and entry.get("customType") == KICKOFF_MARKER
            ):
                data = entry.get("data")
                kickoff = data.get("kickoff") if isinstance(data, dict) else None
                if isinstance(kickoff, str):
                    pending_kickoff = kickoff
                else:
                    pending_kickoff = None
                    warn(f"{path}:{n}: kickoff marker has no string kickoff; skipping nothing")
                continue
            if entry.get("type") != "message":
                continue
            msg = entry.get("message")
            if not isinstance(msg, dict) or msg.get("role") != "user":
                continue
            text = message_text(msg.get("content"))
            if pending_kickoff is not None:
                kickoff, pending_kickoff = pending_kickoff, None
                if is_kickoff(text, kickoff):
                    continue
                warn(
                    f"{path}:{n}: first user message after kickoff marker is not "
                    "the kickoff; keeping it"
                )
            skill = SKILL_BLOCK.match(text)
            if skill:
                text = text[skill.end():].lstrip()
            if not text.strip():
                continue
            messages.append(
                {"timestamp": normalize_ts(entry.get("timestamp")), "text": text}
            )
    return header, messages


def collect(path):
    """Walk parentSession links from path to the root.

    Return (messages sorted by timestamp, problem). problem is None when the
    chain is complete (a parentSession cycle counts as complete), else a string
    naming the first missing ancestor or invalid parentSession.
    """
    out = []
    problem = None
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
            problem = f"parent session file not found: {current}"
            break
        header, messages = read_session(current)
        label = header.get("id") or os.path.splitext(os.path.basename(current))[0]
        out.extend({"session": label, **m} for m in messages)
        parent = header.get("parentSession")
        if parent is not None and (not isinstance(parent, str) or not parent):
            warn(f"{current}: parentSession is not a non-empty string; stopping")
            problem = f"{current}: parentSession is not a non-empty string: {parent!r}"
            break
        if parent and not os.path.isabs(parent):
            parent = os.path.join(os.path.dirname(current), parent)
        current = parent
    out.sort(key=lambda m: m["timestamp"])  # stable: file order on ties
    return out, problem


def verify(messages, proposals_path):
    try:
        with open(proposals_path, encoding="utf-8") as fh:
            proposals = json.load(fh)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as e:
        print(f"error: cannot read proposals {proposals_path}: {e}", file=sys.stderr)
        return 2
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
    try:
        messages, problem = collect(args.session)
    except (OSError, UnicodeDecodeError) as e:
        print(f"error: cannot read session file: {e}", file=sys.stderr)
        return 2
    except Exception as e:
        print(f"error: unexpected failure reading session: {e!r}", file=sys.stderr)
        return 2
    if args.verify:
        if problem:
            print(f"error: incomplete session chain: {problem}", file=sys.stderr)
            return 2
        try:
            return verify(messages, args.verify)
        except Exception as e:
            print(f"error: unexpected failure verifying: {e!r}", file=sys.stderr)
            return 2
    try:
        # One write: encoding failures happen before any output is emitted.
        out = "".join(json.dumps(m, ensure_ascii=False) + "\n" for m in messages)
        sys.stdout.write(out)
    except Exception as e:
        print(f"error: cannot write output: {e!r}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
