/**
 * hook 记录（`records/hooks.jsonl`）与插口模型：读设置、拼事件表、追加与读取运行记录。
 *
 * 记录读取坏行跳过、坏设置退回默认并给 warning；本模块不执行脚本。
 */
import { join } from 'node:path'

import { BUILTIN_ROWS, EVENTS } from '../hook-events.js'
import { dataPaths } from '../home.js'
import {
  HOOK_INTERVAL_DEFAULT,
  HOOK_TIMEOUT_CAP,
  defaultHooks,
  defaultSettings,
  resolveSettings,
} from '../settings.js'
import { has, hooksOp, messageOf, nonEmpty, stderrWarn } from './payload.js'

/** 记录文件：一行一次运行（JSON Lines）。 */
const HOOKS_RECORD_FILE = 'hooks.jsonl'
/** cursor 文件：处理过的 occurrence id。 */
const EVENTS_CURSOR_FILE = 'events-cursor.json'
/**
 * 解析数据根与 records 目录。路径本身坏了（相对 `WHEELCHAIR_AGENT_HOME` 等）不抛：`readHooks()` 的契约
 * 是"坏设置不拖死调用方"，把错误变成一条 warning，执行器则在真正写记录时再报一次。
 */
function pathsOf({ env = process.env, home, stateDir } = {}) {
  try {
    const paths = dataPaths({ env, home, stateDir })
    return { root: paths.root, records: paths.records, error: undefined }
  } catch (error) {
    return { root: undefined, records: undefined, error: messageOf(error) }
  }
}

/** 读一次设置；坏文件返回默认值 + warning，绝不抛。 */
function settingsOf({ env = process.env, home, stateDir } = {}) {
  try {
    return { snapshot: resolveSettings({ env, home, stateDir }), error: undefined }
  } catch (error) {
    try {
      return {
        snapshot: defaultSettings({ env, home, stateDir }),
        error: `the settings store could not be read (${messageOf(error)}); using the built-in hooks defaults.`,
      }
    } catch (nested) {
      return {
        snapshot: { revision: 0, fileState: 'unreadable', hooks: defaultHooks() },
        error: `the settings store could not be read (${messageOf(nested)}); using the built-in hooks defaults.`,
      }
    }
  }
}
// ---------------------------------------------------------------------- model

/** 一个内建行的有效标签与展示字段（面板与 `hook list` 共用）。 */
function describeBuiltinRow(row, labels) {
  const renamed = has(labels, row.id)
  return {
    ...row,
    label: renamed ? labels[row.id] : row.defaultLabel,
    defaultLabel: row.defaultLabel,
    renamed,
  }
}

/**
 * 当前插口模型（**纯 JSON，无函数**）。读盘、不缓存；坏文件退回默认并给 `warning`。
 *
 * 形状（stage 3 的面板就按这个渲染）：
 *   {
 *     enabled, scriptTimeoutMs, intervalSeconds, timeoutCap, items, labels, revision, fileState, warning?,
 *     recordsFile, cursorFile,               // 两个文件的绝对路径（数据根不可用时为 undefined）
 *     events: [{ ...事件表, rows: [内建行], customCount, rowCount }],
 *     builtin: [所有内建行（含有效 label）],
 *   }
 *
 * `items` 按设置文件里的顺序（也就是每个事件内的执行顺序）；`events[].rows` 按 `BUILTIN_ROWS` 顺序。
 */
function readHooks({ env = process.env, home, stateDir, settings } = {}) {
  const paths = pathsOf({ env, home, stateDir })
  let snapshot = settings
  const warnings = []
  if (snapshot === undefined) {
    const read = settingsOf({ env, home, stateDir })
    snapshot = read.snapshot
    if (read.error !== undefined) warnings.push(read.error)
  }
  if (snapshot?.warning !== undefined) warnings.push(snapshot.warning)
  if (paths.error !== undefined) warnings.push(paths.error)
  const hooks = snapshot?.hooks ?? defaultHooks()
  const labels = { ...(hooks.labels ?? {}) }
  const builtin = BUILTIN_ROWS.map(row => describeBuiltinRow(row, labels))
  const events = EVENTS.map(entry => {
    const rows = builtin.filter(row => row.events.includes(entry.id))
    const customCount = hooks.items.filter(item => item.event === entry.id).length
    return { ...entry, rows, customCount, rowCount: rows.length + customCount }
  })
  return {
    enabled: hooks.enabled !== false,
    scriptTimeoutMs: hooks.scriptTimeoutMs,
    intervalSeconds: hooks.intervalSeconds ?? HOOK_INTERVAL_DEFAULT,
    timeoutCap: HOOK_TIMEOUT_CAP,
    items: hooks.items.map(item => ({ ...item })),
    labels,
    revision: typeof snapshot?.revision === 'number' ? snapshot.revision : 0,
    fileState: snapshot?.fileState ?? 'missing',
    ...(warnings.length > 0 ? { warning: warnings.join('; ') } : {}),
    recordsFile: paths.records === undefined ? undefined : join(paths.records, HOOKS_RECORD_FILE),
    cursorFile: paths.records === undefined ? undefined : join(paths.records, EVENTS_CURSOR_FILE),
    home: paths.root,
    events,
    builtin,
  }
}
// ------------------------------------------------------------------- records

/** `<root>/records/hooks.jsonl`。数据根不可用时返回 `undefined`。 */
function hooksRecordPath({ env = process.env, home, stateDir } = {}) {
  const { root } = pathsOf({ env, home, stateDir })
  if (root === undefined) return undefined
  return hooksOp({ op: 'record', root, pathOnly: true }).path
}

/**
 * 追加一条记录。**绝不抛**：记录失败只写一句 stderr，然后返回 `false`——一次运行的结果不该因为磁盘满了
 * 而变成调用方的异常。
 */
function hookRecord(record, { env = process.env, home, stateDir } = {}) {
  const { root } = pathsOf({ env, home, stateDir })
  try {
    if (root === undefined) throw new Error('the data root could not be resolved')
    hooksOp({ op: 'record', root, record })
    return true
  } catch (error) {
    try {
      process.stderr.write(`wheelchair-agent: cannot append the hook record: ${messageOf(error)}\n`)
    } catch {
      // stderr 也写不了就只能放弃：记录失败永远不能变成异常。
    }
    return false
  }
}

/** 读全部记录（坏行跳过）；`file` 不存在时返回 `[]`。 */
function readHookRecords({ env = process.env, home, stateDir, tail, warn = stderrWarn } = {}) {
  const { root } = pathsOf({ env, home, stateDir })
  if (root === undefined) return []
  const data = hooksOp({ op: 'records', root, ...(tail === undefined ? {} : { tail }) })
  if (data.warning !== undefined) warn(data.warning)
  return data.records
}

export { HOOKS_RECORD_FILE, EVENTS_CURSOR_FILE, pathsOf, settingsOf, stderrWarn, readHooks, hooksRecordPath, hookRecord, readHookRecords }
