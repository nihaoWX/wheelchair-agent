/**
 * 设置的值 schema 与校验原语。
 *
 * 键表（`KEY_SPECS`）的唯一来源是 Rust core 的 `settings` 子命令（`specs` 动作）：这里用延迟代理保持
 * 同样的对象形状，模块导入本身不 spawn，首次读取时才调 core，所以 JS 里没有第二份定义会漂移。
 * `invalid` / `isPlainObject` / `has` / `describeValue` 是 settings 各子模块共用的校验原语。
 *
 * 纯 Node builtins + `queue.js`；本文件随门面一起复制进 webui 包。
 */
import { runCore } from '../queue.js'

// ------------------------------------------------------------------ helpers

function settingsError(code, message, extra = {}) {
  const error = new Error(message)
  error.code = code
  return Object.assign(error, extra)
}

/** 提交非法值：HTTP 400，什么都不写。 */
function invalid(message) {
  return settingsError('SETTINGS_INVALID', message)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function has(object, key) {
  return Object.hasOwn(object, key)
}

function describeValue(raw) {
  if (typeof raw === 'string') return JSON.stringify(raw)
  try {
    return JSON.stringify(raw) ?? String(raw)
  } catch {
    return String(raw)
  }
}

/** 一个键的短标签，用在错误里：只报键名，不把整张表倒出来。 */
function specOf(key) {
  // own-property：`constructor` / `toString` 会从 Object.prototype 读到「值」，不能当成已知键。
  if (!has(KEY_SPECS, key)) throw invalid(`unknown settings key ${JSON.stringify(key)}.`)
  return KEY_SPECS[key]
}
/** 预设名的控制字符（含换行、制表符）一律拒绝：它会破坏面板的一行式选择器。 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
/**
 * 值 schema：键就是 JSON 里的扁平 dotted key，顺序就是面板的行顺序。
 *
 * `env` 是同一旋钮的环境变量（只用于展示 precedence，不写回）；`min`/`max` 对数字与长度生效；
 * `label` 是双语行名（面板仍可自行本地化，这里给默认值）。
 */
/**
 * 值 schema 的唯一来源在 Rust core 的 `settings` 子命令里（`specs` 动作）。这里用延迟代理保持同样的对象
 * 形状：模块导入本身不 spawn，首次 `Object.keys(KEY_SPECS)` / `KEY_SPECS[key]` 时才读取。这样
 * `injector.js` / `inbox.js` / 测试拿到的仍是同一张表，而 JS 里没有第二份定义会漂移。
 */
const settingsOp = request => runCore(['settings'], JSON.stringify(request))

let specsCache
function keySpecs() {
  if (specsCache === undefined) {
    const data = settingsOp({ op: 'specs' })
    if (!isPlainObject(data?.specs)) throw new Error('the Rust core returned no settings specs')
    specsCache = data.specs
  }
  return specsCache
}

const KEY_SPECS = new Proxy(Object.create(null), {
  get(target, property) {
    if (typeof property === 'symbol') return target[property]
    const specs = keySpecs()
    return Object.hasOwn(specs, property) ? specs[property] : undefined
  },
  has(target, property) {
    return typeof property === 'string' && Object.hasOwn(keySpecs(), property)
  },
  ownKeys() {
    return Reflect.ownKeys(keySpecs())
  },
  getOwnPropertyDescriptor(target, property) {
    if (typeof property !== 'string' || !Object.hasOwn(keySpecs(), property)) return undefined
    return { value: keySpecs()[property], enumerable: true, writable: false, configurable: true }
  },
})

export { settingsError, invalid, isPlainObject, has, describeValue, specOf, CONTROL_CHARS, settingsOp, KEY_SPECS }
