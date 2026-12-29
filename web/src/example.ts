import { defaults, configFor } from './config.ts';
import { readZip, zipFiles } from './files.ts';
import { parseVisit } from './visit.ts';
import { analyze } from './analyze.ts';
import type { Context } from './model.ts';

const origin = 'https://alder.example';
const utf8 = new TextEncoder();
export const samplePaths = [
  '/',
  '/assets/site.css',
  '/book/',
  '/assets/seats.39a1dc8f.js',
  '/confirmed/',
];
const types = ['document', 'stylesheet', 'document', 'script', 'document'];

export function sampleVisit() {
  const entries = samplePaths.map((path, i) => ({
    startedDateTime: new Date(Date.UTC(2026, 4, 20, 11, 0, i)).toISOString(),
    time: 40,
    request: {
      method: 'GET',
      url: origin + path,
      httpVersion: 'HTTP/2',
      cookies: [],
      headers: [],
      queryString: [],
      headersSize: -1,
      bodySize: 0,
    },
    response: {
      status: 200,
      statusText: 'OK',
      httpVersion: 'HTTP/2',
      cookies: [],
      headers: [],
      headersSize: -1,
      bodySize: -1,
      redirectURL: '',
      content: {
        size: 0,
        mimeType:
          types[i] === 'document'
            ? 'text/html'
            : types[i] === 'script'
              ? 'text/javascript'
              : 'text/css',
      },
    },
    cache: {},
    timings: { send: 0, wait: 35, receive: 5 },
    _resourceType: types[i],
  }));
  return JSON.stringify(
    {
      log: { version: '1.2', creator: { name: 'Pathlift fictional trip', version: '1' }, entries },
    },
    null,
    2
  );
}

export function sampleBuild(prior: boolean) {
  const pricing = prior ? '/tickets/' : '/fares/';
  const modulePath = prior ? samplePaths[3] : '/assets/seats.91edb672.js';
  const files = new Map<string, Uint8Array>();
  function save(path: string, text: string) {
    files.set(path, utf8.encode(text));
  }
  function page(path: string, title: string, body: string) {
    save(
      path,
      '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">\n' +
        '<title>' +
        title +
        ' · Alder Ferry</title><meta property="og:site_name" content="Alder Ferry">\n' +
        '<link rel="stylesheet" href="/assets/site.css">\n<main><a href="/">Alder Ferry</a><h1>' +
        title +
        '</h1>\n' +
        body +
        '</main></html>\n'
    );
  }
  page(
    'index.html',
    'Island crossings',
    '<p>Daily departures from the old harbour.</p>\n<a href="' +
      pricing +
      '">Fares</a> · <a href="/book/">Book a crossing</a>'
  );
  page(
    pricing.slice(1) + 'index.html',
    'Fares',
    '<p>One adult, one way · £8</p><a href="/book/">Choose a seat</a>'
  );
  page(
    'book/index.html',
    'Book a crossing',
    '<button id="select">Check available seats</button><div id="list"></div>\n' +
      '<script type="module">document.querySelector("#select").onclick = async () => {\n' +
      'const {seats} = await import("' +
      modulePath +
      '");\n' +
      'document.querySelector("#list").textContent = seats;\n' +
      '}</script>\n<a href="/confirmed/">Confirm booking</a>'
  );
  page('confirmed/index.html', 'Your crossing', '<p>Arrive 20 minutes before departure.</p>');
  page('404.html', 'Crossing not found', '<a href="/">View departures</a>');
  save(
    'assets/site.css',
    'body{font:1.1rem/1.65 system-ui;color:#162a42;background:#f7fafc}main{margin:10vh auto;padding:1rem;max-width:32rem}button{font:inherit;padding:.5rem 1rem}a{color:#0f5693}\n'
  );
  save(
    modulePath.slice(1),
    'export const seats = "' + (prior ? 'Upper deck, seats 6–10' : 'Upper deck, seats 4–9') + '"\n'
  );
  return files;
}
export async function exampleFiles() {
  const old = sampleBuild(true);
  const next = sampleBuild(false);
  return {
    previous: await zipFiles(old),
    candidate: await zipFiles(next),
    recording: sampleVisit(),
    old,
  };
}
export function zipFile(b: Uint8Array, name: string) {
  return new File([new Uint8Array(b)], name, { type: 'application/zip' });
}

export async function example(): Promise<{ ctx: Context; files: File[] }> {
  const data = await exampleFiles();
  const settings = { ...defaults, address: origin };
  const config = configFor(settings.address, settings.host);
  const files = [zipFile(data.previous, 'alder-v1.zip')];
  const old = await readZip(files[0]),
    next = await readZip(zipFile(data.candidate, 'alder-v2.zip'));
  const ctx: Context = {
    config,
    settings,
    demo: true,
    task: 'compare',
    old: { site: old, scan: analyze(old, config) },
    next: { site: next, scan: analyze(next, config) },
    visit: parseVisit(data.recording, config),
  };
  return { ctx, files };
}
