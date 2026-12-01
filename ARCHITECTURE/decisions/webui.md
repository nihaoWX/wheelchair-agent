# 面板与 webui

本册收集面板的宿主形态、页面结构、样式材质、宽度、在 `--all` 中的位置，以及前端生成物契约。

本册由 `ARCHITECTURE/decisions.md` 按主题拆出（2026-11-29）；每条结论与证据保持原文，只修正失效路径。

## UI 主页：独立包 + 区块数组 + 自包含 core（2026-11-14）

- **面板叫 `wheelchair-agent`，不叫"审查收件箱"**：它是 UI 主页，收件箱只是第一个 section。`PANEL_ID`、
  左侧栏 label、页面 `<h1>` 都是 `wheelchair-agent`；包名仍是 `wheelchair-agent-webui`
  （`dsh-client-modules` 只扫裸包名，而 `wheelchair-agent` 已被主包占用且以子路径挂载）。
- **页面骨架由 `SECTIONS` 数组驱动**：`{ id, labelKey, titleKey, descriptionKey, Component }`（5 个键）；加 section = 一个数组项 +
  一个 React 组件，tab 条与内容区都从它生成。不引入插件系统。
- **安装后的包必须自包含**：`install.sh` 把 `src/spv/inbox.js`、`dispatch.js`、`paths.js`、
  `src/shared/queue.js` 拷进包的 `lib/core/`、`lib/shared/`。理由（实测）：22:55 另一个 worktree 的
  `install.sh` 覆盖了共享 preset，删掉了 `src/spv/inbox.js`；若包用 `file://<preset>/...` import，
  下次重启就会 mount 失败。现在的包不依赖 preset 也能加载。
- **每个 PR item 的 read-modify-write 走跨进程锁**：watcher 与评论 POST 是两个进程，单靠原子 rename
  只能防半文件，防不了丢更新；锁文件 + `randomUUID` 临时名同时解决两者。

## UI 主页改为原生 React 页面（2026-11-15）

- **页面在 `main` slot 里渲染 React，不用 iframe**：官方 `cordis-plugin-development` 的 `practices.md`
  明确禁止「Host 发 HTML 再 iframe 嵌入」——iframe 文档拿不到 host 的 theme token、light/dark 与
  `ctx.locale`。旧的 `pageHtml()`、`/wheelchair-inbox/page` 与独立页因此删除；Host 只保留
  `/wheelchair-inbox/items`、`/wheelchair-inbox/review` 两个 JSON 路由。
- **不 require `@deepseek-ai/dsh-client-ui-primitives`**：同一份规范禁止把 Harness Client 包当模块加载
  （无类型检查、随版本变动、组件抛错会清空 slot）。控件、Markdown 渲染器与 CSS 都写在
  `lib/client.js`，只 require `react` / `react/jsx-runtime`；class 一律加 `wca-` 前缀。
- **PR 正文用自带的 Markdown → React 渲染器**（标题、嵌套列表、fenced code、行内代码、粗斜体、链接、
  引用、水平线、GFM 表格、段落；图片渲染成 alt 文本链接，不支持 HTML 透传/脚注/公式）。产出 React 元素
  而非 `innerHTML`，所以 GitHub 正文不会变成 HTML 注入；默认折叠，展开才解析；嵌套深度有上限并有
  try/catch 兜底，恶意正文不会把 slot 打崩。
- **样式只用 `--dsw-alias-*` 等 host token**（颜色、边框、圆角、字号、代码字体），抄 Plugin Manager
  页的间距/字号节奏，不写死颜色，因此浅色/深色都跟 host 走。
- **页面是功能宿主，不是收件箱页**：导航列功能（`SECTIONS`），活动功能渲染在自己的带边框面板里（标题、
  说明、筛选/刷新工具栏、行列表）；PR 列表嵌在收件箱功能面板内。加功能 = 一个数组项 + 一个组件。
- **审查模型只有 `approve` / `issue`**：通过只记录、不发消息；有问题正文必填并给 SPV 入口会话发一条
  `notice`（PR 的 thread 是 `inbox-<pr>`，SPV 决策信回到自己的 thread），不派 worker 任务。
  状态不落盘，由最新 review 派生（`pending` / `approved` / `issue`）；旧 `question`/`fix` 只在读取时
  映射成 `issue`，不改磁盘记录。筛选默认「待审」，另有全部 / 有问题 / 已通过；已通过行降低对比度。

## 面板样式：fluid 默认，minimal 是逃生口（2026-11-16）

