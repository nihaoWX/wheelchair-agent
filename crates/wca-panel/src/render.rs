//! Server-rendered HTML.
//!
//! The markup deliberately reuses the class names and data attributes already
//! defined by `assets/panel.css`; the panel owns no styles of its own beyond
//! the tokens and the small htmx detail-container glue in `assets/tokens.css`.

use std::collections::HashMap;
use std::path::Path;

use chrono::{DateTime, Local};
use maud::{html, Markup, DOCTYPE};

use crate::inbox::Item;

const SUMMARY_CHARS: usize = 160;

fn parse_stamp(value: &str) -> Option<DateTime<Local>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|stamp| stamp.with_timezone(&Local))
}

pub(crate) fn stamp_label(value: &str) -> String {
    match parse_stamp(value) {
        Some(stamp) => stamp.format("%m月%d日 %H:%M").to_string(),
        None if value.trim().is_empty() => "时间未知".to_string(),
        None => value.to_string(),
    }
}

fn day_key(value: &str) -> String {
    parse_stamp(value)
        .map(|stamp| stamp.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "unknown".to_string())
}

fn day_label(value: &str) -> String {
    parse_stamp(value)
        .map(|stamp| stamp.format("%Y年%m月%d日").to_string())
        .unwrap_or_else(|| "日期未知".to_string())
}

fn summary(body: Option<&str>) -> String {
    let text = body
        .unwrap_or("")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = text.chars();
    let head: String = chars.by_ref().take(SUMMARY_CHARS).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

fn paragraphs(body: Option<&str>) -> Vec<String> {
    let body = body.unwrap_or("").replace("\r\n", "\n");
    body.split("\n\n")
        .map(str::trim)
        .filter(|block| !block.is_empty())
        .map(str::to_string)
        .collect()
}

fn kind_glyph(item: &Item) -> &'static str {
    if item.is_message() {
        "✉"
    } else {
        "↗"
    }
}

fn kind_label(item: &Item) -> &'static str {
    if item.is_message() {
        "决策信"
    } else {
        "拉取请求"
    }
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

fn body_href(item: &Item) -> String {
    format!("/items/{}/body", item.id)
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

pub(crate) fn document(content: Markup) -> Markup {
    html! {
        (DOCTYPE)
        html lang="zh-CN" {
            head {
                meta charset="utf-8";
                meta name="viewport" content="width=device-width, initial-scale=1";
                meta name="color-scheme" content="light dark";
                meta name="htmx-config" content=r#"{"responseHandling":[{"code":"[23]..","swap":true},{"code":"[45]..","swap":true,"error":false}]}"#;
                title { "wheelchair-agent · 面板" }
                link rel="stylesheet" href="/assets/tokens.css";
                link rel="stylesheet" href="/assets/panel.css";
                script src="/assets/htmx.min.js" defer="defer" {}
            }
            body hx-headers=r#"{"x-wca-request":"1"}"# {
                (content)
            }
        }
    }
}

pub(crate) fn nav(active: &str) -> Markup {
    html! {
        nav class="wca-nav" aria-label="面板页面" {
            span class="wca-nav-label" { "面板" }
            div class="wca-tabs" role="tablist" {
                a class="wca-tab" href="/" role="tab"
                    aria-selected=(if active == "inbox" { "true" } else { "false" }) { "收件箱" }
                a class="wca-tab" href="/settings" role="tab"
                    aria-selected=(if active == "settings" { "true" } else { "false" }) { "设置" }
                a class="wca-tab" href="/hooks" role="tab"
                    aria-selected=(if active == "hooks" { "true" } else { "false" }) { "插口" }
                a class="wca-tab" href="/projects" role="tab"
                    aria-selected=(if active == "projects" { "true" } else { "false" }) { "项目" }
            }
        }
    }
}

