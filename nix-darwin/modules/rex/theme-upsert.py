#!/usr/bin/env python3
"""Upsert one Rex custom theme into the com.superlogical.rex preferences.

Usage: theme-upsert.py THEME_JSON DOMAIN [--plist FILE] [--dry-run]

Reads Workspace.customThemes (plist <data> holding a UTF-8 JSON array) from
`defaults export DOMAIN -`, or from --plist FILE. Replaces the element whose
"id" matches the theme's (appends if absent) and keeps all others in order.

stdout, one action per line, tab separated:
  themes<TAB><hex of compact UTF-8 JSON>   Workspace.customThemes needs a write
  dark<TAB><id>                            Workspace.darkThemeID needs a write
With --dry-run, prints human-readable lines instead. This script never writes
preferences; the caller does. Exits non-zero on any error.
"""
import argparse
import json
import plistlib
import subprocess
import sys
from xml.parsers.expat import ExpatError

THEMES_KEY = "Workspace.customThemes"
DARK_KEY = "Workspace.darkThemeID"


def load_prefs(domain, plist_file):
    if plist_file:
        with open(plist_file, "rb") as f:
            return plistlib.load(f)
    out = subprocess.run(
        ["/usr/bin/defaults", "export", domain, "-"],
        check=True, capture_output=True,
    ).stdout
    return plistlib.loads(out) if out.strip() else {}


def upsert(themes, theme):
    """Return (merged, replaced); other themes keep their order."""
    merged, replaced = [], False
    for t in themes:
        if isinstance(t, dict) and t.get("id") == theme["id"]:
            if not replaced:
                merged.append(theme)
                replaced = True
        else:
            merged.append(t)
    if not replaced:
        merged.append(theme)
    return merged, replaced


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("theme_file")
    ap.add_argument("domain")
    ap.add_argument("--plist")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    with open(args.theme_file, encoding="utf-8") as f:
        theme = json.load(f)
    tid = theme["id"]

    prefs = load_prefs(args.domain, args.plist)
    raw = prefs.get(THEMES_KEY)
    if raw is None:
        current = []
    else:
        current = json.loads(raw.decode("utf-8") if isinstance(raw, bytes) else raw)
    if not isinstance(current, list):
        raise ValueError(f"{THEMES_KEY} is not a JSON array")

    merged, replaced = upsert(current, theme)
    write_themes = merged != current
    write_dark = prefs.get(DARK_KEY) != tid

    if args.dry_run:
        if write_themes:
            how = "replace" if replaced else "append"
            print(f"would write {THEMES_KEY} ({how} {tid}; {len(merged)} themes)")
        else:
            print(f"no write: {THEMES_KEY} already up to date")
        if write_dark:
            print(f"would write {DARK_KEY} {tid}")
        else:
            print(f"no write: {DARK_KEY} already {tid}")
        return
    if write_themes:
        blob = json.dumps(merged, separators=(",", ":"), ensure_ascii=False)
        print("themes\t" + blob.encode("utf-8").hex())
    if write_dark:
        print(f"dark\t{tid}")


if __name__ == "__main__":
    try:
        main()
    # Activation must never abort; the caller turns any failure into a warning.
    except (OSError, ValueError, KeyError, TypeError, ExpatError,
            subprocess.CalledProcessError) as e:
        print(f"error: {e!r}", file=sys.stderr)
        sys.exit(1)
