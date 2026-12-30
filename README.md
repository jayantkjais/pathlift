<p align="center">
  <a href="https://jayantkjais.github.io/pathlift/"><img src="docs/brand/mark.svg" width="70" alt="Open Pathlift"></a>
</p>
<h1 align="center">Pathlift</h1>
<p align="center"><strong>Will your next deploy break a tab that’s already open?</strong></p>
<p align="center">
  <a href="https://jayantkjais.github.io/pathlift/"><strong>Open the checker</strong></a> ·
  <a href="https://github.com/jayantkjais/pathlift/releases/latest/download/Pathlift.html">Run offline</a> ·
  <a href="https://jayantkjais.github.io/pathlift/#booking">Replay a broken booking</a> ·
  <a href="CLI.md">Python CLI</a> ·
  <a href="https://github.com/jayantkjais/pathlift/actions/workflows/tests.yml">Tests</a> ·
  <a href="LICENSE">MIT</a>
</p>

A passenger opens a booking page. You deploy a new version. When they click **Check available seats**, their tab asks for a JavaScript file the new build no longer ships. You see a working site. They see no seats.

**Pathlift** checks two static builds in your browser. Give it the old and new folders or ZIPs. Add a network recording to see which click would fail, test a fix in memory, and download a patch. You can also [try the same visit during a rollback](https://jayantkjais.github.io/pathlift/#rollback).

<p align="center">
  <a href="https://jayantkjais.github.io/pathlift/#booking">
    <picture>
      <source media="(max-width: 510px) and (prefers-color-scheme: dark)" srcset="docs/brand/booking-phone-dark.png">
      <source media="(max-width: 510px)" srcset="docs/brand/booking-phone-light.png">
      <source media="(prefers-color-scheme: dark)" srcset="docs/brand/booking-dark.png">
      <img src="docs/brand/booking-light.png" width="840" alt="The booking page has loaded. A deploy removes the seats script before the passenger requests it. Open the interactive example.">
    </picture>
  </a>
</p>

## Try the ferry booking

1. [Open the recorded visit](https://jayantkjais.github.io/pathlift/#booking). The release lands between **Booking** and **Seats**. The old tab requests `seats.39a1dc8f.js` and gets no file.
2. Move the release slider one step left. The new booking page loads in time to request the new script. Move it back to reproduce the failure.
3. Under **Findings**, choose **Keep previous file**. All six deployment points now pass for this visit. An old ticket link still fails separately.
4. Try the suggested redirect from `/tickets/` to `/fares/`. Use **Test a URL** to check the old address. Review the two files in the patch before downloading.

The example uses two small sites and a synthetic network recording. [Download the three inputs](https://github.com/jayantkjais/pathlift/releases/latest/download/pathlift-example.zip) to try the complete flow. Unzip the outer archive once.

## What if you roll back?

[Open the rollback example](https://jayantkjais.github.io/pathlift/#rollback). A passenger has the **new** booking page open. You restore the previous release. The passenger picks a seat and the old site has no copy of `seats.91edb672.js`.

Select **Roll back after Seats**. The passenger now gets the script in time. Move either slider to try a different sequence.

In this example, 3 of 15 possible deployment and rollback timings expose the missing file. Even after both forward repairs, those three timings still fail. The patch only changes the new release. [See the calculation and its limits](web/REHEARSAL.md).

## Check your own site

| What you have | What to select | What you learn |
| --- | --- | --- |
| A new build | Choose the folder or ZIP you would publish, usually `dist/`, `build/` or `out/`. | Which local links, images, styles, scripts or section IDs need attention. |
| Two releases | Add the last published folder or ZIP under **Previous release**. | Which links and files an older tab could lose. Switch to **Rollback** to check files a newer tab could lose if you restore the previous site. |
| Only the current homepage | Choose **Live URL** or **Saved HTML** under **Previous release**. | Which references from that one page would stop resolving. Deeper pages and previous asset bytes are unavailable. |
| A browser recording | Add a sanitized `.har` under **Recorded visit**. | Which successfully recorded requests still resolve at each deployment point. |

In **Host settings**, choose Cloudflare Pages, GitHub Pages, a static server or clean URLs. Set the published address, including a subfolder such as `/docs/`. Paste any links you promise to keep, one per line. These can include fragments like `/help#returns`.

If the builds appear unrelated, Pathlift pauses and shows the evidence. It compares canonical hosts, site names, page paths, headings and file fingerprints where available. Check the selected export before continuing. A redesign can trigger the same warning as a wrong ZIP.

## Can a working redirect still be wrong?

[Open the wrong-redirect example](https://jayantkjais.github.io/pathlift/#redirect). The old script is back and the visit passes. But an email still sends passengers to `/tickets/`, which now redirects to the homepage. The booking flow in the recording never follows that link.

Pathlift shows both the file that opens and the address where it found the original page. Choose **Try matching page**, then inspect the new rule under **Review patch**.

With two complete builds, Pathlift looks for a unique copy of the old page. It also checks for a unique match on title, first heading and language when the bytes differ. A mismatch asks for review. An intentional redirect can be valid. Pathlift leaves existing routes alone and only offers to revise a rule you added in this trial.

## How replay works

For five observed requests, there are six places to insert a deployment. A request before the switch has already loaded. A request after it must resolve against the candidate. When a recorded source has one unambiguous replacement reference, Pathlift follows the new path if the new source loads in time. Otherwise it keeps the recorded path.

The [timing algorithm](web/src/boundary.ts) adds the affected interval for each request and sweeps them once. The report includes the failing intervals, uncertain results and the most affected position. Each finding shows when that request is at risk. **Replay request** jumps to the moment just before the file is needed. **View affected files** lists the failures and items to review at the selected point. These counts describe one recording. They cannot estimate how many visitors would be affected.

**Try it with Chrome.** Open a fresh window, open DevTools → Network, enable **Preserve log**, clear the list and reload. Perform a normal action such as choosing a size. [Export the sanitized HAR](https://developer.chrome.com/docs/devtools/network/reference/). Use a public, signed-out visit and keep the recording private.

## What a repair changes

- A missing versioned asset can be kept at its original path. Pathlift checks its bytes against the previous build before export. Only keep code you trust and still intend to publish.
- For a moved page on Cloudflare Pages, try a literal `301` rule. A unique content match or a matching title and heading can suggest a destination. Verify it serves the right content.
- The patch ZIP contains only the chosen assets and, when needed, a replacement `_redirects` with the trial rules above your existing rules. Inspect it, merge it into a **copy** of the build, then test that copy on a preview URL. Uploading the patch alone would leave out the site.

## A reproducible browser test

The [Chrome test](web/browser/old-tab.mjs) serves two synthetic releases through intercepted requests. It keeps the first page open across the switch, applies the exported patch to the second release and checks the same interactions again.

| Action | After release B | After the patch |
| --- | --- | --- |
| Get a quote in a fresh tab | Release B replies | Release B replies |
| Get a quote from a tab opened on A | Old module returns `404` | Original module loads and replies |
| Follow an old `/shipping` bookmark | `404` | `301` to `/delivery`, then `200` |

The test also opens B, restores A and requests B’s quote module from the still-open tab. Chrome receives `404`. Giving the fallback a copy of that specific module lets the same action work again. A [separate test](web/tests/production.test.mjs) compiles two minified, code-split builds and checks which asset names a tab requests in each direction.

These are controlled examples. Pathlift never deploys or rolls back your site. Run a preview on your own host to confirm its actual routing, caching and server behavior.

<details>
<summary><strong>Coverage, limits and privacy</strong></summary>

The browser app parses HTML, CSS and literal JavaScript imports without running your site. Cloudflare support covers common [Pages routes](https://developers.cloudflare.com/pages/configuration/serving-pages/) and [redirect rules](https://developers.cloudflare.com/pages/configuration/redirects/). Functions, service workers, API results, computed imports, cache timing and third-party content need a real preview. A missing route that may fall back to an app shell is flagged for review.

Each build is limited to 15,000 entries, 512 MiB compressed, 1 GiB expanded, 48 MiB of text and 4 MiB per text file. JavaScript parsing has additional limits. You can supply 250 saved links and a 32 MiB HAR with up to 2,000 retained requests. Read **Coverage** for skipped inputs and unsupported rules.

The folder, ZIP and HAR stay in the browser. No account or installation is required. **Live URL** makes a single HTTPS request for the homepage without cookies or redirects. If [browser access rules](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS) block it, choose a previous build or save the homepage as HTML only. Pathlift has no proxy.

The replay keeps one successful request per local path and type, in recording order. It leaves out queries, headers and request bodies. Paths, filenames and page titles may still identify people or internal projects. Review a report before sharing it.

</details>

[Build and run the tests](CONTRIBUTING.md) · [Report an issue](https://github.com/jayantkjais/pathlift/issues/new) · [Releases](https://github.com/jayantkjais/pathlift/releases) · [MIT license](LICENSE)
