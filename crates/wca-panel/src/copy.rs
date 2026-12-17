//! Panel copy and language negotiation.
//!
//! Every human-visible string the Rust panel renders lives in the two tables
//! below. Keys follow the old `webui/src/i18n.js` dictionary so the standalone
//! panel and the remaining webui pages keep the same vocabulary.
//!
//! Language order is explicit `?lang=`, then `Accept-Language` (any `zh`
//! tag means Chinese), then English.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Code {
    Zh,
    En,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Lang {
    code: Code,
    /// True when `?lang=` selected the language, so links/forms keep it.
    explicit: bool,
}

impl Default for Lang {
    fn default() -> Self {
        Self::english()
    }
}

impl Lang {
    pub fn chinese() -> Self {
        Self {
            code: Code::Zh,
            explicit: false,
        }
    }

    pub fn english() -> Self {
        Self {
            code: Code::En,
            explicit: false,
        }
    }

    /// `?lang=` first, then `Accept-Language`, then English.
    pub fn resolve(explicit: Option<&str>, accept: Option<&str>) -> Self {
        if let Some(value) = explicit {
            if let Some(lang) = parse_tag(value) {
                return Self {
                    code: lang,
                    explicit: true,
                };
            }
        }
        let tags: Vec<Code> = accept
            .map(|value| {
                value
                    .split(',')
                    .filter_map(|part| parse_tag(part.split(';').next().unwrap_or("")))
                    .collect()
            })
            .unwrap_or_default();
        let code = if tags.contains(&Code::Zh) {
            Code::Zh
        } else {
            Code::En
        };
        Self {
            code,
            explicit: false,
        }
    }

    pub fn is_zh(self) -> bool {
        self.code == Code::Zh
    }

    pub fn explicit(self) -> bool {
        self.explicit
    }

    /// The `lang` attribute for `<html>`.
    pub fn tag(self) -> &'static str {
        match self.code {
            Code::Zh => "zh-CN",
            Code::En => "en",
        }
    }

    /// Preserve an explicit `?lang=` when following a link or form action.
    pub fn link(self, path: &str) -> String {
        if !self.explicit {
            return path.to_string();
        }
        let lang = match self.code {
            Code::Zh => "zh",
            Code::En => "en",
        };
        if path.contains('?') {
            format!("{path}&lang={lang}")
        } else {
            format!("{path}?lang={lang}")
        }
    }

    pub fn text(self, key: &'static str) -> &'static str {
        let table = match self.code {
            Code::Zh => ZH,
            Code::En => EN,
        };
        table
            .iter()
            .find(|(candidate, _)| *candidate == key)
            .map(|(_, value)| *value)
            .unwrap_or(key)
    }

    /// Replace `{name}` placeholders. Unknown placeholders stay visible so a
    /// missing argument shows up in review instead of silently disappearing.
    pub fn format(self, key: &'static str, args: &[(&str, &str)]) -> String {
        let mut text = self.text(key).to_string();
        for (name, value) in args {
            text = text.replace(&format!("{{{name}}}"), value);
        }
        text
    }

    pub fn count(self, key: &'static str, count: usize) -> String {
        self.format(key, &[("count", &count.to_string())])
    }
}

fn parse_tag(value: &str) -> Option<Code> {
    let tag = value.trim().to_ascii_lowercase();
    if tag.starts_with("zh") {
        Some(Code::Zh)
    } else if tag.starts_with("en") {
        Some(Code::En)
    } else {
        None
    }
}

