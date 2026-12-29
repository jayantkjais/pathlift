<img src="docs/brand/mark.svg" width="88" height="88" alt="Static Site Preflight mark">

# Static Site Preflight

Check generated HTML for broken links, missing image assets, and filename case mismatches before you deploy. Use it offline with a GitHub Pages, Cloudflare Pages, or other static site build.

[Sample files](examples/bad-site/) · [Latest release](https://github.com/jayantkjais/static-site-preflight/releases/latest) · [CI results](https://github.com/jayantkjais/static-site-preflight/actions/workflows/tests.yml)

## Quick start

Requires Python 3.9 or newer. Run this from the repository root to check the bundled site as if it were deployed under `/school/`.

```sh
python3 static_site_preflight.py --base-path /school/ examples/bad-site
```

<details>
<summary>See the broken link and image path</summary>

```text
index.html:5: a href points to a missing local file: 'Guide.html' (matching file on disk: 'guide.html')
index.html:6: img srcset is outside base path /school/: '/images/cover.webp'
2 issue(s) found
```

</details>

Replace `examples/bad-site` with your build directory. The `examples/site` fixture passes the check.

## Check your build output

Use `--base-path /repository/` for a GitHub Pages project site at `username.github.io/repository/`. The checker reports root-relative links outside that prefix, such as `/images/logo.png`. Use the actual deployment path for each site. `--clean-urls` also tries `name.html` for extensionless paths. Directory paths resolve to `index.html` by default.

Diagnostics identify the source HTML file and one-based line number. When a missing path has one match with different capitalization, the report shows the spelling on disk. Use `--json` in CI to read the `ok` flag and the `issues` array with `file`, `line` and `message` fields. Exit status is `0` for no issues, `1` for broken links, missing anchors, or unreadable HTML, and `2` for invalid arguments or a site directory that cannot be inspected.

## What is checked

The tool enumerates regular files without following symlinked files or directories. It compares the exact spelling and case of URL paths against those enumerated names, even on a case-insensitive filesystem. It decodes UTF-8 percent escapes, treating encoded slashes as path separators, ignores query strings for file lookup, and checks nonempty fragments against `id` attributes and `<a name>` anchors in HTML targets. Fragments on non-HTML assets are not inspected. HTML files must be UTF-8.

It reads these HTML attributes.

- Links in `a[href]`, `area[href]` and `link[href]`
- Assets referenced by `script[src]`, `img[src]`, `source[src]`, `iframe[src]`, `audio[src]`, `video[src]`, `video[poster]`, `track[src]` and `object[data]`
- Responsive image URLs in `img[srcset]`, `source[srcset]` and `link[imagesrcset]`

The scan covers local markup. Its scope excludes remote URLs, CSS URLs, JavaScript-generated links, form actions, redirects, HTML `<base>` elements, browser text-fragment directives and HTTP responses. The checker extracts image URLs and leaves image descriptor validation to the browser. URL resolution uses Python's `urllib.parse.urljoin` and UTF-8 percent decoding.

## Tests

```sh
python3 -m unittest discover -s tests -v
```

## License

MIT. See [LICENSE](LICENSE).
