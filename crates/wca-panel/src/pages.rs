//! The three new pages and the two htmx result fragments.
//!
//! Markup reuses `assets/panel.css` only. No page contains inline scripts:
//! htmx's attributes are the whole client behaviour.

use maud::{html, Markup};

use crate::hooks::{EventView, HooksView, RunRow};
use crate::projects::{ProjectsView, WorkerView};
use crate::render::{document, head, nav, stamp_label};
use crate::settings::{SettingRow, SettingsView, GROUPS};

fn source_tone(source: &str) -> &'static str {
    match source {
        "file" => "info",
        "env" => "info",
        "config" => "success",
        _ => "neutral",
    }
}

fn status_line(message: &str, tone: &str) -> Markup {
    html! {
        p id="settings-status" class="wca-settings-status" data-tone=(tone) { (message) }
    }
}

fn status_update(message: &str, tone: &str) -> Markup {
    html! {
        p id="settings-status" class="wca-settings-status" data-tone=(tone)
            hx-swap-oob="true" { (message) }
    }
}

fn control(row: &SettingRow) -> Markup {
    if row.kind == "boolean" {
        html! {
            label class="wca-switch" {
                input type="hidden" name=(row.key) value="false";
                input type="checkbox" name=(row.key) value="true" checked[row.is_on()];
                span class="wca-switch-track" {}
                span { @if row.is_on() { "开" } @else { "关" } }
            }
        }
    } else if !row.options.is_empty() {
        html! {
            select class="wca-select" name=(row.key) {
                @for option in &row.options {
                    option value=(option) selected[option == &row.stored_text()] { (option) }
                }
            }
        }
    } else if row.kind == "integer" {
        html! {
            input class="wca-input" type="number" name=(row.key)
                value=(row.stored_text());
        }
    } else {
        html! {
            input class="wca-input" type="text" name=(row.key) value=(row.stored_text());
        }
    }
}

fn setting_row(row: &SettingRow) -> Markup {
    html! {
        div class="wca-setting" data-setting=(row.key) {
            div class="wca-setting-main" {
                div class="wca-setting-title" {
                    span class="wca-setting-label" { (row.label) }
                    span class="wca-tag" data-tone=(source_tone(&row.source)) { (row.source_label()) }
                }
                p class="wca-setting-desc" {
                    code { (row.key) }
                    @if let Some(name) = row.env_name.as_deref() {
                        " · " (name)
                        @if row.env_present {
                            "=" (row.env_value.as_deref().unwrap_or(""))
                            "（生效）"
                        } @else {
                            "（未设置）"
                        }
                    }
                }
                p class="wca-setting-effect" {
                    "生效 " (row.effective_text()) " · 默认 " (row.default_text())
                }
            }
            div class="wca-setting-side" {
                div class="wca-setting-values" { (control(row)) }
                p class="wca-setting-meta" { "文件值 " (row.stored_text()) }
            }
        }
    }
}

/// The settings form is also the htmx swap target, so a successful save
/// replaces every row with the fresh resolved value in one fragment.
pub fn settings_form(view: &SettingsView) -> Markup {
    html! {
        form id="settings-form" class="wca-settings" method="post" action="/settings" hx-post="/settings"
            hx-target="#settings-form" hx-swap="outerHTML" {
            input type="hidden" name="revision" value=(view.revision);
            @if view.file_state == "missing" {
                div class="wca-settings-banners" {
                    p class="wca-settings-banner" data-tone="info" {
                        span class="wca-settings-banner-text" { "还没有 settings.json；第一次保存会创建它。" }
                    }
                }
            } @else if view.file_state == "corrupt" {
                div class="wca-settings-banners" {
                    p class="wca-settings-banner" data-tone="error" {
                        span class="wca-settings-banner-text" { "settings.json 已损坏；保存会被拒绝，请先修复文件。" }
                    }
                }
            }
            @if !view.warnings.is_empty() {
                div class="wca-settings-banners" {
                    @for warning in &view.warnings {
                        p class="wca-settings-banner" {
                            span class="wca-settings-banner-text" { (warning) }
                        }
                    }
                }
            }
            p class="wca-settings-summary" {
                "revision " (view.revision) " · " (view.rows.len()) " 项 · 文件 "
                @if view.file_state == "ok" { "已读取" } @else if view.file_state == "missing" { "不存在" } @else { "损坏" }
            }
            @for (title, keys) in GROUPS {
                section class="wca-settings-group" {
                    h3 class="wca-settings-group-title" { (title) }
                    @for key in *keys {
                        @if let Some(row) = view.row(key) {
                            (setting_row(row))
                        }
                    }
                }
            }
            div class="wca-settings-toolbar" {
                button class="wca-btn" data-variant="primary" type="submit"
                    form="settings-form" { "保存设置" }
                a class="wca-btn" data-variant="outline" href="/settings" { "重新读取" }
            }
        }
    }
}

