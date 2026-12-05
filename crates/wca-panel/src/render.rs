//! Server-rendered HTML.
//!
//! The markup deliberately reuses the class names and data attributes already
//! defined by `assets/panel.css`; the panel owns no styles of its own beyond
//! the tokens and the small htmx detail-container glue in `assets/tokens.css`.
//!
//! Every visible string goes through `copy::Lang`, and the page order is the
//! old panel's: head -> nav -> feature.

use std::collections::HashMap;
use std::path::Path;

use chrono::{DateTime, Local};
use maud::{html, Markup, DOCTYPE};

use crate::copy::Lang;
use crate::filters::{available_kinds, available_repos, kind_value, Filters, StatusFilter, TimeFilter};
use crate::inbox::Item;

pub(crate) fn parse_stamp(value: &str) -> Option<DateTime<Local>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|stamp| stamp.with_timezone(&Local))
}

pub(crate) fn stamp_label(value: &str, lang: Lang) -> String {
    let unknown = lang.text("time.unknown");
    match parse_stamp(value) {
        Some(stamp) => {
            if lang.is_zh() {
                stamp.format("%m月%d日 %H:%M").to_string()
            } else {
                stamp.format("%b %d, %H:%M").to_string()
            }
        }
        None if value.trim().is_empty() => unknown.to_string(),
        None => value.to_string(),
    }
}

fn day_key(value: &str) -> String {
    parse_stamp(value)
        .map(|stamp| stamp.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "unknown".to_string())
}

fn day_label(value: &str, lang: Lang) -> String {
    let unknown = lang.text("day.unknown");
    match parse_stamp(value) {
        Some(stamp) => {
            if lang.is_zh() {
                stamp.format("%-m月%-d日").to_string()
            } else {
                stamp.format("%b %-d, %Y").to_string()
            }
        }
        None => unknown.to_string(),
    }
}

fn kind_glyph(item: &Item) -> Markup {
    if item.is_message() {
        html! {
            svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor"
                stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" {
                path d="M2.5 3.2h7v5.2H6.2L4 10.2v-1.8H2.5z";
                circle cx="4.6" cy="5.8" r="0.6" fill="currentColor" stroke="none";
                circle cx="7.4" cy="5.8" r="0.6" fill="currentColor" stroke="none";
            }
        }
    } else {
        html! {
            svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor"
                stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" {
                circle cx="3" cy="3" r="1.4";
                circle cx="3" cy="9" r="1.4";
                circle cx="9" cy="3" r="1.4";
                path d="M3 4.4v4.2M9 4.4v1.2c0 1.4-1.2 2.4-2.6 2.4H4.4";
            }
        }
    }
}

fn kind_label(value: &str, lang: Lang) -> String {
    match value {
        "spv_message" => lang.text("kind.spv_message").to_string(),
        "failure" => lang.text("kind.failure").to_string(),
        "pr" => lang.text("kind.pr").to_string(),
        other => other.to_ascii_uppercase().replace('_', " "),
    }
}

fn body_keys(item: &Item) -> (&'static str, &'static str) {
    if item.is_message() {
        ("card.letter", "card.letterEmpty")
    } else {
        ("card.body", "card.bodyEmpty")
    }
}

fn body_markup(item: &Item, lang: Lang) -> Markup {
    let (_, empty_key) = body_keys(item);
    let body = item.body.as_deref().unwrap_or("");
    html! {
        @if body.trim().is_empty() {
            p class="wca-empty" { (lang.text(empty_key)) }
        } @else {
            (crate::markdown::render(body))
        }
    }
}

fn body_disclosure(item: &Item, lang: Lang) -> Markup {
    let (label_key, _) = body_keys(item);
    html! {
        details class="wca-disclosure" {
            summary class="wca-disclosure-toggle" {
                svg class="wca-chevron" width="10" height="10" viewBox="0 0 10 10" fill="none"
                    stroke="currentColor" stroke-width="1.4" stroke-linecap="round"
                    stroke-linejoin="round" aria-hidden="true" {
                    path d="M3.5 2.5 6.5 5l-3 2.5";
                }
                span { (lang.text(label_key)) }
            }
            div class="wca-disclosure-inner wca-md" { (body_markup(item, lang)) }
        }
    }
}

