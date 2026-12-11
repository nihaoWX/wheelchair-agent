/**
 * Queue-target resolution shared by the tools that address an existing deployment.
 *
 * `deploymentForQueue()` maps a queue root back to its registry entry; `messageTargetsFor()` is the
 * list a tool probes for open tickets (SPV: every registered deployment; subspv: its own project).
 * Keeping them out of `dispatch.js` lets `ticket-command.js` use the same resolution without
 * importing the dispatch module (and without a second copy of the registry rules).
 */
import { resolve } from 'node:path'

import { listDeployments } from '../shared/deployments.js'
import { resolveRoot, resolveRoots } from './paths.js'

/**
 * The registered deployment that reads `root`, or null when the queue is a pure override (a one-off test
 * queue, or a pre-registry layout). The queue directory is the deployment's identity, exactly as
 * `ownDeployment()` treats `SPV_QUEUE_DIR`.
 */
export function deploymentForQueue(root, { env = process.env } = {}) {
  let registry
  try {
    registry = listDeployments({ env })
  } catch {
    return null
  }
  if (!registry.exists) return null
  const wanted = resolve(root)
  return registry.deployments.find(entry => entry.queueDir === root || resolve(entry.queueDir) === wanted) ?? null
}

/**
 * 两个宿主给自己的部署列表：SPV 查注册表里的每一份部署；subspv 只查自己绑定的项目。
 * `config.messageTargets` 是测试/嵌入方的显式覆盖（也是唯一不经过注册表的路径）。
 */
export function messageTargetsFor(config, { project }) {
  if (typeof config?.messageTargets === 'function') return config.messageTargets()
  if (project !== undefined) {
    if (String(project).trim() === '') {
      // 构造期不能抛：subspv 的整张工具表由 defineSubspvTools 一次性挂载，一个工具在挂载时抛错会让
      // message_spv / runtime_status / wca_box_* 一起消失。判空因此挪到调用期（和 dispatch_worker 一致）。
      throw new Error(
        'this subspv host needs its project: start the host with WHEELCHAIR_SUBSPV_PROJECT set, or pass ' +
          'project/stateDir config',
      )
    }
    const root = resolveRoot(config, { project })
    const entry = deploymentForQueue(root, { env: config?.env })
    return [{ project, root, entry, port: entry?.port ?? null }]
  }
  return resolveRoots(config).map(({ project: name, root }) => {
    const entry = deploymentForQueue(root, { env: config?.env })
    return { project: name ?? entry?.project ?? '', root, entry, port: entry?.port ?? null }
  })
}
