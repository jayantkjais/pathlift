# When an open tab survives a release

[Try the rollback example](https://jayantkjais.github.io/pathlift/#rollback) · [Download its two builds and HAR](https://github.com/jayantkjais/pathlift/releases/latest/download/pathlift-example.zip)

A browser can ask for a file long after it loads the page that names it. Test the combination of **which page the customer already has** and **which release will answer their next request**.

## One visit, two switches

Call the previous build A and the candidate B. The [example recording](src/example.ts) has five steps.

| Request | Customer action | What the browser needs |
| --- | --- | --- |
| 1 | Open the site | `/` |
| 2 | Load styles | `/assets/site.css` |
| 3 | Open booking | `/book/` |
| 4 | Select a seat | The script named by the booking page |
| 5 | Read the receipt | `/confirmed/` |

If the customer gets A at step 3, the browser needs `seats.39a1dc8f.js`. If they get B, the browser needs `seats.91edb672.js`. Both pages work when their own files are available.

| What happens between requests 3 and 4 | File requested at step 4 | Result without repairs |
| --- | --- | --- |
| A stays live | A’s script | Loads |
| A switches to B | A’s script | B lacks A’s file |
| B stays live | B’s script | Loads |
| B switches back to A | B’s script | A lacks B’s file |

Adding A’s script to B fixes the second row. The fourth row still fails. To test a fallback that can handle both versions, place the trusted B script at its original path in **a separate copy** of A. Select that copy as the previous release and rerun the check. Restoring an unchanged deployment will still restore its original files. Check what your host can actually serve before relying on a fallback.

## Why three timings fail

The two sliders count **completed requests**. Deploy after `d` requests and restore after `r`, with `0 ≤ d < r ≤ 5`. At least one request sees B. There are `5 + 4 + 3 + 2 + 1 = 15` choices.

To open B’s booking page and request its script after A returns, deployment must happen before step 3 and restoration must happen just after it. The pairs are `(0, 3)`, `(1, 3)` and `(2, 3)`. Moving the second slider to 4 lets the script arrive in time.

For a chain like `page → entry module → lazy import`, the release must precede the first changed reference in that chain. [Dependency matching](src/boundary.ts) follows the new file only when the old and new sources point to an unambiguous replacement of the same type. A request whose source is uncertain can still appear in the asset list without a timing prediction.

The [rollback check](src/rollback.ts) resolves each valid candidate asset against A’s own routing rules. Missing files are failures. Different bytes or uncertain results need review. Each matched risk covers a range of restore positions. For a fixed restore position, every risk starts at deployment position zero, so the longest range covers every shorter one. Counting the union prevents overlapping failures from inflating the total. Confirmed failures take priority over uncertain results.

## How to interpret the numbers

- The counts describe possible orders in one recording. They cannot tell you how many people will lose a session.
- The recording keeps successful same-site paths by request type, in order. It omits repeated requests with the same path and type, query strings, bodies and headers. A path alone can contain private data.
- The reverse check covers assets that work in B. The **Deployment** report handles existing problems in B, navigation and old bookmarks. An empty rollback list does not clear those findings.
- Browser caches, parallel requests, service workers, functions, APIs and user actions can change the outcome. Keep a tab open across a real preview switch to confirm a critical flow.

## Reproduce the checks

The [production bundle test](tests/production.test.mjs) changes a deferred quote calculation. The bundler chooses the two filenames. The [Chrome test](browser/old-tab.mjs) holds real tabs open while a controlled local handler changes the available files. [Timing tests](tests/rollback.test.mjs) compare the combined counts with an exhaustive enumeration of small visits.

Follow the [build instructions](../CONTRIBUTING.md) to run them. No test needs your Cloudflare credentials.
