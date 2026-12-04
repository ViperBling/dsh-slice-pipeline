/**
 * The folder that holds project-local modules must be one answer for a whole repository: the real git
 * top level plus `AIOut`, whichever directory of that repository a caller stands in.
 *
 * These cases use a real temporary git repository, because the answer is git's own top level and a
 * stand-in would not prove anything.
 */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { pathKey } from '../lib/slice-module/fs-utils.js'
import { PRODUCT_ROOT_NAME, projectModulesRoot } from '../lib/slice-module/module-layout.js'
import { initRepo, tempDir } from './helpers/slice-module.js'

test('projectModulesRoot names the AIOut folder of the repository', async (t) => {
  const base = await tempDir(t, 'project-local-root-')
  const repo = await initRepo(join(base, 'product'))
  const actual = await projectModulesRoot(repo)
  // One repository can be reachable through more than one spelling (drive letter case, a temp folder
  // that is a link), so identity is compared the way this module compares places, and the shape of the
  // answer is checked on top of that.
  assert.equal(pathKey(actual), pathKey(join(repo, PRODUCT_ROOT_NAME)))
  assert.equal(actual.endsWith(`/${PRODUCT_ROOT_NAME}`), true)
  assert.equal(actual.includes('\\'), false)
  assert.equal(actual.endsWith('/'), false)
})

test('projectModulesRoot answers the same folder for a directory inside the repository', async (t) => {
  const base = await tempDir(t, 'project-local-root-')
  const repo = await initRepo(join(base, 'product'))
  const nested = join(repo, 'src', 'deep')
  await mkdir(nested, { recursive: true })
  assert.equal(await projectModulesRoot(nested), await projectModulesRoot(repo))
})

test('projectModulesRoot answers nothing for an empty workspace', async () => {
  assert.equal(await projectModulesRoot(''), '')
})
