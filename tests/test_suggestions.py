from pathlib import Path
import tempfile
import unittest

from static_site_preflight import inspect_site, html_report


class SuggestionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.add("images/trail map.svg", "<svg/>")
        self.add("terms/index.html", '<h2 id="day">Day</h2><h2 id="Today">Today</h2>')
        self.add("tariffs.html", '<h2 id="cost">Plans</h2>')

    def add(self, name, body):
        path = self.root / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_text(body, encoding="utf-8")

    def fix(self, ref, **kwargs):
        self.add("index.html", '<a href="{}">Example</a>'.format(ref))
        details = {}
        original = inspect_site(self.root, "/guide/", details=details, **kwargs)
        self.assertEqual(len(original), 1)
        self.assertEqual(original, inspect_site(self.root, "/guide/", **kwargs))
        return details[0][-1]

    def test_only_propose_case_fixes_for_existing_anchors(self):
        self.assertEqual(self.fix("TARIFFS.html?lang=en#cost"), "/guide/tariffs.html?lang=en#cost")
        self.assertEqual(self.fix("tariffs.html#COST"), "/guide/tariffs.html#cost")
        self.assertEqual(self.fix("terms/#today"), "/guide/terms/index.html#Today")
        self.assertIsNone(self.fix("TARIFFS.html#unknown"))

    def test_ambiguous_anchor_case_does_not_produce_a_suggestion(self):
        self.add("tariffs.html", '<p id="COST"></p><p id="Cost"></p>')
        self.assertIsNone(self.fix("tariffs.html#cost"))

    def test_deployment_path_uses_escaped_destination_with_search(self):
        self.assertEqual(self.fix("/images/trail%20map.svg?x=1&amp;y=2"),
                         "/guide/images/trail%20map.svg?x=1&y=2")
        self.assertEqual(self.fix("/terms/#day"), "/guide/terms/#day")
        self.assertIsNone(self.fix("/unknown.html#day"))
        self.assertIsNone(self.fix("/terms/#missing"))
        self.assertIsNone(self.fix("/images/trail%20map.svg#unused"))

    def test_extensionless_fix_depends_on_explicit_option(self):
        self.assertIsNone(self.fix("/tariffs#cost"))
        self.assertEqual(self.fix("/tariffs#cost", clean_urls=True), "/guide/tariffs#cost")

    def test_unreadable_destination_cannot_be_marked_as_resolved(self):
        (self.root / "corrupt.html").write_bytes(b"\xff")
        self.add("index.html", '<a href="CORRUPT.html">Here</a>')
        details = {}
        issues = inspect_site(self.root, details=details)
        self.assertEqual(len(issues), 2)
        self.assertEqual(details[0][0], "Unreadable HTML")
        self.assertIsNone(details[1][-1])

    def test_escapes_custom_page_text_in_annotated_references(self):
        self.add("index.html", '<a href="tariffs.html?ref=&lt;script&gt;#COST">Example</a>')
        details = {}
        issues = inspect_site(self.root, details=details)
        page = html_report(issues, details=details)
        self.assertNotIn("<script", page)
        self.assertIn("?ref=&lt;script&gt;#cost", page)
        self.assertNotIn(str(self.root), page)

    def test_sample_replacements_pass_a_second_check(self):
        sample = Path(__file__).resolve().parents[1] / "examples" / "handbook"
        details = {}
        issues = inspect_site(sample, "/handbook/", details=details)
        self.assertEqual(len(issues), 3)
        text = (sample / "index.html").read_text(encoding="utf-8")
        for _, _, old, replacement in details.values():
            self.assertIsNotNone(replacement)
            text = text.replace(old, replacement)
        self.add("index.html", text)
        for file in ("guide.html", "images/trail.svg"):
            self.add(file, (sample / file).read_text(encoding="utf-8"))
        self.assertEqual(inspect_site(self.root, "/handbook/"), [])