static ZH: &[(&str, &str)] = &[
    ("panel.title", "wheelchair-agent · 面板"),
    ("panel.subtitle", "功能面板：wheelchair-agent 的各项工作流"),
    ("panel.sessionExpired", "会话已失效，请重新打开 `wheelchair-agent-panel --print-url` 给出的地址。"),
    ("panel.unreachable", "连不上面板，面板进程还在运行吗？"),
    ("nav.features", "功能"),
    ("nav.aria", "面板页面"),
    ("nav.box", "Box"),
    ("nav.settings", "设置"),
    ("nav.hooks", "插口"),
    ("nav.projects", "项目"),
    ("feature.box.title", "Box"),
    (
        "feature.box.description",
        "同一个 Box 里查看三个分区：收件箱里待评审的信、运行期异常与待办。异常和待办只改状态，不写评论。",
    ),
    ("feature.settings.title", "设置"),
    (
        "feature.settings.description",
        "调整面板的外观，以及只因为 wheelchair-agent 存在而存在的旋钮：收件箱刷新、合并处理、消息注入、派单模板与工作回收。保存后立即生效，不需要重启服务或 SPV 会话。",
    ),
    ("feature.hooks.title", "插口"),
    (
        "feature.hooks.description",
        "查看每个事件是什么意思、什么时候触发、脚本能拿到什么，以及它下面有哪些内建行和自定义行。内建行属于 core path，只能改名；新增插口是一段给 agent 的提示词，不是在这里写 shell。",
    ),
    ("feature.projects.title", "项目"),
    (
        "feature.projects.description",
        "查看每个 spv 项目、它绑定的 subspv 项目，以及这些项目的部署与正在跑的工单/worker。这个段只读；修改请用 wheelchair-agent spv-project 与 deployment 命令。",
    ),
    ("nav.dispatches", "派单"),
    ("feature.dispatches.title", "派单登记"),
    (
        "feature.dispatches.description",
        "只读查看本地派活登记表 dispatch.db（按项目与话题线分组）：每条派单的现状、对方票号与创建/更新时间。面板从不写这张表。",
    ),
    ("dispatch.refresh", "刷新"),
    (
        "dispatch.missing",
        "找不到 dispatch.db：本地派活登记表还没建立。页面已降级显示，不影响其它页面。",
    ),
    ("dispatch.empty", "dispatch.db 还没有任何派单记录。"),
    ("dispatch.emptyDb", "dispatch.db 是空文件：还没有登记表结构。页面已降级显示。"),
    (
        "dispatch.unreadable",
        "无法读取 dispatch.db：{error}。页面已降级显示，暂时看不到派单。",
    ),
    ("dispatch.kind", "派单"),
    ("dispatch.group.project", "项目"),
    ("dispatch.group.thread", "话题线"),
    ("dispatch.unspecified", "未指定"),
    ("dispatch.count", "{count} 条派单"),
    ("dispatch.threadCount", "{count} 条"),
    ("dispatch.field.id", "派单号"),
    ("dispatch.field.state", "现状"),
    ("dispatch.field.project", "项目"),
    ("dispatch.field.thread", "话题线"),
    ("dispatch.field.actor", "发起方"),
    ("dispatch.field.target", "目标"),
    ("dispatch.field.parent", "上级派单"),
    ("dispatch.field.ticket", "对方票号"),
    ("dispatch.field.created", "创建时间"),
    ("dispatch.field.updated", "更新时间"),
    ("item.head", "收件箱 · 单条"),
    ("item.title", "单条正文"),
    ("item.desc", "只读 · 服务端渲染"),
    ("item.back", "← 返回收件箱"),
    ("notFound.title", "找不到这封信"),
    ("notFound.desc", "它可能已经被归档或被删除。"),
    ("notFound.hint", "返回收件箱重新选择。"),
    ("error.head", "出错了"),
    ("kind.pr", "PR"),
    ("kind.spv_message", "SPV 决策"),
    ("kind.failure", "失败"),
    ("status.pending", "待审查"),
    ("status.approved", "已通过"),
    ("status.issue", "有问题"),
    ("status.loaded", "{count} 封信 · 更新于 {time}"),
    ("kind.anomaly", "异常"),
    ("kind.todo", "待办"),
    ("box.sections", "分区"),
    ("box.section.inbox", "收件箱"),
    ("box.section.anomaly", "异常"),
    ("box.section.todo", "待办"),
    ("box.statusLabel", "状态"),
    ("box.status.all", "全部"),
    ("box.status.open", "未解决"),
    ("box.status.read", "已读"),
    ("box.status.resolved", "已解决"),
    ("box.status.auto", "自动处理"),
    ("box.status.unknown", "未知"),
    ("box.loaded", "{count} 条 · 更新于 {time}"),
    ("box.filterEmpty", "这个筛选下没有条目。"),
    ("box.empty.anomaly", "没有运行期异常。"),
    ("box.empty.todo", "没有待办。"),
    ("box.empty.error", "读取失败时无法显示条目。"),
    ("box.untitled", "（无标题）"),
    ("box.detail", "详情"),
    ("box.detailEmpty", "（无详情）"),
    ("box.source", "来源：{source}"),
    ("box.sourceUnknown", "来源未知"),
    ("box.sourceTool", "wca_box_add（spv/subspv）"),
    ("box.at.read", "已读于"),
    ("box.at.resolved", "解决于"),
    ("box.at.auto", "自动处理于"),
    ("box.action.open", "未解决"),
    ("box.action.read", "已读"),
    ("box.action.resolved", "解决"),
    ("box.badEntry", "这条缺少可用的 id，不能在这里改状态。"),
    ("box.error.read", "读取 wca-box 失败：{error}"),
    ("box.statusFailed", "状态没有改成"),
    ("box.stale.banner", "锁忙，这是 {time} 的快照；状态按钮已暂停。"),
    ("box.stale.bannerNoTime", "锁忙，这是旧快照；状态按钮已暂停。"),
    ("box.stale.card", "快照状态；刷新后才能改。"),
    ("box.ticket", "工单"),
    ("filter.label", "筛选"),
    ("filter.all", "全部"),
    ("filter.pending", "待审查"),
    ("filter.issue", "有问题"),
    ("filter.approved", "已通过"),
    ("filter.empty", "这个筛选下没有信件。"),
    ("filter.kind", "信件类型"),
    ("filter.kind.all", "全部"),
    ("filter.repo", "仓库"),
    ("filter.repo.all", "全部仓库"),
    ("filter.time", "时间"),
    ("filter.time.all", "全部"),
    ("filter.time.day", "近 24 小时"),
    ("filter.time.week", "近 7 天"),
    ("filter.time.custom", "自定义区间"),
    ("filter.time.since", "起始日期"),
    ("filter.time.until", "结束日期"),
    ("refresh", "刷新"),
    ("card.body", "PR 说明"),
    ("card.bodyEmpty", "（PR 正文为空）"),
    ("card.letter", "决策说明"),
    ("card.letterEmpty", "（信件正文为空）"),
    ("day.unknown", "日期未知"),
    (
        "inbox.empty",
        "收件箱是空的。先运行 “wheelchair-agent inbox watch --once” 拉取 PR，或用 “inbox add” 写一封 SPV 决策信。",
    ),
    ("card.untitled", "（无标题）"),
    ("card.files", "{count} 个文件"),
    ("card.thread", "线程：{thread}"),
    ("card.inbox", "收件箱"),
    ("card.open", "打开 PR"),
    ("card.reviews", "审查意见 · {count}"),
    ("review.approve", "批准"),
    ("review.issue", "意见"),
    ("review.pending", "待投递"),
    ("review.delivered", "已投递"),
    (
        "review.label",
        "审阅说明（标记“有问题”时必填）",
    ),
    ("review.placeholder", "写一句说明；通过时可以留空"),
    ("form.pass", "通过"),
    ("form.issue", "有问题"),
    ("form.issueEmpty", "请写下问题再提交。"),
    ("form.submit", "提交问题"),
    ("state.open", "打开"),
    ("state.merged", "已合并"),
    ("state.closed", "已关闭"),
    ("settings.reload", "重新读取"),
    ("settings.save", "保存设置"),
    ("settings.refresh", "刷新"),
    ("settings.summary", "revision {revision} · {count} 项 · 文件 {file}"),
    ("settings.file.ok", "已读取"),
    ("settings.file.missing", "不存在"),
    ("settings.file.corrupt", "损坏"),
    ("settings.loadFailed", "加载设置失败：{message}"),
    ("settings.banner.missing", "还没有 settings.json；第一次保存会创建它。"),
    (
        "settings.banner.corrupt",
        "settings.json 已损坏；保存会被拒绝，请先修复文件。",
    ),
    ("settings.status.initial", "改动后点“保存设置”应用。"),
    ("settings.saved", "已保存，页面已显示重新解析后的值。revision {revision}"),
    ("settings.conflict", "设置在别处已被改动（当前 revision {revision}）。刷新页面后再改，避免覆盖别人的改动。"),
    ("settings.saveFailed", "没有保存：{message}"),
    ("settings.effective", "生效 {value}"),
    ("settings.defaultValue", "默认 {value}"),
    ("settings.storedValue", "文件值 {value}"),
    ("settings.env.effective", "（生效）"),
    ("settings.env.unset", "（未设置）"),
    ("settings.on", "开"),
    ("settings.off", "关"),
    ("settings.source.file", "已保存"),
    ("settings.source.config", "插件 config"),
    ("settings.source.env", "环境变量"),
    ("settings.source.default", "内置默认"),
    ("settings.restart.panel", "改完要重启面板进程"),
    ("settings.restart.spv", "改完要重启 SPV 会话"),
    ("settings.notes.persist", "保存只写 settings.json；模板与插口配置会原样保留。"),
    (
        "settings.notes.conflict",
        "如果保存时提示“别人改过了”，刷新页面后再改。",
    ),
    ("settings.group.panel", "面板"),
    ("settings.group.style", "外观"),
    ("settings.group.spv", "SPV 会话"),
    ("settings.group.inbox", "收件箱刷新"),
    ("settings.group.merge", "合并处理"),
    ("settings.group.injection", "消息注入"),
    ("settings.group.work", "工作回收"),
    ("hooks.summary", "{events} 个事件 · {builtin} 条内建行 · {custom} 条自定义行"),
    ("hooks.enabled", "总开关：开启"),
    ("hooks.disabled", "总开关：关闭（只记录 paused，不跑脚本）"),
    ("hooks.interval", "runner 每 {seconds} 秒看一次（0 = 暂停）"),
    ("hooks.desc", "只读 · 9 个事件 · 内建行与用户脚本行"),
    ("hooks.rows", "{count} 行"),
    ("hooks.runs", "{count} 次记录"),
    ("hooks.row.builtin", "内建"),
    ("hooks.row.custom", "用户脚本"),
    ("hooks.row.enabled", "启用"),
    ("hooks.row.disabled", "停用"),
    ("hooks.row.builtinDesc", "由 wheelchair-agent 随包提供。"),
    ("hooks.row.script", "查看脚本"),
    ("hooks.event.noRuns", "还没有运行记录。"),
    ("hooks.run.ok", "成功"),
    ("hooks.run.failed", "失败"),
    ("hooks.run.timeout", "超时"),
    ("hooks.run.paused", "已暂停"),
    ("hooks.run.unknown", "未知"),
    ("hooks.run.unnamed", "（未命名）"),
    ("hooks.custom.unnamed", "未命名脚本"),
    ("hooks.warn.settingsRead", "读取 settings.json 失败：{error}"),
    ("hooks.warn.settingsParse", "settings.json 不是合法 JSON：{error}"),
    ("hooks.warn.records", "读取插口记录失败：{error}"),
    ("projects.desc", "只读 · SPV 项目、subspv 项目与部署状态"),
    ("projects.empty", "还没有 SPV 项目记录。"),
    ("projects.kind", "SPV 项目"),
    ("projects.exists", "存在"),
    ("projects.missing", "不存在"),
    ("projects.noWorkers", "没有绑定 subspv 项目。"),
    ("projects.openFullUi", "打开该部署的完整 UI"),
    ("time.unknown", "时间未知"),
    ("date.unknown", "日期未知"),
    ("settings.conflict.short", "别人改过了，刷新后再保存"),
    ("credential.error.dir", "无法创建审阅通知目录：{error}"),
    ("credential.error.write", "无法写入审阅通知凭据：{error}"),
    ("error.badForm", "表单无法解析"),
    ("review.failed", "审阅没有写进去"),
    ("review.queuedFailed", "审阅已保存，但投递没有排队"),
    ("review.queuedFailedDetail", "{error}。条目已写入；修复目录后重试会复用同一份审阅。"),
    ("review.error.notFound", "这条收件箱记录不存在"),
    ("review.error.locked", "这条记录正在被另一个操作修改，请稍后再试"),
    ("review.error.kind", "审阅结果只能是 approve 或 issue"),
    ("review.error.noteRequired", "标记为“有问题”时请写一句说明"),
    ("review.error.noteLong", "说明不能超过 {limit} 个字符"),
    ("review.error.lock", "无法锁定收件箱记录：{error}"),
    ("review.error.read", "无法读取收件箱记录：{error}"),
    ("review.error.parse", "收件箱记录不是合法 JSON：{error}"),
    ("review.error.top", "收件箱记录的顶层不是对象"),
    ("review.error.idMismatch", "收件箱记录的文件名和 id 不一致"),
    ("review.error.idType", "收件箱记录的 id 不是字符串"),
    ("review.error.reviews", "收件箱记录的 review 不是数组"),
    ("review.error.write", "写入收件箱记录失败：{error}"),
    ("review.error.reread", "读取收件箱记录失败：{error}"),
    ("settings.warn.read", "读取 settings.json 失败：{error}"),
    ("settings.warn.parse", "settings.json 不是合法 JSON：{error}"),
    ("settings.warn.top", "settings.json 顶层不是对象"),
    ("settings.warn.version", "settings.json 的 version 不是 1"),
    ("settings.warn.revision", "settings.json 的 revision 不是非负整数"),
    ("settings.warn.nullValues", "settings.json 的 values 是 null，按空值处理"),
    ("settings.warn.valuesType", "settings.json 的 values 不是对象，按空值处理"),
    ("settings.warn.filledType", "settings.json 的 filled 不是字符串数组，已忽略"),
    ("settings.error.specs", "无法解析设置项定义：{error}"),
    ("settings.error.resolve", "无法解析设置默认值：{error}"),
    ("settings.error.lock", "无法锁定 settings.json：{error}"),
    ("settings.error.corrupt", "settings.json 已损坏，刷新面板并先修复文件"),
    ("settings.error.revision", "缺少有效的设置版本，请刷新面板后再保存"),
    ("settings.error.item", "无法解析设置项 {key}：{error}"),
    ("settings.error.save", "无法解析保存结果：{error}"),
    ("settings.error.missing", "保存结果缺少设置项 {key}"),
    ("settings.error.write", "写入 settings.json 失败：{error}"),
    ("settings.invalid", "没有保存：值不合法"),
    ("settings.io", "没有保存：无法写文件"),
    ("error.readInbox", "面板读不了收件箱"),
    ("notFound.letter", "找不到这封信"),
    ("projects.readFailed", "读取 {file} 失败：{error}"),
    ("projects.malformed", "{file} 缺少 {field} 字段"),
    ("projects.missingPort", "这个 worker 没有已注册的部署端口"),

    ("projects.undeployed", "未部署"),
    ("projects.running", "{count} 个在跑工单 · {workers} 个 worker"),
    ("projects.idle", "空闲"),
    ("projects.unavailable", "不可用：{reason}"),
    ("projects.queued", "排队：{count}"),
    ("projects.setup", "初始化问题：{problem}"),
    ("projects.spvWeb", "SPV Web：端口 {port}"),
    ("projects.spvRunning", "正在运行"),
    ("projects.spvStopped", "未运行"),
    ("projects.spvTui", "SPV 运行在 TUI 里；没有可打开的 Web 端口。"),
    ("projects.workerCount", "{count} 个 subspv 项目"),
    ("projects.rootMissing", "这个 spv 项目根目录不存在。"),
    ("hooks.event.ticket.started", "worker 启动"),
    ("hooks.event.ticket.acknowledged", "worker 接单"),
    ("hooks.event.ticket.delivered", "worker 报告"),
    ("hooks.event.ticket.attention", "worker 需要人 / 停下来了"),
    ("hooks.event.inbox.approved", "收件箱：通过"),
    ("hooks.event.inbox.issue", "收件箱：有问题"),
    ("hooks.event.inbox.merged", "收件箱：PR 已合并"),
    ("hooks.event.spv.dispatch", "SPV 派活"),
    ("hooks.event.cron.spv_cron", "SPV 轮询到点"),
    ("hooks.builtin.prepare", "superagent 的 executor.prepare"),
    ("hooks.builtin.injection.delivered", "把 worker 的回信注入 SPV 会话"),
    ("hooks.builtin.injection.attention", "把 worker 的提问注入 SPV 会话"),
    ("hooks.builtin.archiveSession", "归档 worker 会话"),
    ("hooks.builtin.reviewRecord", "把「通过」写进收件箱"),
    ("hooks.builtin.prIssue", "PR「有问题」转给 SPV"),
    ("hooks.builtin.spvObjection", "质疑 SPV 的自主决定"),
    ("hooks.builtin.mergePull", "合并后 git pull --ff-only"),
    ("hooks.builtin.coldInstallNotice", "冷安装提醒"),
];

