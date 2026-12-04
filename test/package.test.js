import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
const pkg = JSON.parse(read('package.json'))

/** The files the fast script runs, in the order the script names them. */
const FAST_FILES = [
  'test/antigravity-cli.test.js',
  'test/antigravity-model-map.test.js',
  'test/claude-events-routes.test.js',
  'test/claude-sdk.test.js',
  'test/client-claude.test.js',
  'test/client.test.js',
  'test/config.test.js',
  'test/docs.test.js',
  'test/external-agent.test.js',
  'test/external-cli-discovery.test.js',
  'test/host-register.test.js',
  'test/inject.test.js',
  'test/model-arguments.test.js',
  'test/package.test.js',
  'test/paths.test.js',
  'test/review-package.test.js',
  'test/skills-files.test.js',
  'test/skills.test.js',
  'test/slice-module-codegraph.test.js',
  'test/slice-module-config.test.js',
  'test/slice-module-conflicts.test.js',
  'test/slice-module-focus.test.js',
  'test/slice-module-ids.test.js',
  'test/slice-module-include-order.test.js',
  'test/slice-module-issues.test.js',
  'test/slice-module-leak.test.js',
  'test/slice-module-p4.test.js',
  'test/slice-module-patch-order.test.js',
  'test/slice-module-run-command.test.js',
  'test/slice-module-snapshot-plain.test.js',
  'test/slice-module-store.test.js',
  'test/slice-module-taskbook.test.js',
  'test/slice-module-tool.test.js',
  'test/tool-schema.test.js',
  'test/tui.test.js'
]

test('package metadata', () => {
  assert.equal(pkg.version, '0.15.0')
  assert.match(pkg.description, /3 个 Skill/)
  assert.equal(pkg.scripts?.test, 'node --test --test-timeout=120000 "test/**/*.test.js"')
  const fastPrefix = 'node --test '
  const fast = pkg.scripts?.['test:fast'] ?? ''
  assert.ok(fast.startsWith(fastPrefix), `test:fast must be a node --test run: ${fast}`)
  assert.deepEqual(fast.slice(fastPrefix.length).split(' '), FAST_FILES)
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