**结论**：`webui.style` 是普通 enum 设置，`fluid` 默认、`minimal` 可切，两者共用同一版面和控件；换样式
只换材质/动效，不换结构。版面用卡片和间距分组，**不用分隔线**：没有 day rail、卡片内的 inset seam 或
review 左侧竖线；分隔靠 group card、留白和字重。每封信有状态 spine，操作固定在卡片底部；PR 与
`spv_message` 只差 radius 8/14px、inset +4px、spine 4/5px、glyph 与 brand/info tint。

**材质**：颜色/边框/圆角全部走 `--dsw-alias-*` token；`backdrop-filter` 只给卡片，不支持的浏览器退回
不透明 token 背景 + 同一组两层阴影（tint 仍在）。动效只在 fluid 下：enter `cubic-bezier(.22,1,.36,1)`、
exit `cubic-bezier(.4,0,.2,1)`、无 `linear`、press `scale(.985)` 120ms、展开 240ms（内容晚 40ms）、
状态 pill `clip-path` 200ms、approve 让 spine 交叉淡入并让卡片下沉 1px、轮询新增信件按 id 做一次 30ms
错峰入场；`prefers-reduced-motion: reduce` 全部关掉，焦点只用 `:focus-visible` ring。

**草稿**：收件箱审查草稿按 item id 存 `localStorage`，切页回来还在，提交成功才清，卡片上有 `Draft`
标记；设置表单同样按 revision 存，409 后 Reload 保留草稿并重挂到新 snapshot。localStorage 被拒时两者
退回内存副本。空设置文件由 `install.sh` 与 host mount 以 `wx` 补上，绝不用解析后的默认值回写。

**证据**：`webui/docs/panel-style-{before,after}-*.png`（同 fixture、1440×900、light；另有 1000px 与
dark 截图），`tests/test-settings.mjs` 的 CSS/轮询/草稿断言，`tests/test-install.sh` 的 0644/空文件/
不覆盖断言。**2026-11-16 更正**：`backdrop-filter` 在不透明的页面底色上模糊的是底色本身，等于什么都不做，
所以 `fluid` 的层级**不靠** blur，而靠色调洗（tonal wash）+ 带色发丝边 + 两层阴影；`@supports` 退回分支保留，
用于完全没有模糊能力的环境。

## 面板宽度与 fluid 材质（2026-11-16）

收件箱与设置页共用 **一条**宽度变量 `--wca-content-max: 1200px`（`AGENTS.md` 之外的 960 旧值 × 1.25，操作者口径），
两页不可能再各走各的。收件箱不再有左侧 104px 日期栏，时间落到每封信自己的元信息行——空列是"太偏右"的根因。
`fluid` 的可见性靠材质与**挂载即播**的入场动画（不再门控 `data-new`），`minimal` 严格静止；两者布局结构完全相同。

## 面板不是部署，但在 `--all` 那一圈里（`#62`，2026-11-26）

**问题**：`service stop/start --all` 只遍历注册表，面板恰好不在注册表里——于是冷安装之后，`#58` 之前的旧面板宿主
继续占着 `panel.port`，一边按请求读新 `webui/lib/client.js`、一边用自己那份旧页面外壳，浏览器撞 TDZ
（`Cannot access 'jsxRuntime' before initialization`）。操作者看到的是"3080 白屏、其它部署正常"。

**决定**：面板仍**不进注册表**（它不执行工单，`deployment list`/`spv-projects.json` 都不该出现它），但
`service stop --all` 停完部署再停它、`start --all` 起完部署最后起它；面板的任何失败只打一行、不改部署的退出码。
旧宿主由 cmdline 判定（`looksLikeLegacyPanelHost`），只发 `SIGINT` + 有界等待，绝不 `SIGKILL`；`install.sh` 的
装完路径与 `--check` 都只提醒 pid 与 `kill -INT`，不动进程。

**理由**：`--all` 是"整机器一圈"的语义，面板是这一圈里唯一不属于任何部署的东西，漏了它就等于漏了升级过程中
最容易被旧进程绊住的那一环。反过来，把面板塞进注册表会污染 `project → 部署` 这个唯一映射（它没有项目、没有
队列、没有 repo）。退出码上区分"部署失败"与"面板失败"，是因为两者的修复动作完全不同：前者要查实例与 setup，
后者只是 `panel start` 或 `kill -INT` 一个旧进程。