fn state_tag(item: &Item, lang: Lang) -> Markup {
    let Some(state) = state_text(item, lang) else {
        return Markup::default();
    };
    let tone = item.state_tone();
    match item.url.as_deref().and_then(web_href) {
        Some(url) => html! {
            a class="wca-tag wca-state-tag" data-tone=(tone) href=(url) target="_blank"
                rel="noopener noreferrer" { (state) }
        },
        None => html! {
            span class="wca-tag wca-state-tag" data-tone=(tone) { (state) }
        },
    }
}

fn diff_markup(item: &Item, lang: Lang) -> Markup {
    let has_lines = item.additions.unwrap_or(0) != 0 || item.deletions.unwrap_or(0) != 0;
    html! {
        @if item.pr.is_some() && has_lines {
            span class="wca-meta-diff" {
                @if let Some(additions) = item.additions {
                    span class="wca-diff wca-added" { "+" (additions) }
                }
                @if let Some(deletions) = item.deletions {
                    " "
                    span class="wca-diff wca-removed" { "−" (deletions) }
                }
                @if let Some(files) = item.changed_files {
                    " "
                    span {
                        (lang.format("card.files", &[("count", &files.to_string())]))
                    }
                }
            }
        }
    }
}

fn state_text(item: &Item, lang: Lang) -> Option<String> {
    let value = item.state.as_deref()?.trim();
    if value.is_empty() {
        return None;
    }
    let key = match value.to_ascii_lowercase().as_str() {
        "open" => Some("state.open"),
        "merged" => Some("state.merged"),
        "closed" => Some("state.closed"),
        _ => None,
    };
    Some(match key {
        Some(key) => lang.text(key).to_string(),
        None => value.to_ascii_uppercase(),
    })
}

/// Only absolute web URLs become links, the same allowlist as `safeWebHref`
/// in `webui/src/markdown.js`. Item JSON is agent-authored, so a `javascript:`
/// or `data:` URL must never reach an `href`.
fn web_href(value: &str) -> Option<&str> {
    let value = value.trim();
    if value.is_empty() || value.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let lower = value.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        Some(value)
    } else {
        None
    }
}

fn detail_href(item: &Item) -> String {
    format!("/items/{}", item.id)
}

pub(crate) fn head(title: &str, subtitle: &str) -> Markup {
    html! {
        header class="wca-head" {
            div {
                h1 class="wca-title" { (title) }
                p class="wca-subtitle" { (subtitle) }
            }
        }
    }
}

pub(crate) fn document(content: Markup, lang: Lang) -> Markup {
    html! {
        (DOCTYPE)
        html lang=(lang.tag()) {
            head {
                meta charset="utf-8";
                meta name="viewport" content="width=device-width, initial-scale=1";
                meta name="color-scheme" content="light dark";
                meta name="htmx-config" content=r#"{"responseHandling":[{"code":"401","swap":false,"error":true},{"code":"[23]..","swap":true},{"code":"[45]..","swap":true,"error":false}]}"#;
                title { (lang.text("panel.title")) }
                link rel="stylesheet" href="/assets/tokens.css";
                link rel="stylesheet" href="/assets/panel.css";
                script src="/assets/htmx.min.js" defer="defer" {}
                script src="/assets/panel.js" defer="defer" {}
            }
            body hx-headers=r#"{"x-wca-request":"1"}"#
                data-session-expired=(lang.text("panel.sessionExpired"))
                data-panel-unreachable=(lang.text("panel.unreachable")) {
                (content)
            }
        }
    }
}

pub(crate) fn nav(active: &str, lang: Lang) -> Markup {
    let tab = |key: &'static str, path: &str, id: &str| {
        html! {
            a class="wca-tab" href=(lang.link(path)) role="tab"
                aria-selected=(if active == id { "true" } else { "false" }) { (lang.text(key)) }
        }
    };
    html! {
        nav class="wca-nav" aria-label=(lang.text("nav.aria")) {
            span class="wca-nav-label" { (lang.text("nav.features")) }
            div class="wca-tabs" role="tablist" {
                (tab("nav.inbox", "/", "inbox"))
                (tab("nav.settings", "/settings", "settings"))
                (tab("nav.hooks", "/hooks", "hooks"))
                (tab("nav.projects", "/projects", "projects"))
            }
        }
    }
}