fn card_markup(item: &Item, out_of_band: bool) -> Markup {
    let status = item.status();
    let summary = summary(item.body.as_deref());
    html! {
        article id={ "item-" (item.id) } class="wca-letter" data-kind=(item.kind())
            data-status=(status.as_data_status())
            hx-swap-oob=(if out_of_band { "outerHTML" } else { "false" }) {
            div class="wca-letter-head" {
                div class="wca-letter-origin" {
                    span class="wca-letter-glyph" { (kind_glyph(item)) }
                    span class="wca-kind" { (kind_label(item)) }
                    @if let Some(repo) = item.repo.as_deref().filter(|value| !value.is_empty()) {
                        span class="wca-repo" {
                            strong { (repo) }
                            @if let Some(pr) = item.pr {
                                " #" (pr)
                            }
                        }
                    } @else if let Some(thread) = item.thread.as_deref().filter(|value| !value.is_empty()) {
                        span class="wca-repo" { "线程：" (thread) }
                    } @else {
                        span class="wca-repo" { "收件箱" }
                    }
                    @if let Some(state) = item.state_label() {
                        span class="wca-tag wca-state-tag" data-tone=(item.state_tone()) { (state) }
                    }
                }
                span class="wca-status-pill" data-tone=(status.as_data_tone()) { (status.label()) }
            }
            h3 class="wca-letter-title" {
                a href=(detail_href(item)) hx-get=(body_href(item)) hx-target="#inbox-detail" hx-swap="innerHTML show:#inbox-detail:top" {
                    @if item.title.trim().is_empty() { "（无标题）" } @else { (item.title) }
                }
            }
            p class="wca-meta" {
                @if item.pr.is_some()
                    && (item.additions.is_some() || item.deletions.is_some() || item.changed_files.is_some())
                {
                    span class="wca-meta-diff" {
                        span class="wca-diff wca-added" { "+" (item.additions.unwrap_or(0)) }
                        " "
                        span class="wca-diff wca-removed" { "−" (item.deletions.unwrap_or(0)) }
                        " "
                        span { (item.changed_files.unwrap_or(0)) " 个文件" }
                    }
                }
                time class="wca-letter-time" datetime=(item.display_time()) { (stamp_label(item.display_time())) }
            }
            @if !summary.is_empty() {
                div class="wca-letter-body" {
                    p { (summary) }
                }
            }
            div class="wca-letter-foot" {
                a class="wca-open" href=(detail_href(item)) hx-get=(body_href(item)) hx-target="#inbox-detail" hx-swap="innerHTML show:#inbox-detail:top" {
                    "查看正文"
                }
                @if let Some(url) = item.url.as_deref().and_then(web_href) {
                    a class="wca-open" href=(url) target="_blank" rel="noopener noreferrer" { "打开 GitHub" }
                }
            }
        }
    }
}

fn card(item: &Item) -> Markup {
    card_markup(item, false)
}

pub fn card_oob(item: &Item) -> Markup {
    card_markup(item, true)
}

