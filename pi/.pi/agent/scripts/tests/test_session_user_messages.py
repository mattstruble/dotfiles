import importlib.util
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURES = os.path.join(HERE, "fixtures")
SCRIPT = os.path.join(HERE, "..", "session-user-messages.py")

spec = importlib.util.spec_from_file_location("session_user_messages", SCRIPT)
sum_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sum_mod)


def run(argv):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = sum_mod.main(argv)
    return code, out.getvalue(), err.getvalue()


def write_proposals(items):
    fh = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
    json.dump(items, fh)
    fh.close()
    return fh.name


class DumpTests(unittest.TestCase):
    def setUp(self):
        self.child = os.path.join(FIXTURES, "child.jsonl")

    def test_parent_and_child_in_timestamp_order(self):
        code, out, _ = run([self.child])
        self.assertEqual(code, 0)
        rows = [json.loads(l) for l in out.splitlines()]
        self.assertEqual(
            [r["text"] for r in rows],
            [
                "Parent first: always use tabs.",
                "Parent second: keep\nfunctions short.",
                "Child first: never mock the database.",
            ],
        )
        self.assertEqual(
            [r["session"] for r in rows], ["parent-sess", "parent-sess", "child-sess"]
        )
        self.assertEqual([r["timestamp"] for r in rows], sorted(r["timestamp"] for r in rows))
        for r in rows:
            self.assertEqual(set(r), {"session", "timestamp", "text"})

    def test_no_skill_or_custom_or_assistant_text(self):
        _, out, _ = run([self.child])
        for r in map(json.loads, out.splitlines()):
            self.assertFalse(r["text"].startswith("<skill"))
        self.assertNotIn("Custom message", out)
        self.assertNotIn("Assistant reply", out)

    def test_missing_parent_warns_and_stops(self):
        code, out, err = run([os.path.join(FIXTURES, "orphan.jsonl")])
        self.assertEqual(code, 0)
        self.assertEqual([json.loads(l)["text"] for l in out.splitlines()], ["Orphan message."])
        self.assertIn("does-not-exist.jsonl", err)


def write_bytes(data, suffix=".jsonl"):
    fh = tempfile.NamedTemporaryFile("wb", suffix=suffix, delete=False)
    fh.write(data)
    fh.close()
    return fh.name


class InputErrorTests(unittest.TestCase):
    def setUp(self):
        self.child = os.path.join(FIXTURES, "child.jsonl")

    def test_verify_missing_proposals_exits_two(self):
        code, _, err = run([self.child, "--verify", "/nonexistent/proposals.json"])
        self.assertEqual(code, 2)
        self.assertIn("error", err)

    def test_verify_malformed_proposals_exits_two(self):
        p = write_bytes(b"{not json", ".json")
        code, _, err = run([self.child, "--verify", p])
        self.assertEqual(code, 2)
        self.assertIn("error", err)

    def test_invalid_utf8_session_exits_two(self):
        s = write_bytes(b'{"type":"session","id":"x"}\n{"type":"message","x":"\xff\xfe"}\n')
        code, _, err = run([s])
        self.assertEqual(code, 2)
        self.assertIn("error", err)

    def test_non_string_parent_session_warns_and_stops(self):
        for bad in (5, ["a"], {"a": 1}):
            hdr = json.dumps({"type": "session", "id": "x", "parentSession": bad})
            msg = json.dumps(
                {
                    "type": "message",
                    "timestamp": "2025-01-01T00:00:00Z",
                    "message": {"role": "user", "content": "hello"},
                }
            )
            s = write_bytes((hdr + "\n" + msg + "\n").encode())
            code, out, err = run([s])
            self.assertEqual(code, 0)
            self.assertEqual([json.loads(l)["text"] for l in out.splitlines()], ["hello"])
            self.assertIn("parentSession", err)


def session_bytes(*messages, header=None):
    lines = [json.dumps({"type": "session", "id": "x", **(header or {})})]
    for ts, content in messages:
        lines.append(
            json.dumps(
                {
                    "type": "message",
                    "timestamp": ts,
                    "message": {"role": "user", "content": content},
                }
            )
        )
    return ("\n".join(lines) + "\n").encode()


SKILL = '<skill name="x" location="/a/SKILL.md">\nbody text\n</skill>'