**取舍**：不自动 kill 旧宿主——那是操作者机器上的进程，我们只有 cmdline 的间接证据；不 `SIGKILL`——宁可留一个
需要手粘的 `kill -INT`，也不猜着强杀。`ss` 读不到 PID 时这条提醒静默失效（只影响提醒，不影响安装与 `--all`）。

## 面板前端改成生成物：`webui/src/*` 是真源，`webui/lib/client.js` 是产物（`#83`，2026-11-29）

> **已被 `#93` 取代**：面板迁到 Rust SSR 后，`webui/src/` 的 18 个模块、生成器、压缩器与它们的守卫一起删除，
> 只剩 103 行手写的 `webui/lib/client.js`。保留本节是为了记住两个结论：浏览器只认宿主加载的那一个
> `client.js`（所以"运行侧单文件、作者侧多文件"必须靠构建），以及**闸门自己也会漏**——只剥两个 tab 的
> `export ` 让一个 tab 的写法混进产物，是打回一次才发现的。


**问题**：`webui/lib/client.js` 长到 5,958 代码行、0 个 `export`、0 个顶层函数——一个闭包里塞了 i18n 610 行、
Markdown 600 行、内联 CSS 1,150 行、收件箱 825 行、设置 1,400 行。改一行要在六万行里找，review 也没法按主题看。

**决定**：拆成 `webui/src/` 的 18 个模块（一个屏幕一件事），由 `build/build-webui.mjs` 按固定的 `ORDER`
拼回**一个** `webui/lib/client.js`；浏览器侧一行不改（仍由 `window.__ModuleLoader__.load({…})` 加载单文件）。

**为什么保留单文件产物**：dsh 的 web client 插件是通过 profile 里的 `insert` 行加载 `wheelchair-agent-webui`
包的 `lib/`，宿主不跑打包器、也没有 ES module 解析；多文件 + `import` 会在浏览器里 404。生成物是唯一能
"作者侧多文件、运行侧单文件"的形态。

**等价判据**：字符串字面量全树多重集差集为 0、CSS 模板逐字节相同、i18n 键集合一致、截图 sha256 成对相同、
重跑生成零 diff。**代价**是多一步构建，用闸门抵：产物首行 `GENERATED` + 逐源 sha256，`--check` 不一致即非零退出。

## 面板外壳必须与 dsh 托管时同形，且样式只有一个来源（`#94`，2026-12-01）

用户一眼看出"tab 贴顶、比原版差一截"，根因不是审美而是三处结构性偏差：`nav` 渲染在 `head` **之前**（于是
`.wca-head` 上那句 `padding-top: calc(28px + var(--dsh-frame-top-clearance))` 落到了 tab 下面）、
`data-wca-style="fluid"` 是**写死字面量**（设置里换样式毫无反应）、以及 iframe 的 sandbox 缺 `allow-popups`
（所有外链都是 `target="_blank"`，浏览器直接吞掉，点「打开 GitHub」毫无反馈）。

**约定**：①外壳顺序固定 `head → nav → feature`，那条顶部留白属于**第一个**元素，不许挪到容器上；
②`data-wca-style` **只能**来自 `webui_style()`（读 `webui.style` 的生效值），任何字面量都算 bug；
③iframe sandbox 至少含 `allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox`，
且渲染测试断言所有 `target="_blank"` 都带 `rel="noopener noreferrer"`；④界面文案进 `copy.rs` 的 zh/en 字典，
`?lang=` → `Accept-Language` → 默认英文，代码里出现的裸中文字面量只允许是日期格式与不展示的错误细节。

**为什么把"交互全坏"当成同一类问题处理**：用户报的是"换主题点了没反应"，但同一份代码里还有外链被 sandbox
吞掉、项目页只问了一个端点所以永远是空的。它们都不是渲染 bug，而是"面板以为自己接上了宿主，其实没有"。
所以验收要求逐元素交互清单（点了之后观察到什么），而不是截图对比。

**收件箱过滤与 Markdown 放在服务端**（`#97`）。旧的 JS 面板在浏览器里过滤、靠 `marked` 渲染；Rust 面板把
status/kind/repo/time 全部做成 URL 查询参数在服务端过滤（刷新即真相，`time=custom` 才出现 `since`/`until`），
Markdown 自己写 300 行的安全子集（原始 HTML 转义、只放行 `http(s)` 链接、深度封顶），而不是引入解析器。
理由：面板没有构建链与 JS 依赖预算，而 PR body 是不可信输入——自己能证明转义的渲染器比信任某个库更好审。