pub fn settings_page(view: &SettingsView, message: &str, tone: &str) -> Markup {
    document(html! {
        div class="wca-page" data-wca-style="fluid" {
            (nav("settings"))
            (head("wheelchair-agent", "设置"))
            section class="wca-feature" {
                div class="wca-feature-head" {
                    div class="wca-feature-heading" {
                        h2 class="wca-feature-title" { "设置" }
                        p class="wca-feature-desc" { "服务端渲染 · 保存走 wca-core 校验与并发检查" }
                    }
                    div class="wca-toolbar" {
                        a class="wca-btn" data-variant="outline" href="/settings" { "刷新" }
                        button class="wca-btn" data-variant="primary" type="submit"
                            form="settings-form" { "保存设置" }
                    }
                }
                div class="wca-feature-body" {
                    (status_line(message, tone))
                    (settings_form(view))
                    div class="wca-settings-notes" {
                        p class="wca-hint" { "保存只写 settings.json；模板与插口配置会原样保留。" }
                        p class="wca-hint" { "如果保存时提示“别人改过了”，刷新页面后再改。" }
                    }
                }
            }
        }
    })
}

pub fn settings_fragment(view: &SettingsView) -> Markup {
    html! {
        (status_update("已保存；页面已显示重新解析后的值。", "success"))
        (settings_form(view))
    }
}

fn run_status_label(status: &str) -> &'static str {
    match status {
        "ok" => "成功",
        "failed" => "失败",
        "timeout" => "超时",
        "paused" => "已暂停",
        _ => "未知",
    }
}

fn run_row(run: &RunRow) -> Markup {
    html! {
        div class="wca-hooks-run" data-status=(run.status) {
            span class="wca-hooks-run-time" { (stamp_label(&run.at)) }
            span class="wca-hooks-run-name" { @if run.name.trim().is_empty() { "（未命名）" } @else { (run.name) } }
            span class="wca-hooks-run-event" { code class="wca-hooks-code" { (run.hook_id) } }
            span class="wca-hooks-run-duration" {
                @if let Some(duration) = run.duration_ms { (duration) " ms" }
            }
            span class="wca-hooks-run-status" { (run_status_label(run.status)) }
            @if let Some(error) = run.error.as_deref() {
                span class="wca-hooks-stderr" { (error) }
            } @else if !run.stderr_tail.is_empty() {
                span class="wca-hooks-stderr" { (run.stderr_tail) }
            }
        }
    }
}

fn event_card(event: &EventView) -> Markup {
    let row_count = event.builtin.len() + event.custom.len();
    html! {
        div class="wca-hooks-event" data-event=(event.id) {
            div class="wca-hooks-event-head" {
                h3 class="wca-hooks-event-title" { (event.title) }
                code class="wca-hooks-code" { (event.id) }
                span class="wca-hooks-badge" { (row_count) " 行" }
                span class="wca-hooks-badge" { (event.runs.len()) " 次记录" }
            }
            div class="wca-hooks-rows" {
                @for row in &event.builtin {
                    div class="wca-hooks-row" data-kind="builtin" {
                        div class="wca-hooks-row-head" {
                            span class="wca-hooks-badge" { "内建" }
                            span class="wca-hooks-row-name" { (row.label) }
                            code class="wca-hooks-code" { (row.id) }
                        }
                        p class="wca-hooks-row-desc" { "由 wheelchair-agent 随包提供。" }
                    }
                }
                @for row in &event.custom {
                    div class="wca-hooks-row" data-kind="custom" {
                        div class="wca-hooks-row-head" {
                            span class="wca-hooks-badge" { "用户脚本" }
                            span class="wca-hooks-row-name" { (row.name) }
                            code class="wca-hooks-code" { (row.id) }
                            span class="wca-hooks-badge" { @if row.enabled { "启用" } @else { "停用" } }
                        }
                        @if !row.script.trim().is_empty() {
                            details class="wca-hooks-script" {
                                summary { "查看脚本" }
                                pre class="wca-hooks-code" { (row.script) }
                            }
                        }
                    }
                }
            }
            @if event.runs.is_empty() {
                p class="wca-hooks-row-note" { "还没有运行记录。" }
            } @else {
                div class="wca-hooks-runs" {
                    @for run in &event.runs {
                        (run_row(run))
                    }
                }
            }
        }
    }
}

