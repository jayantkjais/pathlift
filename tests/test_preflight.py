import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from static_site_preflight import inspect_site, normalize_base

CLI = Path(__file__).resolve().parents[1] / 'static_site_preflight.py'


class SiteTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.addCleanup(self.temp.cleanup)

    def put(self, name, text):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')
        return path

    def test_relative_assets_anchors_queries_and_index(self):
        self.put('index.html', '<a href="about/?x=1#vis%69t">visit</a><img src="images/logo.png?v=1"><a href="#top">top</a><h1 id="top">Hi</h1>')
        self.put('about/index.html', '<h1 id="visit">Visit</h1><a href="../">Home</a>')
        self.put('images/logo.png', 'image')
        self.assertEqual(inspect_site(self.root), [])

    def test_missing_file_and_anchor_report_source_lines(self):
        self.put('index.html', '<a href="about/#missing">bad anchor</a>\n<img src="absent.png">\n')
        self.put('about/index.html', '<h1 id="present">Hello</h1>')
        issues = inspect_site(self.root)
        self.assertEqual([(item[0], item[1]) for item in issues], [('index.html', 1), ('index.html', 2)])
        self.assertIn('missing anchor', issues[0][2])
        self.assertIn('missing local file', issues[1][2])

    def test_case_is_exact_on_case_insensitive_filesystems(self):
        self.put('index.html', '<img src="images/logo.png">')
        self.put('Images/Logo.png', 'x')
        message = inspect_site(self.root)[0][2]
        self.assertIn('missing local file', message)
        self.assertIn("matching file on disk: 'Images/Logo.png'", message)

    def test_responsive_images_use_deployment_path_and_preserve_commas(self):
        self.put('index.html', '<picture>\n'
                 '<source srcset="data:image/png;base64,AAAA 1x, images/small,a.png 2x, '
                 '/images/outside.png 3x">\n'
                 '<img src="images/small,a.png" srcset="images/small,a.png, images/missing.png 2x">\n'
                 '</picture>\n'
                 '<link rel="preload" as="image" imagesrcset="images/small,a.png 300w, images/wide.png 600w">')
        self.put('images/small,a.png', 'image')
        issues = inspect_site(self.root, '/school/')
        self.assertEqual([line for _, line, _ in issues], [2, 3, 5])
        self.assertIn("source srcset is outside base path /school/: '/images/outside.png'", issues[0][2])
        self.assertIn("img srcset points to a missing local file: 'images/missing.png'", issues[1][2])
        self.assertIn("link imagesrcset points to a missing local file: 'images/wide.png'", issues[2][2])

    def test_captions_image_map_links_and_embedded_assets(self):
        self.put('index.html', '<track src="captions.vtt">\n<area href="guide.html#map">\n'
                 '<object data="guide.pdf"></object>')
        self.put('guide.html', '<p id="other">Guide</p>')
        issues = inspect_site(self.root)
        self.assertEqual([line for _, line, _ in issues], [1, 2, 3])
        self.assertIn('track src points to a missing local file', issues[0][2])
        self.assertIn('area href points to a missing anchor', issues[1][2])
        self.assertIn('object data points to a missing local file', issues[2][2])

    def test_percent_encoded_names_and_html_entities(self):
        self.put('index.html', '<a href="a%20b/%E6%A0%A1.html#caf%C3%A9">go</a><a href="a%23b.html">hash</a>')
        self.put('a b/校.html', '<p id="caf&#233;">hello</p>')
        self.put('a#b.html', 'ok')
        self.assertEqual(inspect_site(self.root), [])

    def test_base_path_and_outside_links(self):
        self.put('index.html', '<a href="/school/about/">About</a><img src="/outside.png">')
        self.put('about/index.html', '<a href="/school/">Home</a>')
        issues = inspect_site(self.root, '/school/')
        self.assertEqual(len(issues), 1)
        self.assertIn('outside base path', issues[0][2])
        self.assertEqual(normalize_base('/school'), '/school/')

    def test_clean_urls_are_opt_in(self):
        self.put('index.html', '<a href="/about">About</a>')
        self.put('about.html', '<h1>About</h1>')
        self.assertEqual(len(inspect_site(self.root)), 1)
        self.assertEqual(inspect_site(self.root, clean_urls=True), [])

    def test_external_schemes_not_fetched(self):
        self.put('index.html', '<a href="https://example.test/no">x</a><a href="//example.test/x">x</a><a href="https://static-site-preflight.invalid/no">x</a><a href="mailto:a@example.test">email</a><img src="data:image/png,AAA">')
        self.assertEqual(inspect_site(self.root), [])

    def test_symlinked_files_and_directories_are_not_traversed(self):
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        Path(outside.name, 'secret.html').write_text('<p id="x">x</p>', encoding='utf-8')
        self.put('index.html', '<a href="file.html">file</a><a href="other/secret.html">dir</a>')
        try:
            os.symlink(Path(outside.name, 'secret.html'), self.root / 'file.html')
            os.symlink(outside.name, self.root / 'other')
        except (OSError, NotImplementedError):
            self.skipTest('symlinks unavailable')
        self.assertEqual(len(inspect_site(self.root)), 2)

    def test_invalid_escape_is_reported_and_no_path_traversal(self):
        self.put('index.html', '<a href="%zz">bad</a><a href="%2e%2e/secret">escape</a>')
        issues = inspect_site(self.root)
        self.assertEqual(len(issues), 2)
        self.assertIn('invalid URL', issues[0][2])
        self.assertIn('unsupported local path', issues[1][2])

    def test_named_anchors_and_non_html_fragments(self):
        self.put('index.html', '<a href="target.html#old">x</a><a href="file.pdf#page=2">PDF</a>')
        self.put('target.html', '<a name="old"></a>')
        self.put('file.pdf', 'fake')
        self.assertEqual(inspect_site(self.root), [])

    def test_invalid_utf8_is_reported(self):
        (self.root / 'index.html').write_bytes(b'\xff')
        self.assertIn('cannot parse HTML', inspect_site(self.root)[0][2])

    def test_cli_status_and_argument_handling(self):
        self.put('index.html', '<a href="missing.html">broken</a>')
        result = subprocess.run([sys.executable, str(CLI), str(self.root)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn('index.html:1:', result.stdout)
        self.assertEqual(subprocess.run([sys.executable, str(CLI), str(self.root / 'missing')], capture_output=True).returncode, 2)
        self.assertEqual(subprocess.run([sys.executable, str(CLI), '--base-path', 'relative', str(self.root)], capture_output=True).returncode, 2)
        self.put('missing.html', 'ok')
        self.assertEqual(subprocess.run([sys.executable, str(CLI), str(self.root)], capture_output=True).returncode, 0)

    def test_json_report_has_file_and_line(self):
        self.put('index.html', '\n<a href="missing.html">broken</a>')
        result = subprocess.run([sys.executable, str(CLI), '--json', str(self.root)],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout), {'ok': False, 'issues': [
            {'file': 'index.html', 'line': 2,
             'message': "a href points to a missing local file: 'missing.html'"},
        ]})


if __name__ == '__main__':
    unittest.main()