class RobustnessTests(unittest.TestCase):
    def test_skill_args_kept_and_verifiable(self):
        s = write_bytes(session_bytes(("2025-01-01T00:00:00Z", SKILL + "\n\nprefer tabs always")))
        code, out, _ = run([s])
        self.assertEqual(code, 0)
        self.assertEqual([json.loads(l)["text"] for l in out.splitlines()], ["prefer tabs always"])
        p = write_proposals([{"rule": "r", "quote": "prefer tabs"}])
        self.assertEqual(run([s, "--verify", p])[0], 0)
        p = write_proposals([{"rule": "r", "quote": "body text"}])
        self.assertEqual(run([s, "--verify", p])[0], 1)

    def test_skill_only_message_skipped(self):
        s = write_bytes(session_bytes(("2025-01-01T00:00:00Z", SKILL + "\n\n  \n")))
        code, out, _ = run([s])
        self.assertEqual(code, 0)
        self.assertEqual(out, "")

    def test_null_text_block_skipped(self):
        content = [{"type": "text", "text": None}, {"type": "text", "text": "kept"}]
        s = write_bytes(session_bytes(("2025-01-01T00:00:00Z", content)))
        code, out, _ = run([s])
        self.assertEqual(code, 0)
        self.assertEqual([json.loads(l)["text"] for l in out.splitlines()], ["kept"])

    def test_bad_numeric_timestamps_do_not_crash(self):
        for raw in ("NaN", "1e400", "-1e400", "9" * 40):
            hdr = json.dumps({"type": "session", "id": "x"})
            line = (
                '{"type":"message","timestamp":%s,'
                '"message":{"role":"user","content":"hi"}}' % raw
            )
            s = write_bytes((hdr + "\n" + line + "\n").encode())
            code, out, _ = run([s])
            self.assertEqual(code, 0, raw)
            self.assertEqual(json.loads(out)["timestamp"], "")

    def test_unexpected_exception_exits_two(self):
        orig = sum_mod.collect
        sum_mod.collect = lambda path: 1 / 0
        try:
            code, _, err = run([os.path.join(FIXTURES, "child.jsonl")])
        finally:
            sum_mod.collect = orig
        self.assertEqual(code, 2)
        self.assertIn("error", err)

    def test_unencodable_output_exits_two_without_partial_output(self):
        s = write_bytes(
            session_bytes(
                ("2025-01-01T00:00:00Z", "first"),
                ("2025-01-02T00:00:00Z", "hi \ud800"),
            )
        )
        raw = io.BytesIO()
        stdout = io.TextIOWrapper(raw, encoding="utf-8", errors="strict")
        err = io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(err):
            code = sum_mod.main([s])
        self.assertEqual(code, 2)
        self.assertIn("error", err.getvalue())
        self.assertEqual(raw.getvalue(), b"")

    def test_relative_parent_resolves_beside_child_not_cwd(self):
        with tempfile.TemporaryDirectory() as d, tempfile.TemporaryDirectory() as other:
            sub = os.path.join(d, "sessions")
            os.mkdir(sub)
            with open(os.path.join(sub, "parent.jsonl"), "wb") as fh:
                fh.write(session_bytes(("2025-01-01T00:00:00Z", "from beside")))
            # decoy at the cwd-relative location must not be used
            with open(os.path.join(other, "parent.jsonl"), "wb") as fh:
                fh.write(session_bytes(("2025-01-01T00:00:00Z", "from cwd")))
            child = os.path.join(sub, "child.jsonl")
            with open(child, "wb") as fh:
                fh.write(
                    session_bytes(
                        ("2025-01-02T00:00:00Z", "child"),
                        header={"parentSession": "parent.jsonl"},
                    )
                )
            old = os.getcwd()
            os.chdir(other)
            try:
                code, out, _ = run([child])
            finally:
                os.chdir(old)
        self.assertEqual(code, 0)
        self.assertEqual(
            [json.loads(l)["text"] for l in out.splitlines()], ["from beside", "child"]
        )


class VerifyTests(unittest.TestCase):
    def setUp(self):
        self.child = os.path.join(FIXTURES, "child.jsonl")

    def test_all_quotes_found_exits_zero(self):
        p = write_proposals(
            [
                {"rule": "tabs", "quote": "always use tabs"},
                {"rule": "db", "quote": "never mock the database"},
            ]
        )
        code, _, err = run([self.child, "--verify", p])
        self.assertEqual(code, 0)
        self.assertEqual(err, "")

    def test_missing_quote_fails_and_names_entry(self):
        p = write_proposals(
            [
                {"rule": "tabs", "quote": "always use tabs"},
                {"rule": "invented-rule", "quote": "this was never said"},
            ]
        )
        code, _, err = run([self.child, "--verify", p])
        self.assertNotEqual(code, 0)
        self.assertIn("invented-rule", err)
        self.assertIn("entry 1", err)
        self.assertNotIn("entry 0", err)

    def test_quote_from_skill_injection_fails(self):
        p = write_proposals([{"rule": "skill", "quote": "injected skill body"}])
        code, _, err = run([self.child, "--verify", p])
        self.assertNotEqual(code, 0)
        self.assertIn("skill", err)

    def test_missing_parent_exits_two_naming_ancestor(self):
        p = write_proposals([{"rule": "r", "quote": "never said"}])
        code, _, err = run([os.path.join(FIXTURES, "orphan.jsonl"), "--verify", p])
        self.assertEqual(code, 2)
        self.assertIn("does-not-exist.jsonl", err)
        self.assertNotIn("FAIL", err)

    def test_non_string_parent_session_exits_two(self):
        p = write_proposals([{"rule": "r", "quote": "hello"}])
        for bad in (5, ["a"], {"a": 1}, ""):
            hdr = json.dumps({"type": "session", "id": "x", "parentSession": bad})
            msg = json.dumps(
                {
                    "type": "message",
                    "timestamp": "2025-01-01T00:00:00Z",
                    "message": {"role": "user", "content": "hello"},
                }
            )
            s = write_bytes((hdr + "\n" + msg + "\n").encode())
            code, _, err = run([s, "--verify", p])
            self.assertEqual(code, 2)
            self.assertIn("parentSession", err)
            self.assertNotIn("FAIL", err)

    def test_parent_cycle_is_not_incomplete(self):
        s = write_bytes(b"")
        hdr = json.dumps({"type": "session", "id": "x", "parentSession": s})
        msg = json.dumps(
            {
                "type": "message",
                "timestamp": "2025-01-01T00:00:00Z",
                "message": {"role": "user", "content": "hello"},
            }
        )
        with open(s, "w") as fh:
            fh.write(hdr + "\n" + msg + "\n")
        p = write_proposals([{"rule": "r", "quote": "hello"}])
        code, _, _ = run([s, "--verify", p])
        self.assertEqual(code, 0)


