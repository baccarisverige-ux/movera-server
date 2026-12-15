"""Unit tests for release_check.py.

Run: python3 -m unittest discover -s .github/rule0 -p 'test_release_check.py'
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import release_check  # noqa: E402

BOXES = (
    "- [x] Base is main, and this branch sits on today's main (no unexpected commits).\n"
    "- [x] Contract first: the contract is merged, or the contract copy check is green. Never merged red, never re-synced to make it green.\n"
    "- [x] Owner's typed yes for this merge, Fable GO, and CI green on the commit ids named in the GO (a new commit needs a new GO and a new yes).\n"
)
BODY = "## Change\n\nSomething.\n\n## Checklist\n\n### Release order\n\n" + BOXES

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def claude():
    with open(os.path.join(ROOT, "CLAUDE.md"), encoding="utf-8") as f:
        return f.read()


class BoxesTest(unittest.TestCase):
    def test_three_ticked_boxes_pass(self):
        self.assertEqual(release_check.check_boxes(BODY), [])

    def test_capital_x_and_bold_pass(self):
        body = BODY.replace("- [x] Base is main", "- [X] **Base is main**")
        self.assertEqual(release_check.check_boxes(body), [])

    def test_unticked_box_fails(self):
        errs = release_check.check_boxes(BODY.replace("- [x] Contract first", "- [ ] Contract first"))
        self.assertEqual(len(errs), 1)
        self.assertIn("Contract first", errs[0])
        self.assertIn("not ticked", errs[0])

    def test_missing_box_fails(self):
        body = "\n".join(l for l in BODY.split("\n") if "Owner's typed yes" not in l)
        errs = release_check.check_boxes(body)
        self.assertEqual(len(errs), 1)
        self.assertIn("missing", errs[0])

    def test_empty_body_names_all_three(self):
        self.assertEqual(len(release_check.check_boxes("")), 3)

    def test_boxes_inside_a_comment_or_code_fence_do_not_count(self):
        self.assertEqual(len(release_check.check_boxes("<!--\n" + BOXES + "-->\n")), 3)
        self.assertEqual(len(release_check.check_boxes("```\n" + BOXES + "```\n")), 3)

    def test_the_old_contract_first_box_alone_is_not_enough(self):
        old = "- [x] Contract first: `contracts/` is synced from a merged, tagged contract version.\n"
        errs = release_check.check_boxes("## Checklist\n\n" + old)
        self.assertEqual(len(errs), 2)  # Base is main, Owner's typed yes


class ClaudeBlockTest(unittest.TestCase):
    def test_this_repo_claude_md_passes(self):
        self.assertEqual(release_check.check_claude(claude()), [])

    def test_missing_file_fails(self):
        self.assertIn("missing", release_check.check_claude(None)[0])

    def test_no_markers_fails(self):
        self.assertIn("no RELEASE ORDER block", release_check.check_claude("# Repo\n\nText.\n")[0])

    def test_one_changed_character_fails(self):
        changed = claude().replace("Merge contracts.", "Merge contracts!")
        self.assertNotEqual(changed, claude())
        self.assertIn("differs", release_check.check_claude(changed)[0])

    def test_wrong_version_fails(self):
        changed = claude().replace("RELEASE-ORDER:START v1", "RELEASE-ORDER:START v9")
        self.assertIn("differs", release_check.check_claude(changed)[0])

    def test_text_outside_the_block_and_crlf_do_not_matter(self):
        text = "Line one.\r\n\r\n" + claude().replace("\n", "\r\n") + "\r\nMore text.\r\n"
        self.assertEqual(release_check.check_claude(text), [])

    def test_command_text_is_escaped(self):
        self.assertEqual(release_check.escape_command_text("a%\r\nb"), "a%25%0D%0Ab")


if __name__ == "__main__":
    unittest.main()
