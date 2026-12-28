# static-site-preflight

Check local links and assets in generated static HTML before deploying a site. It uses only the Python standard library and never fetches URLs.

Requires Python 3.9 or newer.

```sh
python3 static_site_preflight.py examples/site
python3 static_site_preflight.py path/to/build
python3 static_site_preflight.py --base-path /school/ path/to/build
python3 static_site_preflight.py --clean-urls path/to/build
python3 -m unittest discover -s tests -v
```

The optional base path represents the URL prefix where the output directory will be mounted. A local link outside that prefix is reported because this tool cannot verify it against the supplied directory. Use an absolute URL for a link that intentionally points to a separate site. `--clean-urls` also tries `name.html` for extensionless paths; directory paths resolve to `index.html` with or without that option.

Diagnostics identify the source HTML file and one-based line number. Exit status is `0` for no issues, `1` for broken links, missing anchors, or unreadable HTML, and `2` for invalid arguments or a site directory that cannot be inspected.

## What is checked

The tool enumerates regular files without following symlinked files or directories. It compares the exact spelling and case of URL paths against those enumerated names, even on a case-insensitive filesystem. It decodes UTF-8 percent escapes, treating encoded slashes as path separators, ignores query strings for file lookup, and checks nonempty fragments against `id` attributes and `<a name>` anchors in HTML targets. Fragments on non-HTML assets are not inspected. HTML files must be UTF-8.

It reads these HTML attributes:

- `a[href]` and `link[href]`
- `script[src]`, `img[src]`, `source[src]`, `iframe[src]`, `audio[src]`, `video[src]`, and `video[poster]`

Absolute and protocol-relative URLs and other schemes such as `mailto:` and `data:` are ignored. Only local markup attributes are inspected: CSS URLs, `srcset`, JavaScript-generated links, form actions, redirects and HTML `<base>` elements are not evaluated. It does not simulate a web server or check HTTP responses. Browser text-fragment directives and non-UTF-8 percent escapes are not supported. URL resolution uses Python's `urllib.parse.urljoin`, which is not a complete browser URL parser. A passing result does not guarantee that a deployed site will work.

## License

MIT. See [LICENSE](LICENSE).