pub fn hooks_page(view: &HooksView) -> Markup {
    document(html! {
        div class="wca-page" data-wca-style="fluid" {
            (nav("hooks"))
            (head("wheelchair-agent", "插口"))
            section class="wca-feature" {
                div class="wca-feature-head" {
                    div class="wca-feature-heading" {
                        h2 class="wca-feature-title" { "插口" }
                        p class="wca-feature-desc" { "只读 · 9 个事件 · 内建行与用户脚本行" }
                    }
                }
                div class="wca-feature-body" {
                    div class="wca-hooks" {
                        div class="wca-hooks-summary" data-off=(if view.enabled { "false" } else { "true" }) {
                            span { @if view.enabled { "插口已启用" } @else { "插口已停用" } }
                            span { "脚本超时 " (view.timeout_ms) " ms" }
                            span { "扫描间隔 " (view.interval_seconds) " s" }
                        }
                        @if let Some(warning) = view.warning.as_deref() {
                            p class="wca-settings-banner" data-tone="error" {
                                span class="wca-settings-banner-text" { (warning) }
                            }
                        }
                        @for event in &view.events {
                            (event_card(event))
                        }
                    }
                }
            }
        }
    })
}

fn worker(worker: &WorkerView) -> Markup {
    html! {
        div class="wca-project-worker" {
            div class="wca-project-worker-head" {
                strong { (worker.project) }
                @if let Some(port) = worker.port {
                    span class="wca-tag" data-tone="info" { ":" (port) }
                }
                @if let Some(running) = worker.running {
                    span class="wca-tag" data-tone="success" { "运行 " (running) }
                } @else {
                    span class="wca-tag" { "运行 —" }
                }
                @if let Some(queued) = worker.queued {
                    span class="wca-tag" { "排队 " (queued) }
                } @else {
                    span class="wca-tag" { "排队 —" }
                }
                @if worker.state == "ok" {
                    span class="wca-tag" data-tone="success" { "在线" }
                } @else {
                    span class="wca-tag" data-tone="danger" { "不可用" }
                }
            }
            p class="wca-project-path" { (worker.path) }
            @if let Some(reason) = worker.reason.as_deref() {
                p class="wca-setting-note" { (reason) }
            }
            @if worker.deployment_url.is_some() || worker.panel_url.is_some() {
                div class="wca-project-jump" {
                    @if let Some(url) = worker.deployment_url.as_deref() {
                        a href=(url) target="_blank" rel="noopener noreferrer" { "打开该部署" }
                    }
                    @if let Some(url) = worker.panel_url.as_deref() {
                        @if worker.deployment_url.is_some() { " · " }
                        a href=(url) target="_blank" rel="noopener noreferrer" { "打开面板" }
                    }
                }
            }
        }
    }
}

pub fn projects_page(view: &ProjectsView) -> Markup {
    document(html! {
        div class="wca-page" data-wca-style="fluid" {
            (nav("projects"))
            (head("wheelchair-agent", "项目"))
            section class="wca-feature" {
                div class="wca-feature-head" {
                    div class="wca-feature-heading" {
                        h2 class="wca-feature-title" { "项目" }
                        p class="wca-feature-desc" { "只读 · SPV 项目、worker 与部署状态" }
                    }
                }
                div class="wca-feature-body" {
                    @if let Some(warning) = view.warning.as_deref() {
                        p class="wca-settings-banner" data-tone="error" {
                            span class="wca-settings-banner-text" { (warning) }
                        }
                    }
                    @if view.projects.is_empty() {
                        p class="wca-empty" { "还没有 SPV 项目记录。" }
                    } @else {
                        div class="wca-settings" {
                            @for project in &view.projects {
                                article class="wca-letter" data-kind="project" {
                                    div class="wca-letter-head" {
                                        div class="wca-letter-origin" {
                                            span class="wca-letter-glyph" { "▤" }
                                            span class="wca-kind" { "SPV 项目" }
                                            span class="wca-repo" { strong { (project.root) } }
                                        }
                                        @if project.exists {
                                            span class="wca-tag" data-tone="success" { "存在" }
                                        } @else {
                                            span class="wca-tag" data-tone="danger" { "不存在" }
                                        }
                                    }
                                    div class="wca-letter-body" {
                                        @if project.workers.is_empty() {
                                            p class="wca-empty" { "没有绑定 worker。" }
                                        } @else {
                                            div class="wca-project-workers" {
                                                @for worker_row in &project.workers {
                                                    (worker(worker_row))
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    })
}

pub fn review_error(message: &str) -> Markup {
    html! { span { (message) } }
}

pub fn error_page(title: &str, message: &str) -> Markup {
    document(html! {
        div class="wca-page" data-wca-style="fluid" {
            (nav("inbox"))
            (head("wheelchair-agent", "出错了"))
            section class="wca-feature" {
                div class="wca-feature-head" {
                    div class="wca-feature-heading" {
                        h2 class="wca-feature-title" { (title) }
                        p class="wca-feature-desc" { (message) }
                    }
                }
                div class="wca-feature-body" {
                    a class="wca-open" href="/" { "← 返回收件箱" }
                }
            }
        }
    })
}
