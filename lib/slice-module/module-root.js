/**
 * Turn an explicit `moduleDir`, or a `module` name plus the configured module root, into the
 * absolute module directory the actions work with. An explicit `moduleDir` keeps working exactly as
 * before and wins when both are given.
 */

import { basename, dirname, isAbsolute, join } from 'node:path'
import { DEFAULT_AI_OUT_ROOT, resolveAiOutRoot } from '../config.js'
import { toSlash } from './fs-utils.js'

/** Last path segment of a module directory: no separator, no `.`/`..`, no trailing dot, bounded length. */
export const MODULE_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9_-])?$/

/**
 * Device names Windows reserves in every directory: a directory of that name either cannot be
 * created or points at a device. The check is case-insensitive and also covers names with an
 * extension, because Windows resolves `nul.txt` to the same device as `nul`.
 */
export const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i

const PREFIX = 'slice_module：'

/** Throw a user-facing error; every message starts with the tool name. */
function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

/** Trimmed string value of a parameter, or '' when it is missing or not a string. */
function optionalText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The configured module root, falling back to the shipped default when the field is missing.
 * An empty string is a real setting that says "no root configured", so it is kept as is.
 */
function configuredRoot(config) {
  return resolveAiOutRoot(config?.aiOutRoot ?? DEFAULT_AI_OUT_ROOT)
}

/**
 * The directory every module lives in.
 * @param config - plugin config (`aiOutRoot` may be missing)
 * @param moduleDir - module directory in use; its parent is the root when none is configured
 * @returns the slash-normalized root, or '' when neither source provides one
 */
export function modulesRootOf(config, moduleDir) {
  const configured = configuredRoot(config)
  if (configured.path !== '') return configured.path
  const dir = optionalText(moduleDir).replace(/\/+$/, '')
  if (dir === '') return ''
  return toSlash(dirname(toSlash(dir)))
}

/**
 * Resolve the module directory of one tool call.
 * @param params - tool parameters (`moduleDir` and/or `module`)
 * @param config - plugin config
 * @returns the absolute module directory, with forward slashes
 * @throws an error starting with `slice_module：` when the parameters or the configured root are
 *   unusable
 */
export function resolveModuleDir(params, config) {
  const moduleDir = optionalText(params?.moduleDir)
  const module = optionalText(params?.module)
  if (moduleDir !== '') {
    if (!isAbsolute(moduleDir)) {
      fail('参数 moduleDir 必须是绝对路径，例如 C:/Users/songtao/Documents/AIOut/modules/模块名')
    }
    if (module !== '' && basename(toSlash(moduleDir)) !== module) {
      fail(`moduleDir 和 module 指的不是同一个模块：${moduleDir} 的最后一级不是 ${module}`)
    }
    return toSlash(moduleDir)
  }
  if (module === '') fail('需要 module（模块名）或 moduleDir（模块目录的绝对路径）')
  if (!MODULE_NAME.test(module)) {
    fail(`参数 module 不是合法的模块名：${module}；只填模块目录的最后一级名字，以字母或数字开头和结尾，只含字母、数字、点、下划线和短横线`)
  }
  if (WINDOWS_RESERVED_NAME.test(module)) {
    fail(`参数 module 不能是 Windows 的保留设备名：${module}`)
  }
  const root = configuredRoot(config)
  if (root.error !== null) fail(`插件设置里的模块根目录有误：${root.error}`)
  if (root.path === '') fail('插件设置里没有模块根目录（aiOutRoot），请传 moduleDir 绝对路径')
  return toSlash(join(root.path, module))
}
