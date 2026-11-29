/**
 * 面板设置的 HTTP 面：只认 `/wheelchair-settings` 一条精确路由。
 *
 * GET 返回完整快照；PUT 支持 values/templates/hooks/reset，过期 revision 是 409、非法值是 400、
 * 体积/类型错误分别是 413/415。Host 半身把它包在既有的 `ctx.connection.requestRejection` fence 后面注册。
 */
import { isPlainObject } from './specs.js'
import { resolveSettings, saveSettings } from './values.js'

/** 面板的 settings 路由；与 `/wheelchair-inbox/*` 同一套 connection fence。 */
const SETTINGS_PATH = '/wheelchair-settings'
/** 请求体上限：与 `/wheelchair-inbox/review` 的 64 KiB 约定一致。 */
const MAX_BODY_BYTES = 64 * 1024
// ---------------------------------------------------------------------- HTTP

function pathOf(req) {
  try {
    return new URL(String(req.url ?? '/'), 'http://settings.local').pathname
  } catch {
    return '/'
  }
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 读完请求体；超过上限时排空并返回 null（调用方回 413）。 */
async function readBoundedBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      req.resume?.()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

const PUT_FIELDS = ['revision', 'values', 'templates', 'hooks', 'reset']

/**
 * 面板设置的 HTTP 面：只认 `/wheelchair-settings` 一条精确路由。
 *
 * - `GET`  → 200 完整快照（no-store；每次请求都重读文件）；
 * - `PUT`  → `{ revision, values?, templates?, hooks?, reset? }`；预设 CRUD、插口行与 reset 都搭这一次 PUT；
 *            `values` 是**覆盖补丁**：只改出现的键，未出现的键保留文件里的现值与来源。面板自己总发全量，
 *            但 curl/脚本发一个键时不能把操作者设过的其它值静默重置；合并由 `saveSettings` 与 core 的
 *            `save_values` 完成，GET/PUT 因此共用同一种解释。
 *            过期 revision → 409 `{code:"conflict", revision, message}` 且不写；
 *            非法值 → 400 `{code:"SETTINGS_INVALID", message}`；体积/类型错误分别 413/415。
 *
 * Host 半身把它包在既有的 `ctx.connection.requestRejection` fence 后面注册，与 `/wheelchair-inbox/*` 一致。
 */
function createSettingsHandler({ home, stateDir, config, env = process.env, decorate } = {}) {
  // Optional read-only view decorator (stage 3 panel). It runs on the same snapshot the store just
  // produced, so the panel never gains a second reader or writer. A decorator failure must not turn a
  // successful save into a 500: fall back to the plain snapshot and let the caller's view report itself.
  const decorated = snapshot => {
    if (typeof decorate !== 'function') return snapshot
    try {
      return decorate(snapshot)
    } catch {
      return snapshot
    }
  }
  return async function handle(req, res) {
    const pathname = pathOf(req)
    if (pathname !== SETTINGS_PATH) {
      sendJson(res, 404, { code: 'not-found', message: `no route for ${pathname}` })
      return
    }
    const method = String(req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'PUT') {
      res.statusCode = 405
      res.setHeader('allow', 'GET, PUT')
      res.end()
      return
    }
    if (method === 'GET') {
      try {
        sendJson(res, 200, decorated(resolveSettings({ home, stateDir, env, config })))
      } catch (error) {
        sendJson(res, 500, { code: 'internal-error', message: messageOf(error) })
      }
      return
    }

    const contentType = String(req.headers?.['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') {
      sendJson(res, 415, { code: 'unsupported-media-type', message: 'content-type must be application/json' })
      return
    }
    let text
    try {
      text = await readBoundedBody(req)
    } catch {
      sendJson(res, 400, { code: 'SETTINGS_INVALID', message: 'the request body could not be read' })
      return
    }
    if (text === null) {
      sendJson(res, 413, { code: 'payload-too-large', message: 'request body is too large (limit 64 KiB)' })
      return
    }
    let body
    try {
      body = JSON.parse(text)
    } catch {
      sendJson(res, 400, { code: 'SETTINGS_INVALID', message: 'request body must be JSON' })
      return
    }
    if (!isPlainObject(body)) {
      sendJson(res, 400, { code: 'SETTINGS_INVALID', message: 'request body must be a JSON object' })
      return
    }
    const unknown = Object.keys(body).find(field => !PUT_FIELDS.includes(field))
    if (unknown !== undefined) {
      sendJson(res, 400, {
        code: 'SETTINGS_INVALID',
        message: `unknown request field ${JSON.stringify(unknown)}; use ${PUT_FIELDS.join(', ')}.`,
      })
      return
    }
    try {
      const snapshot = saveSettings({
        home,
        stateDir,
        revision: body.revision,
        values: body.values,
        templates: body.templates,
        hooks: body.hooks,
        reset: body.reset,
        env,
        config,
      })
      sendJson(res, 200, decorated(snapshot))
    } catch (error) {
      if (error?.code === 'SETTINGS_CONFLICT') {
        sendJson(res, 409, { code: 'conflict', revision: error.revision, message: messageOf(error) })
        return
      }
      if (error?.code === 'SETTINGS_INVALID') {
        sendJson(res, 400, { code: 'SETTINGS_INVALID', message: messageOf(error) })
        return
      }
      sendJson(res, 500, { code: 'internal-error', message: messageOf(error) })
    }
  }
}

export { SETTINGS_PATH, createSettingsHandler }
