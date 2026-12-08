import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { link, mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, isAbsolute, resolve, win32 } from 'node:path'
import { isAbsolutePath } from '../config.js'

/** Convert Windows separators to forward slashes; stored paths always use `/`. */
export function toSlash(value) {
  return String(value ?? '').replaceAll('\\', '/')
}

/**
 * The absolute spelling of a path, with the rules of the platform the path was written for.
 *
 * A Windows drive or UNC path that reaches a POSIX host is resolved with the Windows rules, so
 * `C:/m` stays `C:/m` instead of being joined onto the current directory. Every other path - every
 * path on Windows, and a POSIX path on POSIX - keeps the native `resolve`, so its spelling does not
 * change at all on Windows.
 * @param value - path to normalize
 * @returns the absolute path
 */
export function resolveAbsolute(value) {
  const text = toSlash(String(value ?? ''))
  // `isAbsolutePath` also accepts what the native `isAbsolute` already accepts, so this branch only
  // widens the answer for a path the host itself does not consider absolute.
  if (!isAbsolute(text) && isAbsolutePath(text)) return toSlash(win32.resolve(text))
  return resolve(text)
}

/**
 * Comparison key for a path: absolute, slash-normalized, and lowercased on
 * Windows so differently cased spellings of one directory share a key.
 * @param value - path to normalize
 * @returns the comparison key
 */