fn review_form(item: &Item, lang: Lang, full: bool) -> Markup {
    let status = item.status();
    let (target, form_id, error_id, note_id) = if full {
        (
            format!("#detail-item-{}", item.id),
            format!("review-form-{}", item.id),
            format!("review-error-{}", item.id),
            format!("review-note-{}", item.id),
        )
    } else {
        (
            format!("#item-{}", item.id),
            format!("card-review-form-{}", item.id),
            format!("review-error-{}", item.id),
            format!("card-review-note-{}", item.id),
        )
    };
    let action = lang.link(&format!("/items/{}/review", item.id));
    html! {
        form class="wca-issue-box wca-card-review" id=(form_id) method="post" action=(action)
            hx-post=(action) hx-target=(target) hx-swap="outerHTML" data-wca-review-form
            data-issue-empty=(lang.text("form.issueEmpty")) {
            @if lang.explicit() {
                input type="hidden" name="lang" value=(if lang.is_zh() { "zh" } else { "en" });
            }
            div class="wca-actions wca-card-actions" {
                button class="wca-btn" data-variant="outline" type="submit" name="kind" value="approve"
                    disabled[status == crate::inbox::Status::Approved] {
                    (lang.text("form.pass"))
                }
                details class="wca-card-flag" {
                    summary class="wca-btn" data-variant="primary" { (lang.text("form.issue")) }
                    div class="wca-card-flag-body" {
                        label class="wca-field" {
                            span class="wca-field-label" { (lang.text("review.label")) }
                            textarea class="wca-comment" name="note" id=(note_id) rows="2"
                                placeholder=(lang.text("review.placeholder")) data-wca-issue-note {}
                        }
                        button class="wca-btn" data-variant="primary" type="submit" name="kind" value="issue" {
                            (lang.text("form.submit"))
                        }
                    }
                }
            }
            p class="wca-form-error" id=(error_id) data-wca-form-error {}
        }
    }
}

fn card_markup(item: &Item, out_of_band: bool, lang: Lang) -> Markup {
    let status = item.status();
    html! {
        article id={ "item-" (item.id) } class="wca-letter" data-kind=(item.kind())
            data-status=(status.as_data_status())
            hx-swap-oob=[out_of_band.then_some("outerHTML")] {
            div class="wca-letter-head" {
                div class="wca-letter-origin" {
                    span class="wca-letter-glyph" { (kind_glyph(item)) }
                    span class="wca-kind" { (kind_label(kind_value(item), lang)) }
                    @if let Some(repo) = item.repo.as_deref().filter(|value| !value.is_empty()) {
                        span class="wca-repo" {
                            strong { (repo) }
                            @if let Some(pr) = item.pr {
                                " #" (pr)
                            }
                        }
                    } @else if let Some(thread) = item.thread.as_deref().filter(|value| !value.is_empty()) {
                        span class="wca-repo" { (lang.format("card.thread", &[("thread", thread)])) }
                    } @else {
                        span class="wca-repo" { (lang.text("card.inbox")) }
                    }
                    (state_tag(item, lang))
                }
                span class="wca-status-pill" data-tone=(status.as_data_tone()) { (status.label(lang)) }
            }
            h3 class="wca-letter-title" {
                a href=(lang.link(&detail_href(item))) {
                    @if item.title.trim().is_empty() { (lang.text("card.untitled")) } @else { (item.title) }
                }
            }
            p class="wca-meta" {
                (diff_markup(item, lang))
                time class="wca-letter-time" datetime=(item.display_time()) { (stamp_label(item.display_time(), lang)) }
            }
            div class="wca-letter-body" {
                (body_disclosure(item, lang))
            }
            div class="wca-letter-foot" {
                (review_form(item, lang, false))
                @if let Some(url) = item.url.as_deref().and_then(web_href) {
                    a class="wca-open" href=(url) target="_blank" rel="noopener noreferrer" { (lang.text("card.open")) }
                }
            }
        }
    }
}

pub(crate) fn card(item: &Item, lang: Lang) -> Markup {
    card_markup(item, false, lang)
}

pub fn card_oob(item: &Item, lang: Lang) -> Markup {
    card_markup(item, true, lang)
}

