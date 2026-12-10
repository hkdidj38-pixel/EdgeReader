import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Actor } from 'apify';

assert.equal(process.env.APIFY_IS_AT_HOME, undefined);
assert.equal(Actor.isAtHome(), false);
assert.equal(process.env.APIFY_TOKEN, undefined);
assert.ok(process.env.APIFY_LOCAL_STORAGE_DIR, 'Use run-local.sh to provide isolated storage');
// The project's TypeScript source intentionally uses extensionless relative imports.
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL && specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
    const candidate = new URL(specifier + '.ts', context.parentURL);
    if (existsSync(candidate)) return next(candidate.href, context);
  }
  return next(specifier, context);
}});
const baseline = process.env.EDGEREADER_BASELINE_DIR ??
  fileURLToPath(new URL('../../../', import.meta.url));
const fromCore = (name) => import(pathToFileURL(resolve(baseline, 'src/core', name + '.ts')).href);
const { processDocument } = await fromCore('pipeline');
const { canonicalize } = await fromCore('url-policy');

const fixtures = [
  { url: 'https://example.com/doc', html: '<html lang="en"><head><title>EdgeReader Fixture</title></head><body><main><h1>Static extraction</h1><p>Deterministic evidence from an inline document.</p><a href="/guide">Read the guide</a></main></body></html>' },
  { url: 'ftp://example.com/doc', html: null },
  { url: 'https://example.com/missing', html: null },
];
// URLs are inert fixture labels. There is deliberately no transport or browser.
await Actor.init();
const rows = [];
for (const fixture of fixtures) {
  const target = canonicalize(fixture.url, false);
  if (target.error || !target.url) { rows.push({ kind: 'blocked' }); continue; }
  if (fixture.html === null) { rows.push({ kind: 'failed' }); continue; }
  const result = processDocument(fixture.html, target.url.href, 'utf-8', '2026-12-10T00:00:00.000Z');
  assert.match(result.markdown, /Deterministic evidence/);
  assert.equal(result.metadata.title, 'EdgeReader Fixture');
  assert.ok(result.actions.length >= 1);
  rows.push({ kind: 'success', title: result.metadata.title });
}
await Actor.pushData(rows);
const stored = await (await Actor.openDataset()).getData();
assert.deepEqual(stored.items, rows);
assert.deepEqual(stored.items.map(row => row.kind), ['success', 'blocked', 'failed']);
console.log(JSON.stringify({ node: process.version, rows: stored.items.map(row => row.kind), transport: 'none' }));
await Actor.exit();
