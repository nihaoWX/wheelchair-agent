/**
 * 部署面板 loopback API 的一次 JSON 读写。
 *
 * `deployment prompts` / `deployment github`（以及 doctor 的 github 审计）都通过部署自己的面板 API 读改设置，
 * 不直接碰部署目录里的文件；`deployment setup` 用 node:http 的 panelRequest 访问同一套 API。面板的 loopback
 * 路由只接受同源请求，所以每个请求都带 `x-orchestrator-request: 1`
 * 和匹配监听端口的 `Host`；超时用 `AbortSignal.timeout`，非 2xx 的错误带 `.status`，方便调用方在 409
 * 时重读 revision 再试。
 */

const REQUEST_TIMEOUT_MS = 5_000

function messageOf(error) {
  return String(error?.message ?? error)
}

/** 部署面板的根 URL：它的 loopback 管理 API 就挂在这个端口上。 */
export function panelUrl(port) {
  return `http://127.0.0.1:${port}`
}

/**
 * 请求 `<panel>/orchestrator/api/...` 并解析 JSON。
 *
 * `fetch` / `timeoutMs` 可注入，测试用假的 fetch 或更短的超时；错误消息统一说明是哪个 URL、哪个方法、
 * HTTP 几，调用方不必再拼一遍。
 */
export async function panelJson(
  port,
  path,
  { method = 'GET', body, fetch: fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {},
) {
  if (typeof fetchImpl !== 'function') throw new Error('cannot talk to the deployment: no fetch implementation')
  const url = `${panelUrl(port)}${path}`
  const headers = { accept: 'application/json', 'x-orchestrator-request': '1', Host: `127.0.0.1:${port}` }
  if (body !== undefined) headers['content-type'] = 'application/json'
  let response
  try {
    response = await fetchImpl(url, {
      method,
      headers,
      cache: 'no-store',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new Error(`cannot reach the deployment at ${url} (${messageOf(error)})`)
  }
  let text
  try {
    text = await response.text()
  } catch (error) {
    throw new Error(`cannot read the reply from the deployment at ${url} (${messageOf(error)})`)
  }
  const status = Number(response.status)
  let value
  try {
    value = text.trim() === '' ? null : JSON.parse(text)
  } catch {
    throw new Error(`the deployment at ${url} returned non-JSON for ${method} ${path} (HTTP ${status}): ${text.slice(0, 200)}`)
  }
  if (!Number.isInteger(status) || status < 200 || status >= 300) {
    const detail = typeof value?.error === 'string' ? value.error : text.slice(0, 200)
    const error = new Error(
      `the deployment at ${url} answered ${method} ${path} with HTTP ${status}${detail === '' ? '' : `: ${detail}`}`,
    )
    error.status = status
    throw error
  }
  return value
}