class KickoffMarkerTests(unittest.TestCase):
    KICKOFF = "/skill:epic-run dotfiles-i7e rotated-at=abc waves=2"
    EXPANDED = (
        '<skill name="epic-run" location="/x/SKILL.md">\nbody\n</skill>\n\n'
        "dotfiles-i7e rotated-at=abc waves=2"
    )

    def session(self, first, kind="custom", data=None, marker=True):
        def user(ts, text):
            return {
                "type": "message",
                "timestamp": ts,
                "message": {"role": "user", "content": text},
            }

        entries = [{"type": "session", "id": "x"}]
        if marker:
            m = {"type": kind, "customType": "session-rotate-kickoff", "timestamp": "2025-01-01T00:00:00Z"}
            m["data"] = {"kickoff": self.KICKOFF} if data is None else data
            entries.append(m)
        entries += [
            user("2025-01-01T00:00:01Z", first),
            user("2025-01-01T00:00:02Z", "real user words"),
        ]
        return write_bytes(("\n".join(json.dumps(e) for e in entries) + "\n").encode())

    def texts(self, s):
        code, out, err = run([s])
        self.assertEqual(code, 0)
        return [json.loads(l)["text"] for l in out.splitlines()], err

    def test_raw_kickoff_skipped(self):
        for kind in ("custom", "custom_message"):
            texts, err = self.texts(self.session(self.KICKOFF, kind))
            self.assertEqual(texts, ["real user words"])
            self.assertEqual(err, "")

    def test_expanded_skill_block_kickoff_skipped(self):
        texts, err = self.texts(self.session(self.EXPANDED))
        self.assertEqual(texts, ["real user words"])
        self.assertEqual(err, "")

    def test_skill_block_with_other_name_or_args_kept(self):
        for first in (
            self.EXPANDED.replace('name="epic-run"', 'name="other"'),
            self.EXPANDED.replace("waves=2", "waves=3"),
        ):
            texts, err = self.texts(self.session(first))
            self.assertEqual(len(texts), 2)
            self.assertIn("not the kickoff", err)

    def test_non_matching_message_kept_with_warning(self):
        texts, err = self.texts(self.session("failed send; user typed this"))
        self.assertEqual(texts, ["failed send; user typed this", "real user words"])
        self.assertIn("warning", err)
        self.assertIn("not the kickoff", err)

    def test_skip_cleared_after_first_user_message(self):
        texts, _ = self.texts(self.session("something else"))
        self.assertIn("real user words", texts)

    def test_marker_without_string_kickoff_skips_nothing_and_warns(self):
        for data in ({}, {"kickoff": 5}, "x"):
            texts, err = self.texts(self.session(self.KICKOFF, data=data))
            self.assertEqual(texts, [self.KICKOFF, "real user words"])
            self.assertIn("no string kickoff", err)

    def test_without_marker_nothing_skipped(self):
        texts, err = self.texts(self.session("kickoff words", marker=False))
        self.assertEqual(texts, ["kickoff words", "real user words"])
        self.assertEqual(err, "")

    def test_verify_rejects_quote_from_kickoff(self):
        s = self.session(self.KICKOFF)
        code, _, _ = run([s, "--verify", write_proposals([{"rule": "r", "quote": "waves=2"}])])
        self.assertEqual(code, 1)
        code, _, _ = run([s, "--verify", write_proposals([{"rule": "r", "quote": "real user words"}])])
        self.assertEqual(code, 0)

    def test_verify_accepts_quote_from_kept_message(self):
        s = self.session("failed send; user typed this")
        code, _, _ = run([s, "--verify", write_proposals([{"rule": "r", "quote": "user typed this"}])])
        self.assertEqual(code, 0)


if __name__ == "__main__":
    unittest.main()