pub(crate) fn reviews(item: &Item, data_root: &Path, lang: Lang) -> Markup {
    html! {
        @if !item.review.is_empty() {
            div class="wca-reviews" {
                div class="wca-reviews-title" {
                    (lang.format("card.reviews", &[("count", &item.review.len().to_string())]))
                }
                @for (index, review) in item.review.iter().enumerate() {
                    @let approved = review.kind.eq_ignore_ascii_case("approve");
                    @let decided_kind = if approved { "approve" } else { "issue" };
                    @let pending = crate::credential::pending(data_root, item, index, decided_kind);
                    div class="wca-review" {
                        div class="wca-review-head" {
                            span class="wca-tag" data-tone=(if approved { "success" } else { "danger" }) {
                                @if approved { (lang.text("review.approve")) } @else { (lang.text("review.issue")) }
                            }
                            span class="wca-review-time" { (stamp_label(review.at.as_deref().unwrap_or(""), lang)) }
                            span class="wca-tag" data-tone=(if pending { "pending" } else { "success" }) {
                                @if pending { (lang.text("review.pending")) } @else { (lang.text("review.delivered")) }
                            }
                        }
                        @if !review.text.trim().is_empty() {
                            p class="wca-review-text" { (review.text) }
                        }
                    }
                }
            }
        }
    }
}

/// The body shown when a card is expanded in place. It is deliberately not a
/// whole second card: the old panel expanded the PR description inside the
/// letter, and a nested `<article>` would break the grid's semantics.
pub fn detail_body(item: &Item, data_root: &Path, lang: Lang) -> Markup {
    html! {
        div class="wca-md" { (body_markup(item, lang)) }
        (reviews(item, data_root, lang))
    }
}

pub(crate) fn full_card(item: &Item, data_root: &Path, lang: Lang) -> Markup {
    let status = item.status();
    html! {
        article id={ "detail-item-" (item.id) } class="wca-letter" data-kind=(item.kind()) data-status=(status.as_data_status()) {
            div class="wca-letter-head" {
                div class="wca-letter-origin" {
                    span class="wca-letter-glyph" { (kind_glyph(item)) }
                    span class="wca-kind" { (kind_label(kind_value(item), lang)) }
                    @if let Some(repo) = item.repo.as_deref().filter(|value| !value.is_empty()) {
                        span class="wca-repo" {
                            strong { (repo) }
                            @if let Some(pr) = item.pr {
                                " #" (pr)
                            }
                        }
                    } @else if let Some(thread) = item.thread.as_deref().filter(|value| !value.is_empty()) {
                        span class="wca-repo" { (lang.format("card.thread", &[("thread", thread)])) }
                    } @else {
                        span class="wca-repo" { (lang.text("card.inbox")) }
                    }
                    (state_tag(item, lang))
                }
                span class="wca-status-pill" data-tone=(status.as_data_tone()) { (status.label(lang)) }
            }
            h3 class="wca-letter-title" {
                @if item.title.trim().is_empty() { (lang.text("card.untitled")) } @else { (item.title) }
            }
            p class="wca-meta" {
                (diff_markup(item, lang))
                time class="wca-letter-time" datetime=(item.display_time()) { (stamp_label(item.display_time(), lang)) }
            }
            div class="wca-letter-body" {
                div class="wca-md" { (body_markup(item, lang)) }
                (reviews(item, data_root, lang))
            }
            div class="wca-letter-foot" {
                (review_form(item, lang, true))
                @if let Some(url) = item.url.as_deref().and_then(web_href) {
                    a class="wca-open" href=(url) target="_blank" rel="noopener noreferrer" { (lang.text("card.open")) }
                }
            }
        }
    }
}

fn groups<'a, I>(items: I, lang: Lang) -> Vec<(String, String, Vec<&'a Item>)>
where
    I: IntoIterator<Item = &'a Item>,
{
    // `groupByDay` in `webui/src/inbox.js` keys into a Map, so the same day is
    // one section even when items with a missing `at` sit between its entries.
    let mut groups: Vec<(String, String, Vec<&'a Item>)> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for item in items {
        let key = day_key(item.display_time());
        let position = *index.entry(key.clone()).or_insert_with(|| {
            groups.push((key, day_label(item.display_time(), lang), Vec::new()));
            groups.len() - 1
        });
        groups[position].2.push(item);
    }
    groups
}

fn filter_kind_label(value: &str, lang: Lang) -> String {
    if value == "all" {
        lang.text("filter.kind.all").to_string()
    } else {
        kind_label(value, lang)
    }
}

