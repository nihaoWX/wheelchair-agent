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
use crate::inbox::Item;

const SUMMARY_CHARS: usize = 160;

fn parse_stamp(value: &str) -> Option<DateTime<Local>> {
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
    let unknown = lang.text("date.unknown");
    match parse_stamp(value) {
        Some(stamp) => {
            if lang.is_zh() {
                stamp.format("%Y年%m月%d日").to_string()
            } else {
                stamp.format("%B %-d, %Y").to_string()
            }
        }
        None => unknown.to_string(),
    }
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

fn kind_label(item: &Item, lang: Lang) -> &'static str {
    if item.is_message() {
        lang.text("kind.spv_message")
    } else {
        lang.text("kind.pr")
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

fn body_href(item: &Item) -> String {
    format!("/items/{}/body", item.id)
}

fn body_target(item: &Item) -> String {
    format!("#inbox-item-body-{}", item.id)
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

fn card_markup(item: &Item, out_of_band: bool, lang: Lang) -> Markup {
    let status = item.status();
    let summary = summary(item.body.as_deref());
    html! {
        article id={ "item-" (item.id) } class="wca-letter" data-kind=(item.kind())
            data-status=(status.as_data_status())
            hx-swap-oob=[out_of_band.then_some("outerHTML")] {
            div class="wca-letter-head" {
                div class="wca-letter-origin" {
                    span class="wca-letter-glyph" { (kind_glyph(item)) }
                    span class="wca-kind" { (kind_label(item, lang)) }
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
                    @if let Some(state) = state_text(item, lang) {
                        span class="wca-tag wca-state-tag" data-tone=(item.state_tone()) { (state) }
                    }
                }
                span class="wca-status-pill" data-tone=(status.as_data_tone()) { (status.label(lang)) }
            }
            h3 class="wca-letter-title" {
                a href=(lang.link(&detail_href(item))) {
                    @if item.title.trim().is_empty() { (lang.text("card.untitled")) } @else { (item.title) }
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
                        span {
                            (lang.format("card.files", &[("count", &item.changed_files.unwrap_or(0).to_string())]))
                        }
                    }
                }
                time class="wca-letter-time" datetime=(item.display_time()) { (stamp_label(item.display_time(), lang)) }
            }
            @if !summary.is_empty() {
                div class="wca-letter-body" {
                    p { (summary) }
                }
            }
            div class="wca-letter-foot" {
                a class="wca-open" href=(lang.link(&detail_href(item))) hx-get=(lang.link(&body_href(item)))
                    hx-target=(body_target(item)) hx-swap="innerHTML" { (lang.text("card.viewBody")) }
                @if let Some(url) = item.url.as_deref().and_then(web_href) {
                    a class="wca-open" href=(url) target="_blank" rel="noopener noreferrer" { (lang.text("card.open")) }
                }
            }
            div id={ "inbox-item-body-" (item.id) } class="wca-letter-detail" {}
            form class="wca-issue-box wca-card-review" id={ "card-review-form-" (item.id) }
                method="post"
                action=(lang.link(&format!("/items/{}/review", item.id)))
                hx-post=(lang.link(&format!("/items/{}/review", item.id)))
                hx-target={ "#item-" (item.id) } hx-swap="outerHTML" {
                @if lang.explicit() {
                    input type="hidden" name="lang" value=(if lang.is_zh() { "zh" } else { "en" });
                }
                div class="wca-actions wca-card-actions" {
                    button class="wca-btn" data-variant="outline" type="submit" name="kind" value="approve" {
                        (lang.text("form.pass"))
                    }
                    details class="wca-card-flag" {
                        summary class="wca-btn" data-variant="primary" { (lang.text("form.issue")) }
                        div class="wca-card-flag-body" {
                            label class="wca-field" {
                                span class="wca-field-label" { (lang.text("review.label")) }
                                textarea class="wca-comment" name="note" id={ "card-review-note-" (item.id) }
                                    rows="2" placeholder=(lang.text("review.placeholder")) {}
                            }
                            button class="wca-btn" data-variant="primary" type="submit" name="kind" value="issue" {
                                (lang.text("form.issue"))
                            }
                        }
                    }
                }
                p class="wca-form-error" id={ "review-error-" (item.id) } {}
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
    let blocks = paragraphs(item.body.as_deref());
    html! {
        div class="wca-md" {
            @if blocks.is_empty() {
                p class="wca-empty" { (lang.text("card.noBody")) }
            }
            @for block in &blocks {
                p { (block) }
            }
        }
        (reviews(item, data_root, lang))
    }
}

pub(crate) fn full_card(item: &Item, data_root: &Path, lang: Lang) -> Markup {
    let status = item.status();
    let blocks = paragraphs(item.body.as_deref());
    html! {
        article id={ "detail-item-" (item.id) } class="wca-letter" data-kind=(item.kind()) data-status=(status.as_data_status()) {
            div class="wca-letter-head" {
                div class="wca-letter-origin" {
                    span class="wca-letter-glyph" { (kind_glyph(item)) }
                    span class="wca-kind" { (kind_label(item, lang)) }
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
                    @if let Some(state) = state_text(item, lang) {
                        span class="wca-tag wca-state-tag" data-tone=(item.state_tone()) { (state) }
                    }
                }
                span class="wca-status-pill" data-tone=(status.as_data_tone()) { (status.label(lang)) }
            }
            h3 class="wca-letter-title" {
                @if item.title.trim().is_empty() { (lang.text("card.untitled")) } @else { (item.title) }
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
                        span {
                            (lang.format("card.files", &[("count", &item.changed_files.unwrap_or(0).to_string())]))
                        }
                    }
                }
                time class="wca-letter-time" datetime=(item.display_time()) { (stamp_label(item.display_time(), lang)) }
            }
            div class="wca-letter-body" {
                div class="wca-md" {
                    @if blocks.is_empty() {
                        p class="wca-empty" { (lang.text("card.noBody")) }
                    }
                    @for block in &blocks {
                        p { (block) }
                    }
                }
                (reviews(item, data_root, lang))
            }
            div class="wca-letter-foot" {
                a class="wca-open" href=(lang.link(&detail_href(item))) { (lang.text("card.permalink")) }
                @if let Some(url) = item.url.as_deref().and_then(web_href) {
                    a class="wca-open" href=(url) target="_blank" rel="noopener noreferrer" { (lang.text("card.open")) }
                }
            }
            form class="wca-issue-box" id={ "review-form-" (item.id) }
                method="post"
                action=(lang.link(&format!("/items/{}/review", item.id)))
                hx-post=(lang.link(&format!("/items/{}/review", item.id)))
                hx-target={ "#detail-item-" (item.id) } hx-swap="outerHTML" {
                @if lang.explicit() {
                    input type="hidden" name="lang" value=(if lang.is_zh() { "zh" } else { "en" });
                }
                label class="wca-field" {
                    span class="wca-field-label" { (lang.text("review.label")) }
                    textarea class="wca-comment" name="note" id={ "review-note-" (item.id) }
                        placeholder=(lang.text("review.placeholder")) {}
                }
                div class="wca-actions" {
                    button class="wca-btn" data-variant="primary" type="submit" name="kind" value="approve" { (lang.text("form.pass")) }
                    button class="wca-btn" data-variant="outline" type="submit" name="kind" value="issue" { (lang.text("form.issue")) }
                }
                p class="wca-form-error" id={ "review-error-" (item.id) } {}
            }
        }
    }
}

fn groups(items: &[Item], lang: Lang) -> Vec<(String, String, Vec<&Item>)> {
    // `groupByDay` in `webui/src/inbox.js` keys into a Map, so the same day is
    // one section even when items with a missing `at` sit between its entries.
    let mut groups: Vec<(String, String, Vec<&Item>)> = Vec::new();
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

pub fn index_page(items: &[Item], now: DateTime<Local>, lang: Lang, style: &str) -> Markup {
    let grouped = groups(items, lang);
    let count = items.len();
    let updated = if lang.is_zh() {
        now.format("%m月%d日 %H:%M").to_string()
    } else {
        now.format("%b %d, %H:%M").to_string()
    };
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
                        div class="wca-toolbar" {
                            span class="wca-status" {
                                (lang.format("status.loaded", &[
                                    ("count", &count.to_string()),
                                    ("time", &updated),
                                ]))
                            }
                        }
                    }
                    div class="wca-feature-body" {
                        @if items.is_empty() {
                            p class="wca-empty" { (lang.text("inbox.empty")) }
                        } @else {
                            div class="wca-days" {
                                @for (key, label, entries) in &grouped {
                                    section class="wca-day" data-day=(key) aria-label=(label) {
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
            &index_page(&[item.clone()], now, Lang::english(), "fluid").into_string(),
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