static EN: &[(&str, &str)] = &[
    ("panel.title", "wheelchair-agent · Panel"),
    ("panel.subtitle", "Feature host: wheelchair-agent workflows"),
    ("panel.sessionExpired", "Session expired. Reopen the URL printed by `wheelchair-agent-panel --print-url`."),
    ("panel.unreachable", "Cannot reach the panel. Is the panel process still running?"),
    ("nav.features", "Features"),
    ("nav.aria", "Panel pages"),
    ("nav.box", "Box"),
    ("nav.settings", "Settings"),
    ("nav.hooks", "Hooks"),
    ("nav.projects", "Projects"),
    ("feature.box.title", "Box"),
    (
        "feature.box.description",
        "One Box for three sections: inbox letters to review, runtime anomalies and todo items. Anomaly and todo rows only change status; they take no comments.",
    ),
    ("feature.settings.title", "Settings"),
    (
        "feature.settings.description",
        "Adjust how the panel looks, plus the knobs that exist because wheelchair-agent exists: inbox refresh, merge handling, message injection, dispatch text and work reclaim. Changes apply immediately; no service or SPV-session restart is needed.",
    ),
    ("feature.hooks.title", "Hooks"),
    (
        "feature.hooks.description",
        "See what each event means, when it fires, what a script receives, and which built-in and custom rows belong to it. Built-in rows are the core path and can only be renamed; adding a hook is a prompt for an agent, not a shell box here.",
    ),
    ("feature.projects.title", "Projects"),
    (
        "feature.projects.description",
        "See each spv project, the subspv projects it owns, and what is deployed and running under them. This section is read-only; use the wheelchair-agent spv-project and deployment commands to change it.",
    ),
    ("nav.dispatches", "Dispatches"),
    ("feature.dispatches.title", "Dispatch ledger"),
    (
        "feature.dispatches.description",
        "Read-only view of the local dispatch ledger dispatch.db, grouped by project and thread: each dispatch's current state, ticket reference, and created/updated times. The panel never writes this table.",
    ),
    ("dispatch.refresh", "Refresh"),
    (
        "dispatch.missing",
        "dispatch.db was not found: the local dispatch ledger has not been created yet. The page degrades gracefully and other pages are unaffected.",
    ),
    ("dispatch.empty", "There are no dispatches in dispatch.db yet."),
    ("dispatch.emptyDb", "dispatch.db is an empty file: it has no ledger schema yet. The read-only view is degraded."),
    (
        "dispatch.unreadable",
        "Could not read dispatch.db: {error}. The page degrades gracefully; dispatches are temporarily unavailable.",
    ),
    ("dispatch.kind", "Dispatch"),
    ("dispatch.group.project", "Project"),
    ("dispatch.group.thread", "Thread"),
    ("dispatch.unspecified", "Unspecified"),
    ("dispatch.count", "{count} dispatch(es)"),
    ("dispatch.threadCount", "{count} dispatch(es)"),
    ("dispatch.field.id", "Dispatch ID"),
    ("dispatch.field.state", "State"),
    ("dispatch.field.project", "Project"),
    ("dispatch.field.thread", "Thread"),
    ("dispatch.field.actor", "Actor"),
    ("dispatch.field.target", "Target"),
    ("dispatch.field.parent", "Parent dispatch"),
    ("dispatch.field.ticket", "Ticket"),
    ("dispatch.field.created", "Created"),
    ("dispatch.field.updated", "Updated"),
    ("item.head", "Inbox · Item"),
    ("item.title", "Item"),
    ("item.desc", "Read-only · server-rendered"),
    ("item.back", "← Back to inbox"),
    ("notFound.title", "Letter not found"),
    ("notFound.desc", "It may have been archived or deleted."),
    ("notFound.hint", "Return to the inbox and choose another letter."),
    ("error.head", "Something went wrong"),
    ("kind.pr", "PR"),
    ("kind.spv_message", "SPV decision"),
    ("kind.failure", "Failure"),
    ("status.pending", "Pending review"),
    ("status.approved", "Approved"),
    ("status.issue", "Issue"),
    ("status.loaded", "{count} letters · updated {time}"),
    ("kind.anomaly", "Anomaly"),
    ("kind.todo", "Todo"),
    ("box.sections", "Sections"),
    ("box.section.inbox", "Inbox"),
    ("box.section.anomaly", "Anomaly"),
    ("box.section.todo", "Todo"),
    ("box.statusLabel", "Status"),
    ("box.status.all", "All"),
    ("box.status.open", "Open"),
    ("box.status.read", "Read"),
    ("box.status.resolved", "Resolved"),
    ("box.status.auto", "Auto"),
    ("box.status.unknown", "Unknown"),
    ("box.loaded", "{count} entries · updated {time}"),
    ("box.filterEmpty", "No entries in this filter."),
    ("box.empty.anomaly", "No runtime anomalies."),
    ("box.empty.todo", "No todo items."),
    ("box.empty.error", "Entries cannot be shown while reading fails."),
    ("box.untitled", "(Untitled)"),
    ("box.detail", "Detail"),
    ("box.detailEmpty", "(No detail)"),
    ("box.source", "Source: {source}"),
    ("box.sourceUnknown", "Unknown source"),
    ("box.sourceTool", "wca_box_add (spv/subspv)"),
    ("box.at.read", "Read"),
    ("box.at.resolved", "Resolved"),
    ("box.at.auto", "Auto"),
    ("box.action.open", "Reopen"),
    ("box.action.read", "Mark read"),
    ("box.action.resolved", "Resolve"),
    ("box.badEntry", "This entry has no usable id, so its status cannot be changed here."),
    ("box.error.read", "Could not read wca-box: {error}"),
    ("box.statusFailed", "Status not changed"),
    ("box.stale.banner", "The box lock is busy; this is the {time} snapshot. Status actions are paused."),
    ("box.stale.bannerNoTime", "The box lock is busy; this is an old snapshot. Status actions are paused."),
    ("box.stale.card", "Snapshot state; refresh before changing."),
    ("box.ticket", "Ticket"),
    ("filter.label", "Filter"),
    ("filter.all", "All"),
    ("filter.pending", "Pending review"),
    ("filter.issue", "Issues"),
    ("filter.approved", "Approved"),
    ("filter.empty", "No letters in this filter."),
    ("filter.kind", "Letter type"),
    ("filter.kind.all", "All"),
    ("filter.repo", "Repository"),
    ("filter.repo.all", "All repositories"),
    ("filter.time", "Time"),
    ("filter.time.all", "All"),
    ("filter.time.day", "Last 24 hours"),
    ("filter.time.week", "Last 7 days"),
    ("filter.time.custom", "Custom range"),
    ("filter.time.since", "From"),
    ("filter.time.until", "To"),
    ("refresh", "Refresh"),
    ("card.body", "PR description"),
    ("card.bodyEmpty", "(No PR description)"),
    ("card.letter", "Decision note"),
    ("card.letterEmpty", "(No decision note)"),
    ("day.unknown", "Unknown date"),
    (
        "inbox.empty",
        "The inbox is empty. Run “wheelchair-agent inbox watch --once” to fetch PRs, or write an SPV decision letter with “inbox add”.",
    ),
    ("card.untitled", "(untitled)"),
    ("card.files", "{count} files"),
    ("card.thread", "Thread: {thread}"),
    ("card.inbox", "Inbox"),
    ("card.open", "Open PR"),
    ("card.reviews", "Review notes · {count}"),
    ("review.approve", "Approval"),
    ("review.issue", "Issue"),
    ("review.pending", "Pending delivery"),
    ("review.delivered", "Delivered"),
    ("review.label", "Review note (required when flagging an issue)"),
    ("review.placeholder", "Add a note; optional when approving"),
    ("form.pass", "Approve"),
    ("form.issue", "Flag issue"),
    ("form.issueEmpty", "Describe the issue before submitting."),
    ("form.submit", "Submit issue"),
    ("state.open", "Open"),
    ("state.merged", "Merged"),
    ("state.closed", "Closed"),
    ("settings.reload", "Reload"),
    ("settings.save", "Save settings"),
    ("settings.refresh", "Refresh"),
    ("settings.summary", "revision {revision} · {count} settings · file {file}"),
    ("settings.file.ok", "loaded"),
    ("settings.file.missing", "missing"),
    ("settings.file.corrupt", "corrupt"),
    ("settings.loadFailed", "Could not load settings: {message}"),
    ("settings.banner.missing", "There is no settings.json yet; the first save creates it."),
    (
        "settings.banner.corrupt",
        "settings.json is corrupt; saves are refused until the file is repaired.",
    ),
    ("settings.status.initial", "Change a value, then choose Save settings."),
    ("settings.saved", "Saved; the page now shows the freshly resolved values. revision {revision}"),
    (
        "settings.conflict",
        "Settings changed elsewhere (current revision {revision}). Reload before saving so you do not overwrite the other change.",
    ),
    ("settings.saveFailed", "Not saved: {message}"),
    ("settings.effective", "Effective {value}"),
    ("settings.defaultValue", "Default {value}"),
    ("settings.storedValue", "File value {value}"),
    ("settings.env.effective", " (active)"),
    ("settings.env.unset", " (unset)"),
    ("settings.on", "On"),
    ("settings.off", "Off"),
    ("settings.source.file", "Saved"),
    ("settings.source.config", "Plugin config"),
    ("settings.source.env", "Environment"),
    ("settings.source.default", "Default"),
    ("settings.restart.panel", "Restart the panel process after this change"),
    ("settings.restart.spv", "Restart the SPV session after this change"),
    (
        "settings.notes.persist",
        "Saving only writes settings.json; templates and hook configuration are preserved.",
    ),
    (
        "settings.notes.conflict",
        "If a save says the settings changed elsewhere, reload before editing again.",
    ),
    ("settings.group.panel", "Panel"),
    ("settings.group.style", "Appearance"),
    ("settings.group.spv", "SPV session"),
    ("settings.group.inbox", "Inbox refresh"),
    ("settings.group.merge", "Merge handling"),
    ("settings.group.injection", "Message injection"),
    ("settings.group.work", "Work reclaim"),
    ("hooks.summary", "{events} events · {builtin} built-in rows · {custom} custom rows"),
    ("hooks.enabled", "Master switch: on"),
    ("hooks.disabled", "Master switch: off (records paused only, runs no script)"),
    ("hooks.interval", "runner checks every {seconds}s (0 = paused)"),
    ("hooks.desc", "Read-only · 9 events · built-in and user-script rows"),
    ("hooks.rows", "{count} rows"),
    ("hooks.runs", "{count} records"),
    ("hooks.row.builtin", "Built-in"),
    ("hooks.row.custom", "User script"),
    ("hooks.row.enabled", "Enabled"),
    ("hooks.row.disabled", "Disabled"),
    ("hooks.row.builtinDesc", "Shipped with wheelchair-agent."),
    ("hooks.row.script", "View script"),
    ("hooks.event.noRuns", "No runs recorded yet."),
    ("hooks.run.ok", "OK"),
    ("hooks.run.failed", "Failed"),
    ("hooks.run.timeout", "Timed out"),
    ("hooks.run.paused", "Paused"),
    ("hooks.run.unknown", "Unknown"),
    ("hooks.run.unnamed", "(unnamed)"),
    ("hooks.custom.unnamed", "Unnamed script"),
    ("hooks.warn.settingsRead", "Could not read settings.json: {error}"),
    ("hooks.warn.settingsParse", "settings.json is not valid JSON: {error}"),
    ("hooks.warn.records", "Could not read hook records: {error}"),
    ("projects.desc", "Read-only · SPV projects, subspv projects and deployments"),
    ("projects.empty", "No SPV project is recorded yet."),
    ("projects.kind", "SPV project"),
    ("projects.exists", "Exists"),
    ("projects.missing", "Missing"),
    ("projects.noWorkers", "No subspv project is bound."),
    ("projects.openFullUi", "Open this deployment's full UI"),
    ("time.unknown", "Unknown time"),
    ("date.unknown", "Unknown date"),
    ("settings.conflict.short", "Someone else changed the settings; refresh and try again."),
    ("credential.error.dir", "Could not create the review notice directory: {error}"),
    ("credential.error.write", "Could not write the review notice credential: {error}"),
    ("error.badForm", "The form could not be parsed"),
    ("review.failed", "The review was not saved"),
    ("review.queuedFailed", "The review was saved, but delivery was not queued"),
    ("review.queuedFailedDetail", "{error}. The item was written; retrying after fixing the directory reuses the same review."),
    ("review.error.notFound", "This inbox item does not exist"),
    ("review.error.locked", "Another action is changing this item; try again shortly"),
    ("review.error.kind", "A review must be either approve or issue"),
    ("review.error.noteRequired", "Add a note when flagging an issue"),
    ("review.error.noteLong", "The note cannot exceed {limit} characters"),
    ("review.error.lock", "Could not lock the inbox item: {error}"),
    ("review.error.read", "Could not read the inbox item: {error}"),
    ("review.error.parse", "The inbox item is not valid JSON: {error}"),
    ("review.error.top", "The inbox item is not a JSON object"),
    ("review.error.idMismatch", "The inbox item file name and id do not match"),
    ("review.error.idType", "The inbox item id is not a string"),
    ("review.error.reviews", "The inbox item review field is not an array"),
    ("review.error.write", "Could not write the inbox item: {error}"),
    ("review.error.reread", "Could not re-read the inbox item: {error}"),
    ("settings.warn.read", "Could not read settings.json: {error}"),
    ("settings.warn.parse", "settings.json is not valid JSON: {error}"),
    ("settings.warn.top", "settings.json is not a JSON object"),
    ("settings.warn.version", "settings.json has an unsupported version (expected 1)"),
    ("settings.warn.revision", "settings.json revision is not a non-negative integer"),
    ("settings.warn.nullValues", "settings.json values is null; treating it as empty"),
    ("settings.warn.valuesType", "settings.json values is not an object; treating it as empty"),
    ("settings.warn.filledType", "settings.json filled is not a string array; ignoring it"),
    ("settings.error.specs", "Could not parse the settings schema: {error}"),
    ("settings.error.resolve", "Could not parse the settings defaults: {error}"),
    ("settings.error.lock", "Could not lock settings.json: {error}"),
    ("settings.error.corrupt", "settings.json is damaged; repair the file and refresh the panel"),
    ("settings.error.revision", "The settings revision is missing; refresh the panel and save again"),
    ("settings.error.item", "Could not parse setting {key}: {error}"),
    ("settings.error.save", "Could not parse the saved settings: {error}"),
    ("settings.error.missing", "The save result has no {key} setting"),
    ("settings.error.write", "Could not write settings.json: {error}"),
    ("settings.invalid", "Not saved: invalid value"),
    ("settings.io", "Not saved: could not write the file"),
    ("error.readInbox", "The panel could not read the inbox"),
    ("notFound.letter", "This letter was not found"),
    ("projects.readFailed", "Could not read {file}: {error}"),
    ("projects.malformed", "{file} has no {field} field"),
    ("projects.missingPort", "This worker has no registered deployment port"),

    ("projects.undeployed", "undeployed"),
    ("projects.running", "{count} running ticket(s) · {workers} worker(s)"),
    ("projects.idle", "Idle"),
    ("projects.unavailable", "unavailable: {reason}"),
    ("projects.queued", "Queued: {count}"),
    ("projects.setup", "Setup problem: {problem}"),
    ("projects.spvWeb", "SPV web on port {port}"),
    ("projects.spvRunning", "running"),
    ("projects.spvStopped", "stopped"),
    ("projects.spvTui", "SPV runs in the TUI; there is no web port to open."),
    ("projects.workerCount", "{count} subspv project(s)"),
    ("projects.rootMissing", "This spv project root does not exist."),
    ("hooks.event.ticket.started", "Worker started"),
    ("hooks.event.ticket.acknowledged", "Worker acknowledged"),
    ("hooks.event.ticket.delivered", "Worker reported"),
    ("hooks.event.ticket.attention", "Worker needs attention"),
    ("hooks.event.inbox.approved", "Inbox: approved"),
    ("hooks.event.inbox.issue", "Inbox: issue"),
    ("hooks.event.inbox.merged", "Inbox: PR merged"),
    ("hooks.event.spv.dispatch", "SPV dispatch"),
    ("hooks.event.cron.spv_cron", "SPV cron tick"),
    ("hooks.builtin.prepare", "superagent's executor.prepare"),
    ("hooks.builtin.injection.delivered", "inject the worker's reply into the SPV session"),
    ("hooks.builtin.injection.attention", "inject the worker's question into the SPV session"),
    ("hooks.builtin.archiveSession", "archive the worker session"),
    ("hooks.builtin.reviewRecord", "record the approval in the inbox"),
    ("hooks.builtin.prIssue", "hand an issue-flagged PR to SPV"),
    ("hooks.builtin.spvObjection", "challenge SPV's autonomous decision"),
    ("hooks.builtin.mergePull", "git pull --ff-only after merge"),
    ("hooks.builtin.coldInstallNotice", "cold-install notice"),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_tables_have_the_same_keys() {
        let zh: Vec<_> = ZH.iter().map(|(key, _)| *key).collect();
        let en: Vec<_> = EN.iter().map(|(key, _)| *key).collect();
        assert_eq!(zh.len(), en.len(), "dictionary size differs");
        for key in &zh {
            assert!(en.contains(key), "missing English key {key}");
        }
        for key in &en {
            assert!(zh.contains(key), "missing Chinese key {key}");
        }
    }

    #[test]
    fn no_duplicate_keys() {
        for table in [ZH, EN] {
            let mut keys: Vec<_> = table.iter().map(|(key, _)| *key).collect();
            keys.sort_unstable();
            let before = keys.len();
            keys.dedup();
            assert_eq!(before, keys.len(), "duplicate dictionary key");
        }
    }

    #[test]
    fn explicit_query_wins_over_accept_language() {
        let lang = Lang::resolve(Some("zh-CN"), Some("en-US,en;q=0.9"));
        assert!(lang.is_zh());
        assert!(lang.explicit());
        assert_eq!(lang.link("/settings"), "/settings?lang=zh");
    }

    #[test]
    fn accept_language_any_zh_tag_means_chinese() {
        let lang = Lang::resolve(None, Some("en-US,en;q=0.9,zh-TW;q=0.8"));
        assert!(lang.is_zh());
        assert!(!lang.explicit());
        assert_eq!(lang.link("/settings"), "/settings");
    }

    #[test]
    fn default_is_english() {
        assert!(!Lang::resolve(None, None).is_zh());
        assert!(!Lang::resolve(None, Some("fr-FR")).is_zh());
        assert!(!Lang::resolve(Some("fr"), Some("de")).is_zh());
    }

    #[test]
    fn format_replaces_every_placeholder() {
        let text = Lang::english().format("status.loaded", &[("count", "2"), ("time", "12:00")]);
        assert_eq!(text, "2 letters · updated 12:00");
        let zh = Lang::chinese().format("status.loaded", &[("count", "2"), ("time", "12:00")]);
        assert_eq!(zh, "2 封信 · 更新于 12:00");
    }
}