fn inbox_filters(
    items: &[Item],
    filters: &Filters,
    view: &crate::filters::View<'_>,
    now: DateTime<Local>,
    lang: Lang,
) -> Markup {
    let counts = [
        (StatusFilter::All, view.all),
        (StatusFilter::Pending, view.pending),
        (StatusFilter::Issue, view.issue),
        (StatusFilter::Approved, view.approved),
    ];
    let kinds = available_kinds(items);
    let repos = available_repos(items);
    let times = [
        TimeFilter::All,
        TimeFilter::Day,
        TimeFilter::Week,
        TimeFilter::Custom,
    ];
    let updated = now.format("%H:%M:%S").to_string();
    html! {
        div class="wca-inbox-filters" {
            div class="wca-filter-row" {
                div class="wca-segmented" role="group" aria-label=(lang.text("filter.label")) {
                    @for (status, count) in counts {
                        a class="wca-segment" href=(filters.with_status(status).url(lang))
                            aria-pressed=(if filters.status == status { "true" } else { "false" }) {
                            span { (lang.text(status.label_key())) }
                            span class="wca-segment-count" { (count) }
                        }
                    }
                }
                a class="wca-btn" data-variant="outline" href=(filters.url(lang)) {
                    (lang.text("refresh"))
                }
            }
            form class="wca-filterbar" method="get" action="/" data-wca-filters {
                @if lang.explicit() {
                    input type="hidden" name="lang" value=(if lang.is_zh() { "zh" } else { "en" });
                }
                input type="hidden" name="status" value=(filters.status.as_str());
                label class="wca-field" {
                    span class="wca-field-label" { (lang.text("filter.kind")) }
                    select class="wca-select" name="kind" data-wca-autosubmit {
                        option value="all" selected[filters.kind == "all"] {
                            (lang.text("filter.kind.all"))
                        }
                        @for kind in &kinds {
                            option value=(kind) selected[filters.kind == *kind] {
                                (filter_kind_label(kind, lang))
                            }
                        }
                    }
                }
                label class="wca-field" {
                    span class="wca-field-label" { (lang.text("filter.repo")) }
                    select class="wca-select" name="repo" data-wca-autosubmit
                        disabled[filters.kind == "spv_message"] {
                        option value="all" selected[filters.repo == "all"] {
                            (lang.text("filter.repo.all"))
                        }
                        @for repo in &repos {
                            option value=(repo) selected[filters.repo == *repo] { (repo) }
                        }
                    }
                }
                label class="wca-field" {
                    span class="wca-field-label" { (lang.text("filter.time")) }
                    select class="wca-select" name="time" data-wca-autosubmit {
                        @for time in times {
                            option value=(time.as_str()) selected[filters.time == time] {
                                (lang.text(time.label_key()))
                            }
                        }
                    }
                }
                @if filters.time == TimeFilter::Custom {
                    label class="wca-field" {
                        span class="wca-field-label" { (lang.text("filter.time.since")) }
                        input class="wca-date" type="date" name="since" data-wca-autosubmit
                            value=(filters.since.map(|date| date.format("%Y-%m-%d").to_string()).unwrap_or_default());
                    }
                    label class="wca-field" {
                        span class="wca-field-label" { (lang.text("filter.time.until")) }
                        input class="wca-date" type="date" name="until" data-wca-autosubmit
                            value=(filters.until.map(|date| date.format("%Y-%m-%d").to_string()).unwrap_or_default());
                    }
                }
                noscript {
                    button class="wca-btn" data-variant="outline" type="submit" {
                        (lang.text("filter.label"))
                    }
                }
                p class="wca-filter-stats" {
                    (lang.format("status.loaded", &[
                        ("count", &view.items.len().to_string()),
                        ("time", &updated),
                    ]))
                }
            }
        }
    }
}

