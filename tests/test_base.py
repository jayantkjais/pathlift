from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from static_site_preflight import inspect_site


class DeploymentURLTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        (self.root / 'catalog').mkdir()
        (self.root / 'catalog' / 'index.html').write_text('<p id="intro">Start</p>', 'utf-8')
        (self.root / 'catalog' / 'asset.js').write_text('void 0', 'utf-8')

    def inspect(self, html, **options):
        (self.root / 'index.html').write_text(html, 'utf-8')
        return inspect_site(self.root, '/docs/', **options)

    def test_base_resolves_fragments_and_assets_first_href_wins(self):
        self.assertEqual(self.inspect('<base target="_blank"><base href="catalog/">'
                                      '<base href="wrong/"><a href="#intro">Start</a>'
                                      '<script src="asset.js"></script>'), [])
        self.assertIn('missing anchor', self.inspect('<base href="catalog/"><a href="#bad">X</a>')[0][2])
        self.assertIn('missing local file', self.inspect('<base href=""><base href="catalog/">'
                                                        '<script src="asset.js"></script>')[0][2])

    def test_deployment_prefix_is_independent_of_html_base(self):
        issues = self.inspect('<base href="/"><img src="asset.jpg">')
        self.assertIn('outside base path /docs/', issues[0][2])

    def test_external_base_ignores_remote_paths_but_can_link_back(self):
        body = ('<base href="https://cdn.example.com/static/">'
                '<img src="missing.png"><a href="/remote"></a>'
                '<a href="https://example.com/docs/missing.html"></a>')
        self.assertEqual(self.inspect(body), [])
        self.assertEqual(len(self.inspect(body, origin='https://example.com')), 1)

    def test_origin_compares_scheme_host_and_effective_port(self):
        html = ('<a href="https://EXAMPLE.com:443/docs/catalog/#intro"></a>'
                '<a href="//example.com/docs/not-here"></a>'
                '<a href="https://example.com:8443/docs/ignored"></a>'
                '<a href="https://example.com.evil.invalid/docs/ignored"></a>'
                '<a href="http://example.com/docs/ignored"></a>')
        self.assertEqual(self.inspect(html), [])
        issues = self.inspect(html, origin='https://example.com/')
        self.assertEqual(len(issues), 1)
        self.assertIn('not-here', issues[0][2])

    def test_invalid_base_is_one_diagnostic_without_cascading_errors(self):
        for invalid in ('https://[oops', '/docs/%2e%2e/', 'data:text/html,hello', '/bad%xx'):
            issues = self.inspect('<head>\n<base href="{}"><img src="x"><img src="y">'.format(invalid))
            self.assertEqual(len(issues), 1)
            self.assertEqual(issues[0][1], 2)
            self.assertIn('base href', issues[0][2])

    def test_malformed_origins_fail_as_argument_errors(self):
        for invalid in ('', '/docs/', 'ftp://example.com', 'http://example.com/docs',
                        'https://user:pw@example.com', 'https://example.com:99999',
                        'https://example.com?query', 'https://example.com#hash'):
            with self.assertRaises(ValueError):
                inspect_site(self.root, origin=invalid)
        cli = Path(__file__).resolve().parents[1] / 'static_site_preflight.py'
        run = subprocess.run([sys.executable, str(cli), '--origin', 'wrong', str(self.root)],
                             capture_output=True)
        self.assertEqual(run.returncode, 2)

    def test_only_appledouble_metadata_is_skipped(self):
        (self.root / '._metadata.html').write_bytes(b'\x00\x05\x16\x07\x00\x02\x00\x00\xff')
        (self.root / '._real.html').write_text('<a href="missing.md">link</a>', encoding='utf-8')
        issues = self.inspect('<a href="._metadata.html">missing file</a>')
        self.assertEqual(len(issues), 2)
        self.assertEqual([row[0] for row in issues], ['._real.html', 'index.html'])
        self.assertTrue(all('missing local file' in message for _, _, message in issues))


    def test_html_is_grouped_and_escaped(self):
        from static_site_preflight import html_report
        page = html_report([('x<bad>.html', 5, '<img src=x>'), ('x<bad>.html', 12, 'second')],
                           '/test/', 'https://example.org')
        self.assertIn('2 issues to fix', page)
        self.assertIn('1 affected page', page)
        self.assertIn('https://example.org/test/', page)
        self.assertEqual(page.count('<summary>'), 1)
        self.assertIn('Line 12', page)
        self.assertNotIn('<img', page)
        self.assertIn('x&lt;bad&gt;.html', page)
        self.assertIn("default-src 'none'", page)
        self.assertIn('No issues found', html_report([]))

    def test_report_exit_code_still_fails_on_a_bad_link(self):
        self.inspect('<a href="broken.html">broken</a>')
        cli = Path(__file__).resolve().parents[1] / 'static_site_preflight.py'
        command = [sys.executable, str(cli), '--html', str(self.root)]
        result = subprocess.run(command, capture_output=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn('1 issue to fix', result.stdout.decode('utf-8'))
        self.assertEqual(subprocess.run(command + ['--json'], capture_output=True).returncode, 2)
