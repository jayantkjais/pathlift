<p align="center">
  <a href="#quick-start"><img src="docs/brand/mark.svg" width="84" alt=""></a>
</p>
<h1 align="center">Static Site Preflight</h1>
<p align="center">Find broken links, image paths and anchors in the HTML you’re about to deploy.</p>
<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#read-the-report">Report</a> ·
  <a href="#check-your-build-output">GitHub Pages</a> ·
  <a href="https://github.com/jayantkjais/static-site-preflight/releases/latest">Download</a> ·
  <a href="https://github.com/jayantkjais/static-site-preflight/actions/workflows/tests.yml">Tests</a> ·
  <a href="LICENSE">MIT</a>
</p>

<p align="center">
  <a href="#quick-start">
    <picture>
      <source media="(max-width: 510px) and (prefers-color-scheme: dark)" srcset="docs/brand/deploy-phone-dark.png">
      <source media="(max-width: 510px)" srcset="docs/brand/deploy-phone-light.png">
      <source media="(prefers-color-scheme: dark)" srcset="docs/brand/deploy-dark.png">
      <img src="docs/brand/deploy-light.png" width="850" alt="Three links in a field guide fail under /handbook/. The report shows the path that resolves for each one.">
    </picture>
  </a>
</p>

## Quick start

A guide works on your laptop. After publishing it under `/handbook/`, the cover image disappears. One link opens a 404 and another takes readers to the top of the page. Reproduce all three failures offline with Python 3.9 or newer.

```sh
git clone https://github.com/jayantkjais/static-site-preflight.git
cd static-site-preflight
python3 static_site_preflight.py --base-path /handbook/ --html examples/handbook > report.html
```

Open `report.html` in a browser. The command returns `1` because the [sample build](examples/handbook/) contains three broken references. The script uses only the Python standard library. You can also [download the single file](https://github.com/jayantkjais/static-site-preflight/releases/latest/download/static_site_preflight.py).

## Read the report

The line numbers refer to [index.html](examples/handbook/index.html) in the generated build.

| Line | What broke | What to change |
| --- | --- | --- |
| 6 | A link to `Guide.html` works on some case-insensitive disks. | Use the actual filename `guide.html`. Keep `#packing`. |
| 7 | The browser requests `/images/trail.svg` at the domain root. | Include the project prefix in the URL or use a relative path. |
| 8 | `#Safety` misses the lowercase HTML id. | Link to `guide.html#safety`. |

Select a path marked **Resolves** to copy it. The checker looks up each suggestion in the build and checks the fragment when present. A missing destination or an ambiguous case match leaves the decision with you. It never edits files.

The report runs offline without JavaScript. It includes paths and URL queries. Review them before you share it.

## Check your build output

```sh
python3 static_site_preflight.py --origin https://example.org --base-path /handbook/ dist
python3 static_site_preflight.py --clean-urls --json dist > issues.json
```

- **GitHub Pages** at `name.github.io/project/` needs `--base-path /project/`. For a site published at the root of its own domain, omit the prefix.
- **Absolute links** to your own site can be checked by passing `--origin`. The scheme, host and effective port must match. Other origins are skipped. URLs stay on disk throughout the check.
- **HTML bases** use the first `<base href>` in each page. The deployment prefix is still the boundary of the build.
- **Clean URLs** also try `name.html` for extensionless paths. Directories resolve to `index.html`.

<details>
<summary>See the plain text output for a smaller example</summary>

```sh
python3 static_site_preflight.py --base-path /school/ examples/bad-site
```

```text
index.html:5: a href points to a missing local file: 'Guide.html' (matching file on disk: 'guide.html')
index.html:6: img srcset is outside base path /school/: '/images/cover.webp'
2 issue(s) found
```

</details>

## Use in a build

`--json` returns an `ok` boolean and an `issues` array with `file`, `line` and `message`. Use it instead of parsing the terminal output. The human-readable HTML suggestions are separate from that stable schema.

| Status | Meaning |
| --- | --- |
| `0` | No issues in the checked references. |
| `1` | Broken reference, invalid URL or unreadable page. |
| `2` | Invalid arguments or a build directory that cannot be inspected. |

### Coverage

The HTML parser reads links, scripts, stylesheets, images, media, posters, tracks, iframes and objects. It also checks `srcset` and `imagesrcset` candidates. The browser decides which image density or viewport descriptor to use. Anchor checks cover element IDs and legacy named anchors.

The checker reads static UTF-8 HTML, skips symlinks and recognizes macOS AppleDouble files on external drives. It cannot reproduce external servers, redirects, client-side routes, CSS URLs, form submissions or JavaScript-created links. It uses Python’s URL parser and UTF-8 percent decoding. For a hosted site, confirm the final HTTP responses separately.

## Development

```sh
python3 -m unittest discover -s tests -v
python3 static_site_preflight.py examples/site
```

[Passing site](examples/site/) · [Report a case](https://github.com/jayantkjais/static-site-preflight/issues/new) · [MIT license](LICENSE)
