// Minimal npm-ci input for the mounted Router. Reuse the root pnpm
// resolution, including integrity, without installing the unrelated fleet.
// The small, closed v9 subset below must be reviewed on a graph change.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.argv[2]
const versions = {
  '@deepseek-ai/schemastery': '3.18.5',
  '@deepseek-ai/cosmokit': '1.8.6',
  '@standard-schema/spec': '1.1.0',
}
const [importers, packages, snapshots] = readFileSync('pnpm-lock.yaml', 'utf8').split(/\n(?:packages|snapshots):\n/)
assert.match(importers, /^lockfileVersion: '9\.0'/)
assert.match(importers, /'@deepseek-ai\/schemastery':\n +specifier: [^\n]+\n +version: 3\.18\.5\n/)
const manifest = { name: 'router-check', private: true, version: '1.0.0', dependencies: versions }
const entries = { '': manifest }
for (const [name, version] of Object.entries(versions)) {
  const key = "  '" + name + '@' + version + "':"
  const block = packages.split('\n\n').find(s => s.trimStart().startsWith(key.trimStart()))
  const integrity = block?.match(/resolution: \{integrity: (sha512-[A-Za-z0-9+/]{86}==)\}/)?.[1]
  assert.ok(integrity, 'unresolved root lock entry for ' + name)
  const deps = Object.entries(versions).slice(1).map(([p, v]) => "      '" + p + "': " + v)
  const expected = name.endsWith('/schemastery') ? [key, '    dependencies:', ...deps].join('\n') : key + ' {}'
  assert.ok(snapshots.split('\n\n').some(s => s.trim() === expected.trim()), 'peer graph changed for ' + name)
  const resolved = 'https://registry.npmjs.org/' + name + '/-/' + name.split('/')[1] + '-' + version + '.tgz'
  entries['node_modules/' + name] = { version, integrity, resolved }
}
mkdirSync(dir)
writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, requires: true, packages: entries }))
