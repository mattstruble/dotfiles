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


if __name__ == "__main__":
    unittest.main()
