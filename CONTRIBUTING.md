# Working on Pathlift

If the checker gets a release wrong, start with the smallest two builds that reproduce it. An issue with three filenames, the hosting mode and one expected response is often enough. Use made-up paths and a reserved domain such as `example.org`. Keep private builds, real customer data and raw HAR files off the issue tracker.

## Build the web app

Use Node.js 24 or 26 and a current Chrome installation. From a checkout of [Pathlift](https://github.com/jayantkjais/pathlift), run the following commands.

```sh
cd web
npm ci --ignore-scripts --no-bin-links
npm run typecheck
npm test
npm run build
npm run test:browser
```

Open `web/dist/Pathlift.html` in Chrome. If the tests cannot find Chrome, set `CHROME_BIN` to the full path to the executable. They use synthetic sites, intercepted browser requests and temporary test profiles. No hosting account or API key is needed.

`npm run build` bundles a worker, fonts, icons and third-party notices into the page. It also sets the content security policy for the exact script and CSS in that build. Edit `web/src/` and rebuild. Hand-editing the generated HTML can prevent the app from starting.

If the shipped page changed, run `cp dist/index.html ../docs/index.html` from `web/` and include that file in your pull request. CI compares the committed page with both build outputs. Keep `docs/.nojekyll` in place.

## Trace a request through the code

| Question | Start here |
| --- | --- |
| Which files and requests can enter a report? | [Archive and folder reader](web/src/files.ts), [homepage](web/src/input.ts), [HAR filter](web/src/visit.ts) |
| Do the builds appear to belong together? | [Identity checks](web/src/identity.ts) |
| What might an older tab request after release? | [Markup and CSS](web/src/scan.ts), [JavaScript dependency graph](web/src/modules.ts) |
| What would a static host serve? | [Pages rules](web/src/pages.ts), [route checks](web/src/trace.ts) |
| Does a working link still open the expected page? | [Page matching](web/src/destination.ts), [positive and negative cases](web/tests/destination.test.mjs) |
| How does release timing change the result? | [Deployment positions](web/src/boundary.ts), [tests against exhaustive replay](web/tests/timings.test.mjs) |
| When would a new tab lose a file during rollback? | [Worked example](web/REHEARSAL.md), [reverse checks](web/src/rollback.ts), [overlap tests](web/tests/rollback.test.mjs) |
| Can a repair be exported safely? | [Worker session](web/src/worker.ts), [trial and patch](web/src/trial.ts), [real Chrome test](web/browser/old-tab.mjs) |

Keep the scan read-only. Never evaluate the selected site's JavaScript, fetch a URL from an input document, or render uploaded HTML in the app. Flag uncertainty when the static evidence is inconclusive. Include a regression test and a counterexample for changes to URL handling or dependency matching.

## Check the interface

Try a real folder, ZIP and deliberately mismatched site. Move the release with a keyboard. Open the offline app with `#rollback`, move each slider and check that the two switches stay in order. Return to Deployment and confirm that a forward repair leaves the old site unchanged. Check the first broken request and whether trial changes can be undone. Open the downloaded HTML offline. Test a short phone viewport, light and dark appearances and reduced motion. Confirm generated JSON and patches contain only the intended data.

## Python

From the repository root, run `python3 -m unittest discover -s tests -v`. The [Python checker](CLI.md) supports its own single-build workflow. Preserve its arguments, exit codes and JSON fields.

## Credits

Pathlift is [MIT licensed](LICENSE). The web app includes [Lucide](web/icons/LUCIDE-LICENSE.txt), [Instrument Sans](web/fonts/OFL.txt) and [JetBrains Mono](web/fonts/jetbrains-mono-OFL.txt). The generated app includes their terms and the notices for bundled JavaScript dependencies under **Guide**. Keep the original notices when redistributing.