pub(crate) fn index_page(
    items: &[Item],
    now: DateTime<Local>,
    lang: Lang,
    style: &str,
    filters: &Filters,
) -> Markup {
    let view = filters.view(items, now);
    let grouped = groups(view.items.iter().copied(), lang);
    document(
        html! {
            div class="wca-page" data-wca-style=(style) {
                (head("wheelchair-agent", lang.text("panel.subtitle")))
                (nav("inbox", lang))
                section class="wca-feature" {
                    div class="wca-feature-head" {
                        div class="wca-feature-heading" {
                            h2 class="wca-feature-title" { (lang.text("feature.inbox.title")) }
                            p class="wca-feature-desc" { (lang.text("feature.inbox.description")) }
                        }
                    }
                    div class="wca-feature-body" {
                        (inbox_filters(items, filters, &view, now, lang))
                        @if view.items.is_empty() {
                            @if items.is_empty() {
                                p class="wca-empty" { (lang.text("inbox.empty")) }
                            } @else {
                                p class="wca-empty" { (lang.text("filter.empty")) }
                            }
                        } @else {
                            div class="wca-days" {
                                @for (key, label, entries) in &grouped {
                                    section class="wca-day" data-day=(key) aria-label=(label) {
                                        div class="wca-day-rail" {
                                            span class="wca-day-label" { (label) }
                                        }
                                        div class="wca-cards" {
                                            @for item in entries {
                                                (card(item, lang))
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

pub fn item_page(item: &Item, data_root: &Path, lang: Lang, style: &str) -> Markup {
    document(
        html! {
            div class="wca-page" data-wca-style=(style) {
                (head("wheelchair-agent", lang.text("panel.subtitle")))
                (nav("inbox", lang))
                section class="wca-feature" {
                    div class="wca-feature-head" {
                        div class="wca-feature-heading" {
                            h2 class="wca-feature-title" { (lang.text("item.title")) }
                            p class="wca-feature-desc" { (lang.text("item.desc")) }
                        }
                        div class="wca-toolbar" {
                            a class="wca-open" href=(lang.link("/")) { (lang.text("item.back")) }
                        }
                    }
                    div class="wca-feature-body" {
                        (full_card(item, data_root, lang))
                    }
                }
            }
        },
        lang,
    )
}

pub fn item_body(item: &Item, data_root: &Path, lang: Lang) -> Markup {
    detail_body(item, data_root, lang)
}

pub fn not_found_page(lang: Lang, style: &str) -> Markup {
    document(
        html! {
            div class="wca-page" data-wca-style=(style) {
                (head("wheelchair-agent", lang.text("panel.subtitle")))
                (nav("inbox", lang))
                section class="wca-feature" {
                    div class="wca-feature-head" {
                        div class="wca-feature-heading" {
                            h2 class="wca-feature-title" { (lang.text("notFound.title")) }
                            p class="wca-feature-desc" { (lang.text("notFound.desc")) }
                        }
                    }
                    div class="wca-feature-body" {
                        p class="wca-empty" { (lang.text("notFound.hint")) }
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

    #[test]
    fn failure_kind_is_translated_in_both_languages() {
        assert_eq!(kind_label("failure", Lang::chinese()), "失败");
        assert_eq!(kind_label("failure", Lang::english()), "Failure");
    }

    #[test]
    fn card_body_is_collapsed_markdown_and_escapes_raw_html() {
        let item = Item {
            id: "abc".into(),
            title: "T".into(),
            body: Some("## What changed\n\n<script>alert(1)</script>\n\n- one\n  - two".into()),
            ..Default::default()
        };
        let markup = card_markup(&item, false, Lang::english()).into_string();
        assert!(markup.contains("<details class=\"wca-disclosure\">"));
        assert!(!markup.contains("<details class=\"wca-disclosure\" open"));
        assert!(markup.contains("<h2>What changed</h2>"));
        assert!(markup.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
        assert!(!markup.contains("<script>alert(1)</script>"));
        assert!(!markup.contains("## What changed"));
    }

    #[test]
    fn diff_is_absent_without_line_data() {
        let mut item = Item {
            id: "a".into(),
            pr: Some(1),
            ..Default::default()
        };
        let markup = card_markup(&item, false, Lang::english()).into_string();
        assert!(!markup.contains("wca-meta-diff"));

        item.additions = Some(0);
        item.deletions = Some(0);
        item.changed_files = Some(3);
        let markup = card_markup(&item, false, Lang::english()).into_string();
        assert!(!markup.contains("wca-meta-diff"));

        item.deletions = None;
        item.additions = Some(5);
        let markup = card_markup(&item, false, Lang::english()).into_string();
        assert!(markup.contains("+5"));
        assert!(!markup.contains("−0"));
    }

    #[test]
    fn empty_inbox_and_empty_filter_have_distinct_copy() {
        let lang = Lang::english();
        let filters = crate::filters::Filters::default();
        let empty = index_page(&[], Local::now(), lang, "fluid", &filters).into_string();
        assert!(empty.contains(lang.text("inbox.empty")));
        assert!(!empty.contains(lang.text("filter.empty")));

        let item = Item {
            id: "a".into(),
            at: Some("2026-11-30T10:00:00Z".into()),
            review: vec![crate::inbox::Review {
                kind: "approve".into(),
                ..Default::default()
            }],
            ..Default::default()
        };
        let filtered = index_page(&[item], Local::now(), lang, "fluid", &filters).into_string();
        assert!(filtered.contains(lang.text("filter.empty")));
        assert!(!filtered.contains(lang.text("inbox.empty")));
    }

    #[test]
    fn external_links_are_absolute_web_urls_only() {
        assert_eq!(
            web_href("https://github.com/a/b/pull/1"),
            Some("https://github.com/a/b/pull/1")
        );
        assert_eq!(web_href("http://example.com"), Some("http://example.com"));
        assert_eq!(web_href(" javascript:alert(1)"), None);
        assert_eq!(web_href("data:text/html,hi"), None);
        assert_eq!(web_href("/relative"), None);
        assert_eq!(web_href("https://example.com/a b"), None);
    }

    #[test]
    fn one_day_renders_once_even_when_items_are_not_adjacent() {
        let first = Item {
            id: "a".into(),
            at: Some("2026-11-30T10:00:00Z".into()),
            ..Default::default()
        };
        let second = Item {
            id: "b".into(),
            at: Some("2026-11-28T10:00:00Z".into()),
            ..Default::default()
        };
        let third = Item {
            id: "c".into(),
            at: Some("2026-11-30T09:00:00Z".into()),
            ..Default::default()
        };
        let items = [first, second, third];
        let grouped = groups(&items, Lang::english());
        assert_eq!(grouped.len(), 2);
        assert_eq!(grouped[0].2.len(), 2);
        assert_eq!(grouped[1].2.len(), 1);
    }

    #[test]
    fn pages_escape_titles_and_bodies() {
        let item = Item {
            id: "abc".into(),
            title: "<script>alert(1)</script>".into(),
            body: Some("<b>hello</b>".into()),
            ..Default::default()
        };
        let markup = item_page(&item, Path::new("/tmp"), Lang::english(), "fluid").into_string();
        assert!(markup.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
        assert!(!markup.contains("<script>alert(1)</script>"));
        assert!(markup.contains("&lt;b&gt;hello&lt;/b&gt;"));
    }

    fn assert_blank_anchors_are_safe(markup: &str) {
        let mut rest = markup;
        while let Some(index) = rest.find("target=\"_blank\"") {
            let before = &rest[..index];
            let start = before.rfind("<a ").expect("target belongs to an anchor");
            let end = rest[index..].find('>').expect("anchor tag must close") + index + 1;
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
            rest = &rest[index + "target=\"_blank\"".len()..];
        }
    }

    #[test]
    fn external_blank_links_are_safe() {
        let item = Item {
            id: "abc".into(),
            title: "A pull request".into(),
            url: Some("https://github.com/nihaoWX/wheelchair-agent/pull/7".into()),
            repo: Some("nihaoWX/wheelchair-agent".into()),
            thread: Some("github:7".into()),
            ..Default::default()
        };
        let now = Local::now();
        assert_blank_anchors_are_safe(
            &index_page(
                &[item.clone()],
                now,
                Lang::english(),
                "fluid",
                &crate::filters::Filters::default(),
            )
            .into_string(),
        );
        assert_blank_anchors_are_safe(
            &item_page(&item, Path::new("/tmp"), Lang::english(), "fluid").into_string(),
        );
        assert_blank_anchors_are_safe(&not_found_page(Lang::chinese(), "minimal").into_string());
    }

    #[test]
    fn shell_order_is_head_then_nav_then_feature() {
        let markup = item_page(
            &Item::default(),
            Path::new("/tmp"),
            Lang::english(),
            "fluid",
        )
        .into_string();
        let head = markup.find("class=\"wca-head\"").unwrap();
        let nav = markup.find("class=\"wca-nav\"").unwrap();
        let feature = markup.find("class=\"wca-feature\"").unwrap();
        assert!(head < nav && nav < feature);
    }
}
