import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const pkg = JSON.parse(read('package.json'))

test('package metadata', () => {
  assert.equal(pkg.version, '0.14.0')
  assert.match(pkg.description, /3 个 Skill/)
  assert.equal(pkg.scripts?.test, 'node --test "test/**/*.test.js"')
  assert.deepEqual(pkg.files, [
    'lib', 'skills', 'docs/INDEX.md', 'docs/global-agents-entry.md',
    'docs/module', 'docs/patch-delivery', 'docs/review', 'docs/diagrams', 'docs/shared',
    'cordis.patch.yml', 'README.md', 'LICENSE'
  ])
  assert.ok(pkg.files.includes('docs/module'))
  assert.ok(!pkg.files.some((file) => file.includes('superpowers')))
})

test('README documents three skills, settings and migration', () => {
  const readme = read('README.md')
  for (const skill of ['slice-module', 'slice-review', 'slice-diagrams']) {
    assert.ok(readme.includes(skill), `README must mention ${skill}`)
  }
  for (const term of [
    'modules', '迁移到新机器', 'global-agents-entry.md', '~/.dsh/AGENTS.md',
    '回滚', 'aiOutRoot', 'reviewTiers', 'reviewStandard', 'slice_module'
  ]) {
    assert.ok(readme.includes(term), `README must mention ${term}`)
  }
  assert.match(readme, /dsh-tui/)
  assert.match(readme, /Desktop|desktop/)
})
