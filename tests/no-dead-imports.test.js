// An import nothing uses is dead weight a reader has to carry: it suggests a module is involved when it is not, and a
// rename never reaches it. This walks the tree and fails on any. The sweep that wrote it found 21, across src/, shared/,
// agent/ and scripts/ — including a `crypto` import in the server and four names in a goal route.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const walk = dir => fs.readdirSync(path.join(root, dir), {withFileTypes: true}).flatMap(entry =>
  entry.isDirectory() ? walk(path.join(dir, entry.name)) : (/\.(m?js)$/.test(entry.name) ? [path.join(dir, entry.name)] : []));

test('no import names a binding the file never uses', () => {
  const dead = [];
  for (const file of ['shared', 'src', 'agent', 'scripts'].flatMap(walk)) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    // An import statement may span lines: from `import` to `from '…'`.
    for (const m of source.matchAll(/^import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"];?$/gm)) {
      const clause = m[1], rest = source.replace(m[0], '');
      const names = [];
      const named = /^([A-Za-z_$][\w$]*)/.exec(clause);
      if (named) names.push(named[1]);
      for (const group of clause.matchAll(/\{([^}]*)\}/g)) {
        for (const part of group[1].split(',')) {
          const name = part.trim().split(/\s+as\s+/).pop()?.trim();
          if (name && /^[A-Za-z_$][\w$]*$/.test(name)) names.push(name);
        }
      }
      for (const name of names) if (!new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\b`).test(rest)) dead.push(`${file}: ${name} (from ${m[2]})`);
    }
  }
  assert.deepEqual(dead.sort(), [], 'an unused import is noise a reader pays for');
});
