/**
 * 两种项目类型 → 追加系统提示词的文件名。
 *
 * `worker` 与 `orchestrator` 跑在同一个部署进程里，profile 却是所有部署共用的，所以「哪一份提示词」
 * 不能写死在 profile 里，只能随每次部署启动传入。`src/spv/subspv-host.js` 对 subspv 做了同样的分类，
 * 但那个报错点名 subspv；两边对 `tools/*`、`research/*` 的判定必须一致。
 */

/** 类型 → 项目路径前缀；与 `PROJECT_PATTERN`（src/shared/deployments.js）覆盖同样的两棵树。 */
export const PROJECT_KINDS = Object.freeze({ 'proj-dev': 'tools/', 'research-task': 'research/' })

/**
 * 项目名 → 提示词类型；`tools/*` 是 `proj-dev`，`research/*` 是 `research-task`。
 *
 * 没有默认值：不认识的路径直接报错，绝不悄悄挑一份提示词。
 */
export function projectKindOf(project) {
  const value = String(project ?? '').trim().replace(/\/+$/, '')
  if (value.startsWith('tools/')) return 'proj-dev'
  if (value.startsWith('research/')) return 'research-task'
  throw new Error(
    `cannot choose an appended system prompt for project ${JSON.stringify(project)}: expected a project ` +
      'under tools/ (project development) or research/ (research task)',
  )
}