fn reviews(item: &Item, data_root: &Path) -> Markup {
    html! {
        @if !item.review.is_empty() {
            div class="wca-reviews" {
                div class="wca-reviews-title" { "审查意见 · " (item.review.len()) }
                @for (index, review) in item.review.iter().enumerate() {
                    @let approved = review.kind.eq_ignore_ascii_case("approve");
                    @let pending = !approved && crate::credential::pending(data_root, item, index, "issue");
                    div class="wca-review" {
                        div class="wca-review-head" {
                            span class="wca-tag" data-tone=(if approved { "success" } else { "danger" }) {
                                @if approved { "批准" } @else { "意见" }
                            }
                            span class="wca-review-time" { (stamp_label(review.at.as_deref().unwrap_or(""))) }
                            @if !approved {
                                span class="wca-tag" data-tone=(if pending { "pending" } else { "success" }) {
                                    @if pending { "待通知" } @else { "已通知" }
                                }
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

pub(crate) fn full_card(item: &Item, data_root: &Path) -> Markup {
    let status = item.status();
    let blocks = paragraphs(item.body.as_deref());
    html! {
        article id={ "detail-item-" (item.id) } class="wca-letter" data-kind=(item.kind()) data-status=(status.as_data_status()) {
            div class="wca-letter-head" {
                div class="wca-letter-origin" {
                    span class="wca-letter-glyph" { (kind_glyph(item)) }
                    span class="wca-kind" { (kind_label(item)) }
                    @if let Some(repo) = item.repo.as_deref().filter(|value| !value.is_empty()) {
                        span class="wca-repo" {
                            strong { (repo) }
                            @if let Some(pr) = item.pr {
                                " #" (pr)
                            }
                        }
                    } @else if let Some(thread) = item.thread.as_deref().filter(|value| !value.is_empty()) {
                        span class="wca-repo" { "线程：" (thread) }
                    } @else {
                        span class="wca-repo" { "收件箱" }
                    }
                    @if let Some(state) = item.state_label() {
                        span class="wca-tag wca-state-tag" data-tone=(item.state_tone()) { (state) }
                    }
                }
                span class="wca-status-pill" data-tone=(status.as_data_tone()) { (status.label()) }
            }
            h3 class="wca-letter-title" {
                @if item.title.trim().is_empty() { "（无标题）" } @else { (item.title) }
            }
            p class="wca-meta" {
                @if item.pr.is_some()
                    && (item.additions.is_some() || item.deletions.is_some() || item.changed_files.is_some())
                {
                    span class="wca-meta-diff" {
                        span class="wca-diff wca-added" { "+" (item.additions.unwrap_or(0)) }
                        " "
                        span class="wca-diff wca-removed" { "−" (item.deletions.unwrap_or(0)) }
                        " "
                        span { (item.changed_files.unwrap_or(0)) " 个文件" }
                    }
                }
                time class="wca-letter-time" datetime=(item.display_time()) { (stamp_label(item.display_time())) }
            }
            div class="wca-letter-body" {
                div class="wca-md" {
                    @if blocks.is_empty() {
                        p class="wca-empty" { "（无正文）" }
                    }
                    @for block in &blocks {
                        p { (block) }
                    }
                }
                (reviews(item, data_root))
            }
            div class="wca-letter-foot" {
                a class="wca-open" href=(detail_href(item)) { "固定链接" }
                @if let Some(url) = item.url.as_deref().and_then(web_href) {
                    a class="wca-open" href=(url) target="_blank" rel="noopener noreferrer" { "打开 GitHub" }
                }
            }
            form class="wca-issue-box" id={ "review-form-" (item.id) }
                method="post"
                action={ "/items/" (item.id) "/review" }
                hx-post={ "/items/" (item.id) "/review" }
                hx-target={ "#detail-item-" (item.id) } hx-swap="outerHTML" {
                label class="wca-field" {
                    span class="wca-field-label" { "审阅说明（标记“有问题”时必填）" }
                    textarea class="wca-comment" name="note" id={ "review-note-" (item.id) }
                        placeholder="写一句说明；通过时可以留空" {}
                }
                div class="wca-actions" {
                    button class="wca-btn" data-variant="primary" type="submit" name="kind" value="approve" { "通过" }
                    button class="wca-btn" data-variant="outline" type="submit" name="kind" value="issue" { "有问题" }
                }
                p class="wca-form-error" id={ "review-error-" (item.id) } {}
            }
        }
    }
}

fn groups(items: &[Item]) -> Vec<(String, String, Vec<&Item>)> {
    // `groupByDay` in `webui/src/inbox.js` keys into a Map, so the same day is
    // one section even when items with a missing `at` sit between its entries.
    let mut groups: Vec<(String, String, Vec<&Item>)> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for item in items {
        let key = day_key(item.display_time());
        let position = *index.entry(key.clone()).or_insert_with(|| {
            groups.push((key, day_label(item.display_time()), Vec::new()));
            groups.len() - 1
        });
        groups[position].2.push(item);
    }
    groups
}

pub fn index_page(items: &[Item], now: DateTime<Local>) -> Markup {
    let grouped = groups(items);
    let count = items.len();
    document(html! {
        div class="wca-page" data-wca-style="fluid" {
            (nav("inbox"))
            (head("wheelchair-agent", "本地只读面板"))
            section class="wca-feature" {
                div class="wca-feature-head" {
                    div class="wca-feature-heading" {
                        h2 class="wca-feature-title" { "收件箱" }
                        p class="wca-feature-desc" { "只读 · 服务端渲染 · htmx 局部加载" }
                    }
                    div class="wca-toolbar" {
                        span class="wca-status" { (count) " 封信 · " (now.format("%m月%d日 %H:%M")) }
                    }
                }
                div class="wca-feature-body" {
                    div id="inbox-detail" aria-live="polite" {}
                    @if items.is_empty() {
                        p class="wca-empty" { "收件箱是空的。" }
                    } @else {
                        div class="wca-days" {
                            @for (key, label, entries) in &grouped {
                                section class="wca-day" data-day=(key) aria-label=(label) {
                                    div class="wca-cards" {
                                        @for item in entries {
                                            (card(item))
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

pub fn item_page(item: &Item, data_root: &Path) -> Markup {
    document(html! {
        div class="wca-page" data-wca-style="fluid" {
            (nav("inbox"))
            (head("wheelchair-agent", "收件箱 · 单条"))
            section class="wca-feature" {
                div class="wca-feature-head" {
                    div class="wca-feature-heading" {
                        h2 class="wca-feature-title" { "单条正文" }
                        p class="wca-feature-desc" { "只读 · 服务端渲染" }
                    }
                    div class="wca-toolbar" {
                        a class="wca-open" href="/" { "← 返回收件箱" }
                    }
                }
                div class="wca-feature-body" {
                    (full_card(item, data_root))
                }
            }
        }
    })
}

pub fn item_body(item: &Item, data_root: &Path) -> Markup {
    full_card(item, data_root)
}

pub fn not_found_page() -> Markup {
    document(html! {
        div class="wca-page" data-wca-style="fluid" {
            (nav("inbox"))
            (head("wheelchair-agent", "本地只读面板"))
            section class="wca-feature" {
                div class="wca-feature-head" {
                    div class="wca-feature-heading" {
                        h2 class="wca-feature-title" { "找不到这封信" }
                        p class="wca-feature-desc" { "它可能已经被归档或被删除。" }
                    }
                }
                div class="wca-feature-body" {
                    p class="wca-empty" { "返回收件箱重新选择。" }
                    a class="wca-open" href="/" { "← 返回收件箱" }
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_collapses_whitespace_and_truncates() {
        let text = format!("{}\n\nsecond", "word ".repeat(80));
        let value = summary(Some(&text));
        assert!(value.ends_with('…'));
        assert!(value.chars().count() <= SUMMARY_CHARS + 1);
        assert!(!value.contains('\n'));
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
        let grouped = groups(&items);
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
        let markup = item_page(&item, Path::new("/tmp")).into_string();
        assert!(markup.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
        assert!(!markup.contains("<script>alert(1)</script>"));
        assert!(markup.contains("&lt;b&gt;hello&lt;/b&gt;"));
    }
}