export function pathKey(value) {
  const text = toSlash(resolveAbsolute(value))
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/**
 * Whether `child` is `parent` itself or lives below it.
 * @param child - path to test
 * @param parent - containing directory
 * @returns true when `child` is inside (or equal to) `parent`
 */
export function isInside(child, parent) {
  const inner = pathKey(child)
  const outer = pathKey(parent)
  if (outer === '') return false
  const prefix = outer.endsWith('/') ? outer : `${outer}/`
  return inner === outer || inner.startsWith(prefix)
}

/**
 * Whether `value` is a safe workspace-relative path: not absolute, no `..`
 * segment, no empty segment, and not inside the private snapshot store.
 * A trailing slash is allowed because `scope` entries may name directories.
 * @param value - candidate path
 * @returns true when the path may be stored in `module.json`
 */
export function isSafeRelative(value) {
  if (typeof value !== 'string' || value === '') return false
  const text = toSlash(value)
  if (isAbsolutePath(text) || /^[A-Za-z]:/.test(text)) return false
  const trimmed = text.replace(/\/+$/, '')
  if (trimmed === '' || trimmed === '.') return false
  if (trimmed === '.snapshots' || trimmed.startsWith('.snapshots/')) return false
  return trimmed.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

/**
 * Whether a workspace-relative path falls inside the given scope list.
 * An entry ending with `/` covers everything below it; any other entry covers
 * the path itself or a directory of that name.
 * @param relPath - workspace-relative path
 * @param scope - scope entries from `module.json`
 * @returns true when the path is covered
 */
export function inScope(relPath, scope) {
  const text = toSlash(relPath)
  for (const item of Array.isArray(scope) ? scope : []) {
    const entry = toSlash(item)
    if (entry === '') continue
    if (entry.endsWith('/')) {
      if (text.startsWith(entry)) return true
      continue
    }
    if (text === entry || text.startsWith(`${entry}/`)) return true
  }
  return false
}

/**
 * Write bytes atomically: a temp file in the same directory, flushed to disk,
 * then a rename over the target. A failed write removes the temp file and rethrows.
 * @param filePath - target file
 * @param text - content to write
 * @param encoding - file encoding
 */
export async function writeTextAtomic(filePath, text, encoding = 'utf8') {
  const directory = dirname(filePath)
  await mkdir(directory, { recursive: true })
  const temp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  let handle = null
  try {
    handle = await open(temp, 'w')
    await handle.writeFile(text, encoding)
    await handle.sync()
    await handle.close()
    handle = null
    await rename(temp, filePath)
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => {})
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Write JSON atomically with two-space indentation and a trailing newline.
 * @param filePath - target file
 * @param value - JSON-serializable value
 */
export async function writeJsonAtomic(filePath, value) {
  await writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** Filesystem error codes that mean "this filesystem has no hard links". */
const NO_HARD_LINK = new Set(['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EINVAL'])

/** Error code used when a filesystem cannot publish a whole file without ever exposing a partial one. */
export const ATOMIC_EXCLUSIVE_UNSUPPORTED = 'ERR_ATOMIC_EXCLUSIVE_UNSUPPORTED'

/**
 * Write the whole content of a file next to its target, flushed to disk, and return the temporary path.
 * Nothing becomes visible at the target: this is the "prepare" half of an atomic replace, and the caller
 * decides separately, at the last possible moment, whether the replacement should really start.
 * @param targetPath - file the content is meant to replace
 * @param text - complete content
 * @param encoding - text encoding
 * @returns absolute path of the prepared temporary file
 */
export async function prepareTextFile(targetPath, text, encoding = 'utf8') {
  const directory = dirname(targetPath)
  await mkdir(directory, { recursive: true })
  const temp = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.ready`
  let handle = null
  try {
    handle = await open(temp, 'w')
    await handle.writeFile(text, encoding)
    await handle.sync()
    await handle.close()
    handle = null
    return temp
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => {})
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Remove a prepared file that will not be used. Never throws: a leftover temporary file is harmless and
 * must not turn a finished decision into a failure.
 * @param tempPath - value returned by `prepareTextFile`
 */
export function discardPreparedFile(tempPath) {
  try {
    rmSync(tempPath, { force: true })
  } catch {
    /* a temporary file that cannot be removed now is still harmless */
  }
}

/**
 * Create a file with its whole content in one step, and never replace an existing one.
 *
 * The content is written to a temporary file and then hard-linked into place, so a reader either finds
 * nothing at all or finds the complete file. There is deliberately **no** fallback to "create the name
 * first and write into it afterwards": that shape publishes an empty or half-written `module.json`, and
 * a process killed in the middle of it leaves a name that no later reader can parse and no later
 * `init` may replace. A filesystem that cannot do the atomic step is refused before anything is
 * created, with the reason and the thing to do about it.
 * @param filePath - target file; must not exist yet
 * @param text - complete content
 * @param encoding - text encoding
 * @throws an error with `code === 'EEXIST'` when the target already exists
 * @throws an error with `code === ATOMIC_EXCLUSIVE_UNSUPPORTED` when the filesystem cannot do this
 */
export async function writeTextExclusive(filePath, text, encoding = 'utf8') {
  const directory = dirname(filePath)
  await mkdir(directory, { recursive: true })
  const temp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  let handle = null
  try {
    handle = await open(temp, 'w')
    await handle.writeFile(text, encoding)
    await handle.sync()
    await handle.close()
    handle = null
    try {
      await link(temp, filePath)
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const conflict = new Error(`${filePath} 已经存在`)
        conflict.code = 'EEXIST'
        throw conflict
      }
      if (!NO_HARD_LINK.has(error?.code)) throw error
      // Nothing was created at the target path, so refusing here leaves the directory exactly as it
      // was: no empty file, no half-written document, nothing for a later reader to trip over.
      const unsupported = new Error(`${directory} 所在的文件系统不支持「一次写出完整文件、且不覆盖已有文件」`
        + `（建不了硬链接：${error?.code}）。插件在这种位置上无法保证 ${filePath} 永远不会以空文件或半截内容出现，`
        + '所以没有开始写，目录里也没有留下任何东西。请把这个模块目录放到 NTFS、ext4、APFS 这类支持硬链接的卷上'
        + '（网络盘请映射成支持硬链接的共享），再把已有的模块目录整体搬过去。')
      unsupported.code = ATOMIC_EXCLUSIVE_UNSUPPORTED
      unsupported.cause = error
      throw unsupported
    }
  } catch (error) {
    if (handle !== null) await handle.close().catch(() => {})
    throw error
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}