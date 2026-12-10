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


if __name__ == "__main__":
    unittest.main()
