#!/usr/bin/env node
// Copies the pure (browser-safe) modules of src/ into web/src/ so the viewer can be deployed as a
// folder of static files with no build step. The copies are generated: edit src/, then run
//
//   node scripts/sync-web.mjs           write the copies
//   node scripts/sync-web.mjs --check   exit 1 if a copy is stale (the test suite runs this check)
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** [source in src/, copy in web/src/] */
export const WEB_MODULES = [
  ['hash.mjs', 'hash.js'],
  ['util.mjs', 'core/util.js'],
  ['prompts.mjs', 'core/prompts.js'],
  ['compass.mjs', 'core/compass.js'],
  ['eras.mjs', 'core/eras.js'],
  ['heatmap.mjs', 'core/heatmap.js'],
  ['roast.mjs', 'core/roast.js'],
  ['rhythm.mjs', 'core/rhythm.js'],
  ['economy.mjs', 'core/economy.js'],
  ['awards.mjs', 'core/awards.js'],
];

/** The browser copy of one source module: same code, `.js` import specifiers, a generated-file banner. */
export function webCopy(sourceName) {
  const code = readFileSync(join(ROOT, 'src', sourceName), 'utf8');
  if (/from\s+'node:|require\(/.test(code)) throw new Error(`${sourceName} uses Node APIs and cannot run in the browser`);
  return `// GENERATED from src/${sourceName} by scripts/sync-web.mjs. Do not edit: change the source and re-run.\n${code.replace(/(from\s+'\.\/[\w-]+)\.mjs'/g, "$1.js'")}`;
}

/** Names of copies that differ from their source. */
export function staleCopies() {
  return WEB_MODULES.filter(([src, out]) => {
    const file = join(ROOT, 'web/src', out);
    return !existsSync(file) || readFileSync(file, 'utf8') !== webCopy(src);
  }).map(([, out]) => out);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const stale = staleCopies();
    if (stale.length) {
      console.error(`stale web copies: ${stale.join(', ')}. Run: node scripts/sync-web.mjs`);
      process.exit(1);
    }
    console.log('web copies are up to date');
  } else {
    for (const [src, out] of WEB_MODULES) {
      const file = join(ROOT, 'web/src', out);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, webCopy(src));
      console.log(`web/src/${out}`);
    }
  }
}
