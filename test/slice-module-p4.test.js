import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createChange, isUnicodeServer, parseForm, parseZtag, p4Info, p4Opened, p4Settings, readChange, runP4,
  setChangeDescription
} from '../lib/slice-module/p4.js'
import {
  checkP4Changes, classifyFile, clDescription, codeExtensionsOf, inScopeWithMeta, withMetaCompanions,
  DEFAULT_P4_CODE_EXTENSIONS
} from '../lib/slice-module/p4-rules.js'

const FAKE_P4 = fileURLToPath(new URL('./helpers/fake-p4.js', import.meta.url))

/** State file content the fake p4 starts from. */
function baseState(overrides = {}) {
  return {
    info: {
      clientName: 'test-client', clientRoot: 'C:\\fake\\client root',
      unicode: 'enabled', clientCase: 'insensitive'
    },
    opened: [],
    changes: { default: { status: 'pending', description: [], files: [] } },
    nextChange: 20,
    calls: [],
    ...overrides
  }
}

/** Temp workspace plus fake-p4 settings. */
async function setup(t, state) {
  const dir = await mkdtemp(join(tmpdir(), 'slice-p4-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const statePath = join(dir, 'state.json')
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`)
  const root = join(dir, 'workspace')
  await mkdir(root, { recursive: true })
  const workspace = {
    name: 'main',
    root,
    p4: { client: 'test-client', clientRoot: root, charset: 'utf8', port: null, user: null }
  }
  const settings = p4Settings(workspace, {
    bin: process.execPath,
    prefixArgs: [FAKE_P4],
    env: { FAKE_P4_STATE: statePath }
  })
  return {
    dir,
    root,
    statePath,
    workspace,
    settings,
    readState: async () => JSON.parse(await readFile(statePath, 'utf8'))
  }
}

test('p4Settings builds the global arguments and honours the test override', () => {
  const workspace = { root: 'C:/work', p4: { client: 'cli', charset: 'utf8', port: '1666', user: 'me' } }
  const settings = p4Settings(workspace, { bin: 'C:/p4.exe', prefixArgs: ['-x'], env: { A: '1' } })
  assert.equal(settings.bin, 'C:/p4.exe')
  assert.deepEqual(settings.prefixArgs, ['-x'])
  assert.deepEqual(settings.env, { A: '1' })
  assert.equal(settings.cwd, 'C:/work')
  assert.deepEqual(settings.globalArgs, ['-c', 'cli', '-C', 'utf8', '-p', '1666', '-u', 'me'])
  const plain = p4Settings({ root: 'C:/work', p4: { client: 'cli' } })
  assert.equal(plain.bin, 'p4')
  assert.deepEqual(plain.prefixArgs, [])
  assert.deepEqual(plain.env, {})
  assert.deepEqual(plain.globalArgs, ['-c', 'cli'])
})

test('runP4 can return raw stdout bytes for a non-UTF-8 server', async () => {
  const raw = Buffer.from([0xc4, 0xe3, 0xba, 0xc3])
  const settings = {
    bin: process.execPath,
    prefixArgs: ['-e', `process.stdout.write(Buffer.from('${raw.toString('base64')}', 'base64'))`],
    env: {},
    globalArgs: [],
    cwd: process.cwd()
  }
  const bufferResult = await runP4(settings, ['info'], { encoding: 'buffer' })
  assert.equal(Buffer.isBuffer(bufferResult.stdout), true)
  assert.deepEqual([...bufferResult.stdout], [...raw])
  const textResult = await runP4(settings, ['info'])
  assert.equal(typeof textResult.stdout, 'string')
  assert.notEqual(textResult.stdout.length, bufferResult.stdout.length)
})

test('parseZtag skips non-record lines and separates records on blank lines', () => {
  const text = [
    '... clientName test-client',
    '... clientRoot C:\\fake\\client root',
    '',
    'transportInfo: 1 1 0',
    '',
    '... clientName second',
    ''
  ].join('\n')
  assert.deepEqual(parseZtag(text), [
    { clientName: 'test-client', clientRoot: 'C:\\fake\\client root' },
    { clientName: 'second' }
  ])
})

test('p4Info reads the fake server fields and normalizes slashes', async (t) => {
  const { settings, readState } = await setup(t, baseState())
  const info = await p4Info(settings)
  assert.deepEqual(info, {
    clientName: 'test-client', clientRoot: 'C:/fake/client root',
    unicode: 'enabled', clientCase: 'insensitive'
  })
  const state = await readState()
  assert.equal(state.calls.length, 1)
  assert.deepEqual(state.calls[0].slice(0, 4), ['-c', 'test-client', '-C', 'utf8'])
  assert.deepEqual(state.calls[0].slice(4), ['-ztag', 'info'])
})

test('isUnicodeServer only accepts unicode-enabled servers', () => {
  assert.equal(isUnicodeServer({ unicode: 'enabled' }), true)
  assert.equal(isUnicodeServer({ unicode: 'ENABLED' }), true)
  assert.equal(isUnicodeServer({ unicode: 'disabled' }), false)
  assert.equal(isUnicodeServer({ unicode: '' }), false)
  assert.equal(isUnicodeServer({}), false)
})

test('runP4 rejects commands outside the small plugin whitelist', async (t) => {
  const { settings } = await setup(t, baseState())
  assert.throws(() => runP4(settings, ['sync']), /插件不执行 p4 sync/)
  assert.throws(() => runP4(settings, ['change', '-d', '12']), /插件不执行 p4 change -d 12/)
  assert.throws(() => runP4(settings, []), /插件不执行 p4 （空命令）/)
  assert.throws(() => runP4(settings, ['revert', 'src/a.cs']), /插件不执行 p4 revert src\/a\.cs/)
})

test('runP4 allows the revert action commands and still rejects every unsafe variant', async (t) => {
  const { settings } = await setup(t, baseState())
  // Both calls reach the fake p4: it rejects `print`/`revert` with exit 1, which proves the
  // whitelist let them through (a block would throw a `插件不执行` error instead).
  await assert.rejects(() => runP4(settings, ['print', '-q', 'src/a.cs#have']), (error) => !/插件不执行/.test(error.message))
  await assert.rejects(
    () => runP4(settings, ['revert', '-k', '-c', '100', 'src/a.cs']),
    (error) => !/插件不执行/.test(error.message)
  )
  // The destructive form is not on the list at all: the action only ever needs `-k`.
  assert.throws(() => runP4(settings, ['revert', '-c', '100', 'src/a.cs']), /插件不执行 p4 revert/)
  assert.throws(() => runP4(settings, ['revert', 'src/a.cs']), /插件不执行 p4 revert src\/a\.cs/)
  assert.throws(() => runP4(settings, ['revert', '-k', '-c', 'no-number', 'src/a.cs']), /插件不执行 p4 revert/)
  assert.throws(() => runP4(settings, ['sync']), /插件不执行 p4 sync/)
  assert.throws(() => runP4(settings, ['print', '-q', '-o', 'x', 'y']), /插件不执行 p4 print/)
  assert.throws(() => runP4(settings, ['print', '-q', 'src/a.cs']), /插件不执行 p4 print/)
  assert.throws(() => runP4(settings, ['revert', '-k', '-c', '1', '//depot/a.cs']), /插件不执行 p4 revert/)
  assert.throws(() => runP4(settings, ['revert', '-k', '-c', '1', 'src/*.cs']), /插件不执行 p4 revert/)
  assert.throws(() => runP4(settings, ['revert', '-f', '-k', '-c', '1', 'src/a.cs']), /插件不执行 p4 revert/)
})

test('runP4 maps a failing allowed command and a missing binary to readable errors', async (t) => {
  const { settings } = await setup(t, baseState({ infoError: 'Connect to server failed; check $P4PORT.' }))
  await assert.rejects(() => runP4(settings, ['-ztag', 'info']), /p4 -ztag info 失败：Connect to server failed/)
  const missing = { ...settings, bin: 'definitely-not-a-p4-binary' }
  await assert.rejects(() => runP4(missing, ['info']), /找不到 p4 命令/)
})

test('runP4 with stdin input rejects cleanly when p4 cannot start', async () => {
  const settings = {
    bin: 'definitely-not-a-p4-binary', prefixArgs: [], env: {}, globalArgs: [], cwd: process.cwd()
  }
  await assert.rejects(() => runP4(settings, ['change', '-i'], { input: 'Change:\n' }), /找不到 p4 命令/)
})

test('runP4 kills a command that runs past its timeout', async () => {
  const settings = {
    bin: process.execPath,
    prefixArgs: ['-e', 'setTimeout(() => {}, 5000)'],
    env: {},
    globalArgs: [],
    cwd: process.cwd()
  }
  await assert.rejects(() => runP4(settings, ['info'], { timeoutMs: 50 }), /p4 命令超时/)
})

test('p4Opened converts client paths, decodes escapes and drops outside paths', async (t) => {
  const { settings, workspace } = await setup(t, baseState({
    opened: [
      {
        depotFile: '//depot/src/a%40b%23c.cs', clientFile: '//test-client/src/a%40b%23c.cs',
        action: 'edit', change: '12'
      },
      { depotFile: '//depot/b.cs', clientFile: '//test-client/b.cs', action: 'add', change: 'default' },
      { depotFile: '//depot/out/c.cs', clientFile: '//test-client/../../out/c.cs', action: 'edit', change: '12' }
    ]
  }))
  const opened = await p4Opened(settings, workspace)
  assert.equal(opened[0].rel, 'src/a@b#c.cs')
  assert.equal(opened[0].change, '12')
  assert.equal(opened[0].action, 'edit')
  assert.equal(opened[1].rel, 'b.cs')
  assert.equal(opened[1].change, 'default')
  assert.equal(opened[2].rel, null)
})

test('parseForm splits blocks, drops comments and strips one leading tab', () => {
  const form = [
    'Change: 12', '', 'Client: cli', '', 'Status: pending', '',
    'Description:', '\t第一行', '\t第二行', '',
    'Files:', '\t//depot/a.cs', '# a comment', ''
  ].join('\n')
  const blocks = parseForm(form)
  assert.deepEqual(blocks.map((block) => block.name), ['Change', 'Client', 'Status', 'Description', 'Files'])
  assert.deepEqual(blocks.find((block) => block.name === 'Description').lines, ['第一行', '第二行'])
  assert.deepEqual(blocks.find((block) => block.name === 'Files').lines, ['//depot/a.cs'])
})

test('readChange reports the status and description, and a missing change as not ok', async (t) => {
  const { settings } = await setup(t, baseState({
    changes: { default: { status: 'pending', description: [], files: [] }, 12: { status: 'pending', description: ['说明'], files: [] } }
  }))
  assert.deepEqual(await readChange(settings, 12), { ok: true, status: 'pending', description: ['说明'] })
  assert.deepEqual(await readChange(settings, 99), { ok: false })
})

test('readChange throws on a server or login failure instead of reporting a missing CL', async (t) => {
  const { settings } = await setup(t, baseState({
    changeError: 'Connect to server failed; check $P4PORT.',
    changes: { default: { status: 'pending', description: [], files: [] }, 12: { status: 'pending', description: [], files: [] } }
  }))
  await assert.rejects(() => readChange(settings, 12), /Connect to server failed/)
})

test('createChange sends a form without Files and returns the new number', async (t) => {
  const { settings, readState } = await setup(t, baseState({
    changes: { default: { status: 'pending', description: [], files: ['//depot/default.cs'] } }
  }))
  const number = await createChange(settings, ['模块标题', '', '目标：跑通'])
  assert.equal(number, 20)
  const state = await readState()
  assert.deepEqual(state.changes['20'].description, ['模块标题', '', '目标：跑通'])
  assert.deepEqual(state.changes['20'].files, [])
  assert.deepEqual(state.changes.default.files, ['//depot/default.cs'])
  assert.doesNotMatch(state.lastInput, /^Files:/m)
  assert.equal(state.calls.some((call) => call.slice(-2).join(' ') === 'change -i'), true)
})

test('setChangeDescription keeps the Files block and updates the description', async (t) => {
  const { settings, readState } = await setup(t, baseState({
    opened: [{ depotFile: '//depot/a.cs', clientFile: '//test-client/a.cs', action: 'edit', change: '12' }],
    changes: {
      default: { status: 'pending', description: [], files: [] },
      12: { status: 'pending', description: ['旧说明'], files: ['//depot/a.cs'] }
    }
  }))
  await setChangeDescription(settings, 12, ['新说明'])
  const state = await readState()
  assert.deepEqual(state.changes['12'].description, ['新说明'])
  assert.deepEqual(state.changes['12'].files, ['//depot/a.cs'])
  assert.match(state.lastInput, /^Files:/m)
  assert.match(state.lastInput, /\/\/depot\/a\.cs/)
  assert.equal(state.opened[0].change, '12')
})

test('code extension helpers read the config and add .meta companions', () => {
  assert.deepEqual(codeExtensionsOf({}), DEFAULT_P4_CODE_EXTENSIONS)
  assert.deepEqual(codeExtensionsOf({ p4CodeExtensions: ['.CS', '.Meta'] }), ['.cs', '.meta'])
  assert.deepEqual(
    withMetaCompanions(['lib/a.cs', 'assets/', 'lib/a.cs']),
    ['lib/a.cs', 'lib/a.cs.meta', 'assets/', 'assets.meta']
  )
})

test('inScopeWithMeta accepts files, folders and their .meta companions', () => {
  const scope = ['lib/', 'Assets/Editor/']
  assert.equal(inScopeWithMeta('lib/a.cs', scope), true)
  assert.equal(inScopeWithMeta('lib/a.cs.meta', scope), true)
  assert.equal(inScopeWithMeta('lib.meta', scope), true)
  assert.equal(inScopeWithMeta('Assets/Editor/Tool.cs.meta', scope), true)
  assert.equal(inScopeWithMeta('docs/readme.md', scope), false)
  assert.equal(inScopeWithMeta('docs/readme.md.meta', scope), false)
})

test('classifyFile separates code, .meta and other files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slice-p4-classify-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'a.cs'), '')
  await writeFile(join(dir, 'a.cs.meta'), '')
  await writeFile(join(dir, 'pic.png'), '')
  await mkdir(join(dir, 'v1.2'), { recursive: true })
  const options = { root: dir, codeExtensions: ['.cs'] }
  assert.equal(await classifyFile('a.cs', options), 'code')
  assert.equal(await classifyFile('a.cs.meta', options), 'meta')
  assert.equal(await classifyFile('pic.png', options), 'other')
  assert.equal(await classifyFile('readme.meta', options), 'meta')
  assert.equal(await classifyFile('v1.2.meta', options), 'meta')
  assert.equal(await classifyFile('missing.png.meta', options), 'other')
})

test('checkP4Changes reports the five outcomes and the two hints', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slice-p4-rules-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'lib'), { recursive: true })
  await writeFile(join(dir, 'lib/a.cs'), '')
  await writeFile(join(dir, 'lib/b.cs'), '')
  const common = { moduleCl: 12, root: dir, scope: ['lib/'], codeExtensions: ['.cs'] }
  const run = (changes, opened) => checkP4Changes({ ...common, changes, opened })

  const other = await run([{ status: 'M', path: 'Assets/Scene.unity' }], [])
  assert.match(other.failures[0], /改了非代码文件 Assets\/Scene\.unity/)

  const notOpened = await run([{ status: 'M', path: 'lib/a.cs' }], [])
  assert.match(notOpened.failures[0], /改了但没有 check out 到模块 CL 12/)

  const onDefault = await run(
    [{ status: 'M', path: 'lib/a.cs' }],
    [{ rel: 'lib/a.cs', action: 'edit', change: 'default' }]
  )
  assert.match(onDefault.failures[0], /开在 default CL 里/)

  const otherCl = await run(
    [{ status: 'M', path: 'lib/a.cs' }],
    [{ rel: 'lib/a.cs', action: 'edit', change: '7' }]
  )
  assert.deepEqual(otherCl.failures, [])
  assert.match(otherCl.stops[0], /已经在 CL 7 里/)

  const mismatch = await run(
    [{ status: 'A', path: 'lib/a.cs' }],
    [{ rel: 'lib/a.cs', action: 'edit', change: '12' }]
  )
  assert.match(mismatch.failures[0], /P4 操作是 edit/)

  const passed = await run(
    [{ status: 'M', path: 'lib/a.cs' }],
    [{ rel: 'lib/a.cs', action: 'edit', change: '12' }]
  )
  assert.deepEqual(passed.failures, [])
  assert.deepEqual(passed.stops, [])

  const missingMeta = await run(
    [{ status: 'A', path: 'lib/new.cs' }],
    [{ rel: 'lib/new.cs', action: 'add', change: '12' }]
  )
  assert.deepEqual(missingMeta.failures, [])
  assert.equal(missingMeta.hints.some((hint) => hint.includes('还没有 .meta')), true)
  await writeFile(join(dir, 'lib/new.cs.meta'), '')
  const withMeta = await run(
    [{ status: 'A', path: 'lib/new.cs' }],
    [{ rel: 'lib/new.cs', action: 'add', change: '12' }]
  )
  assert.equal(withMeta.hints.some((hint) => hint.includes('还没有 .meta')), false)

  const openedNotChanged = await run([], [{ rel: 'lib/b.cs', action: 'edit', change: '12' }])
  assert.equal(openedNotChanged.hints.some((hint) => hint.includes('check out 了但没改')), true)
  const outsideScope = await run([], [{ rel: 'docs/readme.md', action: 'edit', change: '12' }])
  assert.equal(outsideScope.hints.some((hint) => hint.includes('check out 了但没改')), false)
})

test('a deleted folder whose name contains a dot keeps its .meta classified as meta', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slice-p4-folder-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const opened = [
    { rel: 'Plugins/v1.2.meta', action: 'delete', change: '12' },
    { rel: 'Plugins/v1.2/a.cs', action: 'delete', change: '12' }
  ]
  const common = { opened, moduleCl: 12, root: dir, scope: ['Plugins/'], codeExtensions: ['.cs'] }
  const withChild = await checkP4Changes({
    ...common,
    changes: [{ status: 'D', path: 'Plugins/v1.2.meta' }, { status: 'D', path: 'Plugins/v1.2/a.cs' }]
  })
  assert.deepEqual(withChild.failures, [])
  assert.deepEqual(withChild.stops, [])
  const alone = await checkP4Changes({
    ...common,
    changes: [{ status: 'D', path: 'Plugins/v1.2.meta' }]
  })
  assert.match(alone.failures[0], /改了非代码文件 Plugins\/v1\.2\.meta/)
})

test('clDescription indents a Slice line that continues on another line', () => {
  const module = {
    title: '演示模块',
    contract: { goal: '让流程跑通', decisions: [] },
    slices: [{ id: 'S01', title: '第一步', delivers: '第一行\n第二行' }],
    cls: { main: { files: { 'lib/a.cs': ['S01'] } } }
  }
  const result = clDescription(module, 'main', module.slices[0])
  assert.equal(result.removedLines, 0)
  assert.ok(result.text.includes('- 第一步：第一行'))
  assert.ok(result.text.includes('  第二行'))
})

test('clDescription lists the delivered slices and drops lines with internal numbers', () => {
  const module = {
    title: '演示模块',
    contract: { goal: '让流程跑通', decisions: [{ id: 'D03', text: 'x', reason: 'y' }] },
    slices: [
      { id: 'S01', title: 'S01 第一次改造', delivers: '先把骨架搭起来' },
      { id: 'S02', title: '第二步', delivers: '把报告做出来' }
    ],
    cls: { main: { files: { 'lib/a.cs': ['S01'] } } }
  }
  const current = module.slices[1]
  const result = clDescription(module, 'main', current)
  assert.equal(result.removedLines, 1)
  assert.ok(result.text.includes('演示模块'))
  assert.ok(result.text.includes('目标：让流程跑通'))
  assert.ok(result.text.includes('这个 CL 包含'))
  assert.ok(result.text.includes('- 第二步：把报告做出来'))
  assert.equal(result.text.includes('S01'), false)
})

test('clDescription keeps every line separate when a field contains newlines', () => {
  const module = {
    title: '渲染模块重构',
    contract: { goal: '把渲染流程拆干净\n第二行目标', decisions: [] },
    slices: [
      { id: 'S01', title: '状态骨架', delivers: '先把骨架搭起来\n后面接 S02 的报告' },
      { id: 'S02', title: '报告 S02 版', delivers: '把报告做出来' }
    ],
    cls: { main: { files: { 'lib/a.cs': ['S01'] } } }
  }
  const result = clDescription(module, 'main', module.slices[1])
  assert.equal(result.removedLines, 2)
  assert.ok(result.text.includes('目标：把渲染流程拆干净'))
  assert.ok(result.text.includes('第二行目标'))
  assert.ok(result.text.includes('- 状态骨架：先把骨架搭起来'))
  assert.equal(result.text.includes('S02'), false)
  assert.equal(result.text.split('\n').some((line) => line.includes('\n')), false)
})

test('clDescription honours the number-leak exceptions added through decisions', () => {
  const module = {
    title: '演示模块',
    contract: {
      goal: '让流程跑通',
      decisions: [{ id: 'D24', text: 'D24_UNORM 是格式名', leakExceptions: ['D24_UNORM'] }]
    },
    slices: [{ id: 'S01', title: '第一步', delivers: '引入 D24_UNORM 格式' }],
    cls: { main: { files: { 'lib/a.cs': ['S01'] } } }
  }
  const result = clDescription(module, 'main', module.slices[0])
  assert.equal(result.removedLines, 0)
  assert.ok(result.text.includes('D24_UNORM'))
})
