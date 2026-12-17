//! The feature pages and the htmx result fragments.
//!
//! Markup reuses `assets/panel.css` only. No page contains inline scripts:
//! htmx's attributes are the whole client behaviour. Every visible string is
//! resolved through `copy::Lang`; the DOM order is the old panel's
//! head -> nav -> feature.

use maud::{html, Markup};

use crate::copy::Lang;
use crate::dispatch::{DispatchRow, DispatchView, LedgerIssue, ProjectGroup};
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

fn status_line(lang: Lang, message: &str, tone: &str) -> Markup {
    let _ = lang;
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

fn control(row: &SettingRow, lang: Lang) -> Markup {
    if row.kind == "boolean" {
        html! {
            label class="wca-switch" {
                input type="hidden" name=(row.key) value="false";
                input type="checkbox" name=(row.key) value="true" checked[row.is_on()];
                span class="wca-switch-track" {}
                span { @if row.is_on() { (lang.text("settings.on")) } @else { (lang.text("settings.off")) } }
            }
        }
    } else if !row.options.is_empty() {
        html! {
            select class="wca-select" name=(row.key) {
                @for option in &row.options {
                    option value=(option) selected[row.stored.as_str() == Some(option.as_str())] { (option) }
                }
            }
        }
    } else if row.kind == "integer" {
        html! {
            input class="wca-input" type="number" name=(row.key)
                value=(row.stored_text(lang));
        }
    } else {
        html! {
            input class="wca-input" type="text" name=(row.key) value=(row.stored_text(lang));
        }
    }
}

fn setting_row(row: &SettingRow, lang: Lang) -> Markup {
    html! {
        div class="wca-setting" data-setting=(row.key) {
            div class="wca-setting-main" {
                div class="wca-setting-title" {
                    span class="wca-setting-label" { (row.label(lang)) }
                    span class="wca-tag" data-tone=(source_tone(&row.source)) { (row.source_label(lang)) }
                }
                p class="wca-setting-desc" {
                    code { (row.key) }
                    @if let Some(name) = row.env_name.as_deref() {
                        " · " (name)
                        @if row.env_present {
                            "=" (row.env_value.as_deref().unwrap_or(""))
                            (lang.text("settings.env.effective"))
                        } @else {
                            (lang.text("settings.env.unset"))
                        }
                    }
                }
                p class="wca-setting-effect" {
                    (lang.format("settings.effective", &[("value", &row.effective_text(lang))]))
                    " · "
                    (lang.format("settings.defaultValue", &[("value", &row.default_text(lang))]))
                }
                @if let Some(note) = row.restart_note(lang) {
                    p class="wca-setting-note" { (note) }
                }
            }
            div class="wca-setting-side" {
                div class="wca-setting-values" { (control(row, lang)) }
                p class="wca-setting-meta" {
                    (lang.format("settings.storedValue", &[("value", &row.stored_text(lang))]))
                }
            }
        }
    }
}

/// The settings form is also the htmx swap target, so a successful save
/// replaces every row with the fresh resolved value in one fragment.
pub fn settings_form(view: &SettingsView, lang: Lang) -> Markup {
    html! {
        form id="settings-form" class="wca-settings" method="post" action=(lang.link("/settings"))
            hx-post=(lang.link("/settings")) hx-target="#settings-form" hx-swap="outerHTML" {
            input type="hidden" name="revision" value=(view.revision);
            @if lang.explicit() {
                input type="hidden" name="lang" value=(if lang.is_zh() { "zh" } else { "en" });
            }
            @if view.file_state == "missing" {
                div class="wca-settings-banners" {
                    p class="wca-settings-banner" data-tone="info" {
                        span class="wca-settings-banner-text" { (lang.text("settings.banner.missing")) }
                    }
                }
            } @else if view.file_state == "corrupt" {
                div class="wca-settings-banners" {
                    p class="wca-settings-banner" data-tone="error" {
                        span class="wca-settings-banner-text" { (lang.text("settings.banner.corrupt")) }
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
                (lang.format("settings.summary", &[
                    ("revision", &view.revision.to_string()),
                    ("count", &view.rows.len().to_string()),
                    ("file", lang.text(match view.file_state {
                        "ok" => "settings.file.ok",
                        "missing" => "settings.file.missing",
                        _ => "settings.file.corrupt",
                    })),
                ]))
            }
            @for (title_key, keys) in GROUPS {
                section class="wca-settings-group" {
                    h3 class="wca-settings-group-title" { (lang.text(title_key)) }
                    @for key in *keys {
                        @if let Some(row) = view.row(key) {
                            (setting_row(row, lang))
                        }
                    }
                }
            }
            div class="wca-settings-toolbar" {
                button class="wca-btn" data-variant="primary" type="submit"
                    form="settings-form" { (lang.text("settings.save")) }
                a class="wca-btn" data-variant="outline" href=(lang.link("/settings")) { (lang.text("settings.reload")) }
            }
        }
    }
}

pub fn settings_body(
    view: &SettingsView,
    message: &str,
    tone: &str,
    lang: Lang,
    style: &str,
) -> Markup {
    html! {
        div class="wca-page" data-wca-style=(style) {
            (head("wheelchair-agent", lang.text("panel.subtitle")))
            (nav("settings", lang))
            section class="wca-feature" {
                div class="wca-feature-head" {
                    div class="wca-feature-heading" {
                        h2 class="wca-feature-title" { (lang.text("feature.settings.title")) }
                        p class="wca-feature-desc" { (lang.text("feature.settings.description")) }
                    }
                    div class="wca-toolbar" {
                        a class="wca-btn" data-variant="outline" href=(lang.link("/settings")) { (lang.text("settings.refresh")) }
                        button class="wca-btn" data-variant="primary" type="submit"
                            form="settings-form" { (lang.text("settings.save")) }
                    }
                }
                div class="wca-feature-body" {
                    (status_line(lang, message, tone))
                    (settings_form(view, lang))
                    div class="wca-settings-notes" {
                        p class="wca-hint" { (lang.text("settings.notes.persist")) }
                        p class="wca-hint" { (lang.text("settings.notes.conflict")) }
                    }
                }
            }
        }
    }
}

pub fn settings_page(
    view: &SettingsView,
    message: &str,
    tone: &str,
    lang: Lang,
    style: &str,
) -> Markup {
    document(settings_body(view, message, tone, lang, style), lang)
}

pub fn settings_fragment(view: &SettingsView, lang: Lang) -> Markup {
    html! {
        (status_update(&lang.format("settings.saved", &[("revision", &view.revision.to_string())]), "success"))
        (settings_form(view, lang))
    }
}

fn run_status_label(status: &str, lang: Lang) -> &'static str {
    lang.text(match status {
        "ok" => "hooks.run.ok",
        "failed" => "hooks.run.failed",
        "timeout" => "hooks.run.timeout",
        "paused" => "hooks.run.paused",
        _ => "hooks.run.unknown",
    })
}

fn run_row(run: &RunRow, lang: Lang) -> Markup {
    html! {
        div class="wca-hooks-run" data-status=(run.status) {
            span class="wca-hooks-run-time" { (stamp_label(&run.at, lang)) }
            span class="wca-hooks-run-name" {
                @if run.name.trim().is_empty() { (lang.text("hooks.run.unnamed")) } @else { (run.name) }
            }
            span class="wca-hooks-run-event" { code class="wca-hooks-code" { (run.hook_id) } }
            span class="wca-hooks-run-duration" {
                @if let Some(duration) = run.duration_ms { (duration) " ms" }
            }
            span class="wca-hooks-run-status" { (run_status_label(run.status, lang)) }
            @if let Some(error) = run.error.as_deref() {
                span class="wca-hooks-stderr" { (error) }
            } @else if !run.stderr_tail.is_empty() {
                span class="wca-hooks-stderr" { (run.stderr_tail) }
            }
        }
    }
}

fn event_card(event: &EventView, lang: Lang) -> Markup {
    let row_count = event.builtin.len() + event.custom.len();
    html! {
        div class="wca-hooks-event" data-event=(event.id) {
            div class="wca-hooks-event-head" {
                h3 class="wca-hooks-event-title" { (lang.text(event.title_key)) }
                code class="wca-hooks-code" { (event.id) }
                span class="wca-hooks-badge" {
                    (lang.format("hooks.rows", &[("count", &row_count.to_string())]))
                }
                span class="wca-hooks-badge" {
                    (lang.format("hooks.runs", &[("count", &event.runs.len().to_string())]))
                }
            }
            div class="wca-hooks-rows" {
                @for row in &event.builtin {
                    div class="wca-hooks-row" data-kind="builtin" {
                        div class="wca-hooks-row-head" {
                            span class="wca-hooks-badge" { (lang.text("hooks.row.builtin")) }
                            span class="wca-hooks-row-name" {
                                @if let Some(label) = row.label.as_deref() {
                                    (label)
                                } @else {
                                    (lang.text(row.label_key))
                                }
                            }
                            code class="wca-hooks-code" { (row.id) }
                        }
                        p class="wca-hooks-row-desc" { (lang.text("hooks.row.builtinDesc")) }
                    }
                }
                @for row in &event.custom {
                    div class="wca-hooks-row" data-kind="custom" {
                        div class="wca-hooks-row-head" {
                            span class="wca-hooks-badge" { (lang.text("hooks.row.custom")) }
                            span class="wca-hooks-row-name" { (row.name) }
                            code class="wca-hooks-code" { (row.id) }
                            span class="wca-hooks-badge" {
                                @if row.enabled { (lang.text("hooks.row.enabled")) } @else { (lang.text("hooks.row.disabled")) }
                            }
                        }
                        @if !row.script.trim().is_empty() {
                            details class="wca-hooks-script" {
                                summary { (lang.text("hooks.row.script")) }
                                pre class="wca-hooks-code" { (row.script) }
                            }
                        }
                    }
                }
            }
            @if event.runs.is_empty() {
                p class="wca-hooks-row-note" { (lang.text("hooks.event.noRuns")) }
            } @else {
                div class="wca-hooks-runs" {
                    @for run in &event.runs {
                        (run_row(run, lang))
                    }
                }
            }
        }
    }
}

pub fn hooks_page(view: &HooksView, lang: Lang, style: &str) -> Markup {
    document(
        html! {
            div class="wca-page" data-wca-style=(style) {
                (head("wheelchair-agent", lang.text("panel.subtitle")))
                (nav("hooks", lang))
                section class="wca-feature" {
                    div class="wca-feature-head" {
                        div class="wca-feature-heading" {
                            h2 class="wca-feature-title" { (lang.text("feature.hooks.title")) }
                            p class="wca-feature-desc" { (lang.text("feature.hooks.description")) }
                        }
                    }
                    div class="wca-feature-body" {
                        div class="wca-hooks" {
                            div class="wca-hooks-summary" data-off=(if view.enabled { "false" } else { "true" }) {
                                span { @if view.enabled { (lang.text("hooks.enabled")) } @else { (lang.text("hooks.disabled")) } }
                                span { (lang.format("hooks.interval", &[("seconds", &view.interval_seconds.to_string())])) }
                            }
                            @if let Some(warning) = view.warning.as_deref() {
                                p class="wca-settings-banner" data-tone="error" {
                                    span class="wca-settings-banner-text" { (warning) }
                                }
                            }
                            @for event in &view.events {
                                (event_card(event, lang))
                            }
                        }
                    }
                }
            }
        },
        lang,
    )
}

fn worker(worker: &WorkerView, lang: Lang) -> Markup {
    let running = worker.running_tickets.len() as i64;
    let workers_count = worker.workers.unwrap_or(running);
    html! {
        div class="wca-project-worker" {
            div class="wca-project-worker-head" {
                strong { (worker.project) }
                @if let Some(port) = worker.port {
                    span class="wca-tag" data-tone="info" { ":" (port) }
                } @else {
                    span class="wca-tag" { (lang.text("projects.undeployed")) }
                }
                @if worker.state == "ok" {
                    @if running > 0 || workers_count > 0 {
                        span class="wca-tag" data-tone="success" {
                            (lang.format("projects.running", &[
                                ("count", &running.to_string()),
                                ("workers", &workers_count.to_string()),
                            ]))
                        }
                    } @else {
                        span class="wca-tag" { (lang.text("projects.idle")) }
                    }
                } @else {
                    span class="wca-tag" data-tone="error" {
                        (lang.format("projects.unavailable", &[("reason", worker.reason.as_deref().unwrap_or(""))]))
                    }
                }
            }
            @if worker.state == "ok" {
                @if let Some(url) = worker.deployment_url.as_deref() {
                    p class="wca-project-jump" {
                        a href=(url) target="_blank" rel="noopener noreferrer" { (lang.text("projects.openFullUi")) }
                    }
                }
            }
            p class="wca-project-path" { (worker.path) }
            @if !worker.running_tickets.is_empty() {
                ul class="wca-project-running" {
                    @for ticket in &worker.running_tickets {
                        li {
                            @if ticket.title.trim().is_empty() { (ticket.id) } @else { (ticket.title) }
                        }
                    }
                }
            }
            @if let Some(queued) = worker.queued.filter(|queued| *queued > 0) {
                p class="wca-meta" {
                    (lang.format("projects.queued", &[("count", &queued.to_string())]))
                }
            }
            @if let Some(problem) = worker.setup_problem.as_deref().filter(|problem| !problem.is_empty()) {
                p class="wca-meta" {
                    (lang.format("projects.setup", &[("problem", problem)]))
                }
            }
        }
    }
}

pub fn projects_page(view: &ProjectsView, lang: Lang, style: &str) -> Markup {
    document(
        html! {
            div class="wca-page" data-wca-style=(style) {
                (head("wheelchair-agent", lang.text("panel.subtitle")))
                (nav("projects", lang))
                section class="wca-feature" {
                    div class="wca-feature-head" {
                        div class="wca-feature-heading" {
                            h2 class="wca-feature-title" { (lang.text("feature.projects.title")) }
                            p class="wca-feature-desc" { (lang.text("feature.projects.description")) }
                        }
                    }
                    div class="wca-feature-body" {
                        p class="wca-status" { (lang.text("projects.desc")) }
                        p class="wca-status" {
                            @if view.spv.surface == "web" {
                                (lang.format("projects.spvWeb", &[("port", &view.spv.port.map(|port| port.to_string()).unwrap_or_default())]))
                                " · "
                                @if view.spv.running { (lang.text("projects.spvRunning")) } @else { (lang.text("projects.spvStopped")) }
                                @if view.spv.running {
                                    " · "
                                    a href=(view.spv.url.clone().unwrap_or_else(|| format!("http://127.0.0.1:{}/", view.spv.port.unwrap_or(0))))
                                        target="_blank" rel="noopener noreferrer" { (lang.text("projects.openFullUi")) }
                                }
                            } @else {
                                (lang.text("projects.spvTui"))
                            }
                        }
                        @if let Some(warning) = view.warning.as_deref() {
                            p class="wca-settings-banner" data-tone="error" {
                                span class="wca-settings-banner-text" { (warning) }
                            }
                        }
                        @if view.projects.is_empty() {
                            p class="wca-empty" { (lang.text("projects.empty")) }
                        } @else {
                            div class="wca-settings" {
                                @for project in &view.projects {
                                    article class="wca-letter" data-kind="project" {
                                        div class="wca-letter-head" {
                                            div class="wca-letter-origin" {
                                                span class="wca-letter-glyph" { "▤" }
                                                span class="wca-kind" { (lang.text("projects.kind")) }
                                                span class="wca-tag" {
                                                    (lang.format("projects.workerCount", &[("count", &project.workers.len().to_string())]))
                                                }
                                            }
                                            @if project.exists {
                                                span class="wca-tag" data-tone="success" { (lang.text("projects.exists")) }
                                            } @else {
                                                span class="wca-tag" data-tone="error" { (lang.text("projects.missing")) }
                                            }
                                        }
                                        h3 class="wca-letter-title wca-project-path" { (project.root) }
                                        @if !project.exists {
                                            p class="wca-meta" { (lang.text("projects.rootMissing")) }
                                        }
                                        div class="wca-letter-body" {
                                            @if project.workers.is_empty() {
                                                p class="wca-meta" { (lang.text("projects.noWorkers")) }
                                            } @else {
                                                div class="wca-project-workers" {
                                                    @for worker_row in &project.workers {
                                                        (worker(worker_row, lang))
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
        },
        lang,
    )
}

fn dispatch_tone(state: &str) -> &'static str {
    match state {
        "done" => "success",
        "failed" => "danger",
        "running" => "warning",
        "accepted" => "info",
        _ => "neutral",
    }
}

fn dispatch_value<'a>(value: &'a str, lang: Lang) -> &'a str {
    if value.trim().is_empty() {
        lang.text("dispatch.unspecified")
    } else {
        value
    }
}

fn dispatch_field(lang: Lang, label_key: &'static str, value: &str) -> Markup {
    html! {
        div class="wca-dispatch-field" {
            dt { (lang.text(label_key)) }
            dd { (value) }
        }
    }
}

fn dispatch_card(row: &DispatchRow, lang: Lang) -> Markup {
    let state = dispatch_value(&row.state, lang);
    html! {
        article class="wca-letter" data-kind="dispatch" data-state=(row.state) data-dispatch-id=(row.id) {
            div class="wca-letter-head" {
                div class="wca-letter-origin" {
                    span class="wca-letter-glyph" { "⇄" }
                    span class="wca-kind" { (lang.text("dispatch.kind")) }
                }
                span class="wca-tag" data-dispatch-state=(row.state) data-tone=(dispatch_tone(&row.state)) {
                    (state)
                }
            }
            h5 class="wca-letter-title" { (row.id) }
            div class="wca-letter-body" {
                dl class="wca-dispatch-fields" {
                    (dispatch_field(lang, "dispatch.field.id", dispatch_value(&row.id, lang)))
                    (dispatch_field(lang, "dispatch.field.state", state))
                    (dispatch_field(lang, "dispatch.field.project", dispatch_value(&row.project, lang)))
                    (dispatch_field(lang, "dispatch.field.thread", dispatch_value(&row.thread, lang)))
                    (dispatch_field(lang, "dispatch.field.actor", dispatch_value(&row.actor, lang)))
                    (dispatch_field(lang, "dispatch.field.target", dispatch_value(&row.target, lang)))
                    @if let Some(parent) = row.parent_id.as_deref().filter(|value| !value.trim().is_empty()) {
                        (dispatch_field(lang, "dispatch.field.parent", parent))
                    }
                    @if let Some(ticket) = row.ticket_id.as_deref().filter(|value| !value.trim().is_empty()) {
                        (dispatch_field(lang, "dispatch.field.ticket", ticket))
                    }
                    (dispatch_field(lang, "dispatch.field.created", &stamp_label(&row.created_at, lang)))
                    (dispatch_field(lang, "dispatch.field.updated", &stamp_label(&row.updated_at, lang)))
                }
            }
        }
    }
}

fn issue_banner(issue: &LedgerIssue, lang: Lang) -> Markup {
    match issue {
        LedgerIssue::Missing => html! {
            p class="wca-settings-banner" data-tone="info" data-dispatch-issue="missing" {
                span class="wca-settings-banner-text" { (lang.text("dispatch.missing")) }
            }
        },
        LedgerIssue::Empty => html! {
            p class="wca-settings-banner" data-tone="info" data-dispatch-issue="empty" {
                span class="wca-settings-banner-text" { (lang.text("dispatch.emptyDb")) }
            }
        },
        LedgerIssue::Unreadable(reason) => html! {
            p class="wca-settings-banner" data-tone="error" data-dispatch-issue="unreadable" {
                span class="wca-settings-banner-text" {
                    (lang.format("dispatch.unreadable", &[("error", reason)]))
                }
            }
        },
    }
}

fn dispatch_project(project: &ProjectGroup<'_>, lang: Lang) -> Markup {
    let count: usize = project.threads.iter().map(|thread| thread.rows.len()).sum();
    html! {
        section class="wca-dispatch-project" data-project=(project.project) {
            h3 class="wca-dispatch-project-title" {
                span { (dispatch_value(project.project, lang)) }
                span class="wca-dispatch-count" {
                    " · " (lang.count("dispatch.count", count))
                }
            }
            @for thread in &project.threads {
                div class="wca-dispatch-thread" data-thread=(thread.thread) {
                    div class="wca-dispatch-thread-head" {
                        h4 class="wca-dispatch-thread-title" {
                            span class="wca-dispatch-label" { (lang.text("dispatch.group.thread")) }
                            " · "
                            span { (dispatch_value(thread.thread, lang)) }
                        }
                        span class="wca-tag" data-tone="neutral" {
                            (lang.count("dispatch.threadCount", thread.rows.len()))
                        }
                    }
                    div class="wca-dispatch-list" {
                        @for row in &thread.rows {
                            (dispatch_card(row, lang))
                        }
                    }
                }
            }
        }
    }
}

pub fn dispatches_page(view: &DispatchView, lang: Lang, style: &str) -> Markup {
    document(
        html! {
            div class="wca-page" data-wca-style=(style) {
                (head("wheelchair-agent", lang.text("panel.subtitle")))
                (nav("dispatches", lang))
                section class="wca-feature" {
                    div class="wca-feature-head" {
                        div class="wca-feature-heading" {
                            h2 class="wca-feature-title" { (lang.text("feature.dispatches.title")) }
                            p class="wca-feature-desc" { (lang.text("feature.dispatches.description")) }
                        }
                        div class="wca-toolbar" {
                            a class="wca-btn" data-variant="outline" href=(lang.link("/dispatches")) {
                                (lang.text("dispatch.refresh"))
                            }
                        }
                    }
                    div class="wca-feature-body" {
                        @if let Some(issue) = &view.issue {
                            (issue_banner(issue, lang))
                        }
                        @if view.rows.is_empty() {
                            @if view.issue.is_none() {
                                p class="wca-empty" { (lang.text("dispatch.empty")) }
                            }
                        } @else {
                            div class="wca-dispatches" {
                                @for project in view.grouped() {
                                    (dispatch_project(&project, lang))
                                }
                            }
                        }
                    }
                }
            }
        },
        lang,
    )
}

pub fn review_error(message: &str) -> Markup {
    html! { span { (message) } }
}

pub fn error_page(title: &str, message: &str, lang: Lang) -> Markup {
    document(
        html! {
            div class="wca-page" data-wca-style="fluid" {
                (head("wheelchair-agent", lang.text("panel.subtitle")))
                (nav("box", lang))
                section class="wca-feature" {
                    div class="wca-feature-head" {
                        div class="wca-feature-heading" {
                            h2 class="wca-feature-title" { (title) }
                            p class="wca-feature-desc" { (message) }
                        }
                    }
                    div class="wca-feature-body" {
                        a class="wca-open" href=(lang.link("/")) { (lang.text("item.back")) }
                    }
                }
            }
        },
        lang,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::copy::Lang;
    use crate::projects::{ProjectView, ProjectsView, SpvView, WorkerView};

    fn blank_anchors_are_safe(markup: &str) {
        let mut rest = markup;
        while let Some(index) = rest.find("target=\"_blank\"") {
            let start = rest[..index].rfind("<a ").expect("anchor start");
            let end = rest[index..].find('>').expect("anchor end") + index + 1;
            let tag = &rest[start..end];
            assert!(
                tag.contains("rel=\"noopener noreferrer\""),
                "unsafe blank link: {tag}"
            );
            let href = tag
                .split("href=\"")
                .nth(1)
                .and_then(|rest| rest.split('"').next())
                .unwrap_or_default();
            assert!(!href.is_empty(), "blank link must have a URL: {tag}");
            rest = &rest[end..];
        }
    }

    #[test]
    fn project_links_are_safe_and_render_live_tickets() {
        let view = ProjectsView {
            projects: vec![ProjectView {
                root: "/srv/spv".into(),
                exists: true,
                workers: vec![WorkerView {
                    project: "alpha".into(),
                    path: "/srv/spv/alpha".into(),
                    port: Some(3099),
                    queued: Some(1),
                    workers: Some(2),
                    running_tickets: vec![crate::projects::TicketView {
                        id: "t1".into(),
                        title: "Fix the panel".into(),
                        stage: "working".into(),
                        action: None,
                    }],
                    setup_problem: Some("setup detail".into()),
                    state: "ok",
                    reason: None,
                    deployment_url: Some("http://127.0.0.1:3099/?token=abc".into()),
                }],
            }],
            spv: SpvView {
                surface: "web".into(),
                port: Some(3081),
                running: true,
                url: Some("http://127.0.0.1:3081/?token=xyz".into()),
            },
            warning: None,
        };
        let markup = projects_page(&view, Lang::english(), "fluid").into_string();
        blank_anchors_are_safe(&markup);
        assert!(markup.contains("Fix the panel"));
        assert!(markup.contains("setup detail"));
        assert!(markup.contains("2 worker(s)"));
        assert!(markup.contains(":3099"));
    }

    #[test]
    fn dispatch_empty_state_and_state_tones_render() {
        let view = DispatchView {
            rows: Vec::new(),
            issue: None,
        };
        let markup = dispatches_page(&view, Lang::english(), "fluid").into_string();
        assert!(markup.contains("class=\"wca-empty\""));
        assert!(markup.contains("There are no dispatches in dispatch.db yet."));
        assert!(!markup.contains("data-dispatch-issue"));
        assert!(!markup.contains("wca-dispatches"));

        assert_eq!(dispatch_tone("done"), "success");
        assert_eq!(dispatch_tone("failed"), "danger");
        assert_eq!(dispatch_tone("running"), "warning");
        assert_eq!(dispatch_tone("accepted"), "info");
        assert_eq!(dispatch_tone("dispatched"), "neutral");
        assert_eq!(dispatch_tone("unknown"), "neutral");
    }
}
