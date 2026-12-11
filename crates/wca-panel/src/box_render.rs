//! Server-rendered Box page.
//!
//! The page is one feature with three section tabs: the existing letter inbox,
//! `anomaly` and `todo`. The inbox markup is unchanged; the two `wca-box`
//! sections reuse the same card language (`.wca-letter`, `.wca-status-pill`)
//! and add a small status form. No row has a comment box: the only write is a
//! status move through `POST /box/{id}/status`.

use chrono::Local;
use maud::{html, Markup};

use crate::box_view::{self, BoxFilter, Counts, Entry, Section};
use crate::copy::Lang;
use crate::filters::Filters;
use crate::inbox::Item;
use crate::render::{document, head, nav, stamp_label};

/// A same-origin status tab link for one section.
pub fn section_url(section: Section, lang: Lang) -> String {
    match section {
        Section::Inbox => lang.link("/"),
        _ => lang.link(&format!("/?section={}", section.as_str())),
    }
}

/// The status chips keep `open` (the default) out of the common URL.
pub fn filter_url(section: Section, filter: BoxFilter, lang: Lang) -> String {
    if filter == BoxFilter::Open || section == Section::Inbox {
        return section_url(section, lang);
    }
    lang.link(&format!(
        "/?section={}&status={}",
        section.as_str(),
        filter.as_str()
    ))
}

fn current_url(section: Section, filters: &Filters, filter: BoxFilter, lang: Lang) -> String {
    if section == Section::Inbox {
        filters.url(lang)
    } else {
        filter_url(section, filter, lang)
    }
}

/// The card is only ever rendered for the two box sections, so take the
/// section enum rather than a free-form kind string. This removes the
/// unreachable "other" arm and makes it impossible for an anomaly card to
/// silently render as an unknown kind.
fn kind_label(section: Section, lang: Lang) -> String {
    match section {
        Section::Anomaly => lang.text("kind.anomaly").to_string(),
        Section::Todo => lang.text("kind.todo").to_string(),
        Section::Inbox => String::new(),
    }
}

fn status_label(status: &str, lang: Lang) -> String {
    match status {
        "open" => lang.text("box.status.open").to_string(),
        "read" => lang.text("box.status.read").to_string(),
        "resolved" => lang.text("box.status.resolved").to_string(),
        "auto" => lang.text("box.status.auto").to_string(),
        "" => lang.text("box.status.unknown").to_string(),
        other => other.to_ascii_uppercase(),
    }
}

fn status_tone(status: &str) -> &'static str {
    match status {
        "open" => "pending",
        "read" => "info",
        "resolved" => "success",
        "auto" => "neutral",
        _ => "neutral",
    }
}

fn glyph(section: Section) -> Markup {
    match section {
        Section::Todo => html! {
            svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor"
                stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" {
                rect x="1.8" y="1.8" width="8.4" height="8.4" rx="1.6";
                path d="M3.8 6.1 5.4 7.7 8.4 4.4";
            }
        },
        _ => html! {
            svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor"
                stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" {
                path d="M6 1.8 11 10.2H1z";
                path d="M6 4.7v2.2";
                circle cx="6" cy="8.8" r="0.55" fill="currentColor" stroke="none";
            }
        },
    }
}

fn section_tabs(section: Section, counts: Option<[usize; 3]>, lang: Lang) -> Markup {
    let tab = |target: Section, count: Option<usize>| {
        let active = section == target;
        html! {
            a class="wca-segment" href=(section_url(target, lang))
                data-section=(target.as_str())
                data-count=(count.map(|count| count.to_string()).unwrap_or_default())
                data-active=(if active { "true" } else { "false" })
                aria-current=(if active { "page" } else { "false" }) {
                span { (lang.text(target.label_key())) }
                @if let Some(count) = count {
                    span class="wca-segment-count" { (count) }
                }
            }
        }
    };
    html! {
        div class="wca-filter-row wca-box-sections" {
            div class="wca-segmented" role="group" aria-label=(lang.text("box.sections")) {
                @if let Some(counts) = counts {
                    (tab(Section::Inbox, Some(counts[0])))
                    (tab(Section::Anomaly, Some(counts[1])))
                    (tab(Section::Todo, Some(counts[2])))
                } @else {
                    (tab(Section::Inbox, None))
                    (tab(Section::Anomaly, None))
                    (tab(Section::Todo, None))
                }
            }
        }
    }
}

fn status_filters(
    section: Section,
    filters: &Filters,
    filter: BoxFilter,
    counts: Counts,
    visible: usize,
    updated: &str,
    lang: Lang,
) -> Markup {
    let chips: &[BoxFilter] = match section {
        Section::Anomaly => &[
            BoxFilter::All,
            BoxFilter::Open,
            BoxFilter::Read,
            BoxFilter::Resolved,
            BoxFilter::Auto,
        ],
        Section::Todo => &[BoxFilter::All, BoxFilter::Open, BoxFilter::Resolved],
        Section::Inbox => &[],
    };
    html! {
        div class="wca-inbox-filters wca-box-filters" {
            div class="wca-filter-row" {
                div class="wca-segmented" role="group" aria-label=(lang.text("box.statusLabel")) {
                    @for candidate in chips {
                        a class="wca-segment" href=(filter_url(section, *candidate, lang))
                            data-filter=(candidate.as_str())
                            data-count=(counts.for_filter(*candidate))
                            data-active=(if filter == *candidate { "true" } else { "false" })
                            aria-current=(if filter == *candidate { "page" } else { "false" }) {
                            span { (lang.text(candidate.label_key())) }
                            span class="wca-segment-count" { (counts.for_filter(*candidate)) }
                        }
                    }
                }
                a class="wca-btn" data-variant="outline"
                    href=(current_url(section, filters, filter, lang)) {
                    (lang.text("refresh"))
                }
            }
            p class="wca-filter-stats" {
                (lang.format("box.loaded", &[
                    ("count", &visible.to_string()),
                    ("time", updated),
                ]))
            }
        }
    }
}

fn preview_text(detail: &str, limit: usize) -> String {
    if detail.chars().count() <= limit {
        return detail.to_string();
    }
    let mut truncated: String = detail.chars().take(limit).collect();
    truncated.push('…');
    truncated
}

fn detail_markup(entry: &Entry, lang: Lang) -> Markup {
    let detail = entry.detail.trim();
    if detail.is_empty() {
        return html! { p class="wca-empty" { (lang.text("box.detailEmpty")) } };
    }
    let truncated = detail.chars().count() > 180;
    let preview = preview_text(detail, 180);
    html! {
        @if truncated {
            p class="wca-box-preview" { (preview) }
            details class="wca-disclosure" {
                summary class="wca-disclosure-toggle" {
                    svg class="wca-chevron" width="10" height="10" viewBox="0 0 10 10" fill="none"
                        stroke="currentColor" stroke-width="1.4" stroke-linecap="round"
                        stroke-linejoin="round" aria-hidden="true" {
                        path d="M3.5 2.5 6.5 5l-3 2.5";
                    }
                    span { (lang.text("box.detail")) }
                }
                div class="wca-disclosure-inner" {
                    p class="wca-box-detail" { (detail) }
                }
            }
        } @else {
            p class="wca-box-preview" { (detail) }
        }
    }
}

fn actions(section: Section, current: &str, lang: Lang) -> Vec<(&'static str, &'static str)> {
    let mut actions = Vec::new();
    if current != "open" {
        actions.push(("open", lang.text("box.action.open")));
    }
    if section == Section::Anomaly && current != "read" {
        actions.push(("read", lang.text("box.action.read")));
    }
    if current != "resolved" {
        actions.push(("resolved", lang.text("box.action.resolved")));
    }
    actions
}

/// Escape only what would break a DOM id or a target selector. Real box ids
/// are `box-<ms>-<hex>`, so this is for hand-written entries only.
pub(crate) fn path_key(id: &str) -> String {
    if id.is_empty() {
        return "invalid".to_string();
    }
    id.chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '-' || character == '_' {
                character
            } else {
                '-'
            }
        })
        .collect()
}

/// A DOM key that stays unique even when two hand-edited lines share an id or
/// sanitize to the same string.
fn dom_key(id: &str, index: usize) -> String {
    format!("{}-{index}", path_key(id))
}

pub(crate) fn valid_key(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
}

fn entry_card(
    entry: &Entry,
    index: usize,
    section: Section,
    return_to: &str,
    writable: bool,
    lang: Lang,
) -> Markup {
    let key = dom_key(&entry.id, index);
    let item_id = format!("box-item-{key}");
    let error_id = format!("box-error-{key}");
    let title = if entry.title.trim().is_empty() {
        lang.text("box.untitled")
    } else {
        entry.title.as_str()
    };
    let source = if entry.source_label().is_empty() {
        lang.text("box.sourceUnknown").to_string()
    } else if entry.is_shared_tool_source() {
        lang.text("box.sourceTool").to_string()
    } else {
        entry.source_label().to_string()
    };
    let project = entry.project.trim();
    let state_at = entry.state_at();
    let action_list = actions(section, &entry.status, lang);
    html! {
        article id=(item_id) class="wca-letter wca-box-entry" data-box-entry=(entry.id)
            data-kind=(entry.kind) data-status=(entry.status)
            data-stale=(if writable { "false" } else { "true" }) {
            div class="wca-letter-head" {
                div class="wca-letter-origin" {
                    span class="wca-letter-glyph" { (glyph(section)) }
                    span class="wca-kind" { (kind_label(section, lang)) }
                    @if !project.is_empty() {
                        span class="wca-repo" { strong { (project) } }
                    }
                    span class="wca-tag" data-tone="neutral" {
                        (lang.format("box.source", &[("source", &source)]))
                    }
                }
                span class="wca-status-pill" data-tone=(status_tone(&entry.status)) {
                    (status_label(&entry.status, lang))
                }
            }
            h3 class="wca-letter-title" { (title) }
            p class="wca-meta" {
                time class="wca-letter-time" datetime=(entry.display_time()) {
                    (stamp_label(entry.display_time(), lang))
                }
                @if let Some((key, value)) = state_at {
                    span class="wca-tag" data-at=(key) data-tone=(status_tone(&entry.status)) {
                        (lang.text(key)) " " (stamp_label(value, lang))
                    }
                }
                @if section == Section::Anomaly && !entry.ticket.trim().is_empty() {
                    span class="wca-tag" data-tone="neutral" {
                        (lang.text("box.ticket")) " " (entry.ticket.trim())
                    }
                }
                @if !entry.auto_reason.trim().is_empty() {
                    span class="wca-tag" data-tone="neutral" { (entry.auto_reason) }
                }
            }
            div class="wca-letter-body" {
                (detail_markup(entry, lang))
            }
            div class="wca-letter-foot" {
                @if writable && entry.actionable() && !action_list.is_empty() {
                    form class="wca-box-action" method="post"
                        action=(format!("/box/{}/status", entry.id))
                        hx-post=(format!("/box/{}/status", entry.id))
                        hx-target=(format!("#{error_id}")) hx-swap="innerHTML" {
                        input type="hidden" name="section" value=(section.as_str());
                        input type="hidden" name="expected" value=(entry.revision);
                        input type="hidden" name="target" value=(key);
                        input type="hidden" name="return_to" value=(return_to);
                        @if lang.explicit() {
                            input type="hidden" name="lang" value=(if lang.is_zh() { "zh" } else { "en" });
                        }
                        div class="wca-actions" {
                            @for (status, label) in &action_list {
                                button class="wca-btn" type="submit" name="status" value=(status)
                                    data-variant=(if *status == "resolved" { "primary" } else { "outline" }) {
                                    (label)
                                }
                            }
                        }
                        p class="wca-form-error" id=(error_id) data-wca-form-error {}
                    }
                } @else if !writable {
                    span class="wca-hint" data-wca-stale-hint {
                        (lang.text("box.stale.card"))
                    }
                } @else if !entry.actionable() {
                    span class="wca-hint" { (lang.text("box.badEntry")) }
                }
            }
        }
    }
}

/// The whole Box page. `snapshot` is the core's list answer; its `stale`
/// flag turns the page into a read-only view of an old snapshot. `box_error`
/// is the core's read error, rendered as a banner in the anomaly/todo
/// sections; the inbox stays usable when only the box file is damaged.
#[allow(clippy::too_many_arguments)]
pub(crate) fn box_page(
    items: &[Item],
    snapshot: Option<&box_view::Snapshot>,
    box_error: Option<&str>,
    section: Section,
    filters: &Filters,
    box_filter: BoxFilter,
    now: chrono::DateTime<Local>,
    lang: Lang,
    style: &str,
) -> Markup {
    let loaded = snapshot.is_some();
    let stale = snapshot.filter(|snapshot| snapshot.stale);
    let entries = snapshot
        .map(|snapshot| snapshot.entries.as_slice())
        .unwrap_or(&[]);
    let anomaly_counts = box_view::counts(entries, Section::Anomaly);
    let todo_counts = box_view::counts(entries, Section::Todo);
    let section_counts = loaded.then_some([items.len(), anomaly_counts.all, todo_counts.all]);
    let return_to = current_url(section, filters, box_filter, lang);
    let visible = box_view::view(entries, section, box_filter);
    let updated = stale
        .map(|snapshot| snapshot.snapshot_at.trim())
        .filter(|value| !value.is_empty())
        .map(|value| stamp_label(value, lang))
        .unwrap_or_else(|| now.format("%H:%M:%S").to_string());
    let counts = if section == Section::Anomaly {
        anomaly_counts
    } else {
        todo_counts
    };
    document(
        html! {
            div class="wca-page" data-wca-style=(style) {
                (head("wheelchair-agent", lang.text("panel.subtitle")))
                (nav("box", lang))
                section class="wca-feature" {
                    div class="wca-feature-head" {
                        div class="wca-feature-heading" {
                            h2 class="wca-feature-title" { (lang.text("feature.box.title")) }
                            p class="wca-feature-desc" { (lang.text("feature.box.description")) }
                        }
                    }
                    div class="wca-feature-body" {
                        (section_tabs(section, section_counts, lang))
                        // Always present so a malformed status POST can put its
                        // message somewhere the user can see it.
                        div class="wca-box-banners" id="box-form-error" aria-live="polite" {}
                        @if let Some(snapshot) = stale {
                            div class="wca-box-banners" data-wca-stale="true" {
                                p class="wca-settings-banner" data-tone="warning" {
                                    span class="wca-settings-banner-text" {
                                        @if snapshot.snapshot_at.trim().is_empty() {
                                            (lang.text("box.stale.bannerNoTime"))
                                        } @else {
                                            (lang.format("box.stale.banner", &[
                                                ("time", &stamp_label(&snapshot.snapshot_at, lang)),
                                            ]))
                                        }
                                    }
                                    a class="wca-btn" data-variant="outline" href=(return_to) {
                                        (lang.text("refresh"))
                                    }
                                }
                            }
                        }
                        @if section == Section::Inbox {
                            (crate::render::inbox_section(items, filters, now, lang))
                        } @else {
                            @if let Some(error) = box_error {
                                div class="wca-box-banners" {
                                    p class="wca-settings-banner" data-tone="error" {
                                        span class="wca-settings-banner-text" {
                                            (lang.format("box.error.read", &[("error", error)]))
                                        }
                                    }
                                }
                            }
                            (status_filters(
                                section,
                                filters,
                                box_filter,
                                counts,
                                visible.len(),
                                &updated,
                                lang,
                            ))
                            @if visible.is_empty() {
                                p class="wca-empty" {
                                    @if box_error.is_some() {
                                        (lang.text("box.empty.error"))
                                    } @else if counts.all == 0 {
                                        (lang.text(section.empty_key()))
                                    } @else {
                                        (lang.text("box.filterEmpty"))
                                    }
                                }
                            } @else {
                                div class="wca-cards wca-box-cards" {
                                    @for (index, entry) in visible.iter().enumerate() {
                                        (entry_card(entry, index, section, &return_to, stale.is_none(), lang))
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

/// The page-level error fragment used when a status POST cannot be tied to a
/// row (malformed form, missing section). It replaces the contents of
/// `#box-form-error`.
pub(crate) fn form_error_banner(message: &str) -> Markup {
    html! {
        p class="wca-settings-banner" data-tone="error" {
            span class="wca-settings-banner-text" { (message) }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(kind: &str, status: &str, title: &str, detail: &str) -> Entry {
        Entry {
            id: format!("box-1-{status}"),
            kind: kind.to_string(),
            status: status.to_string(),
            title: title.to_string(),
            detail: detail.to_string(),
            source: "spv".to_string(),
            project: "tools/wheelchair-agent".to_string(),
            created_at: "2026-11-30T10:00:00Z".to_string(),
            revision: "test-revision".to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn urls_keep_section_status_and_language() {
        let zh = Lang::resolve(Some("zh"), None);
        assert_eq!(section_url(Section::Inbox, zh), "/?lang=zh");
        assert_eq!(
            section_url(Section::Anomaly, zh),
            "/?section=anomaly&lang=zh"
        );
        assert_eq!(
            filter_url(Section::Anomaly, BoxFilter::Open, zh),
            "/?section=anomaly&lang=zh"
        );
        assert_eq!(
            filter_url(Section::Anomaly, BoxFilter::Read, zh),
            "/?section=anomaly&status=read&lang=zh"
        );
    }

    #[test]
    fn anomaly_actions_never_include_auto() {
        let anomaly_actions = actions(Section::Anomaly, "auto", Lang::english());
        let values: Vec<&str> = anomaly_actions.iter().map(|(status, _)| *status).collect();
        assert_eq!(values, ["open", "read", "resolved"]);
        assert!(!values.contains(&"auto"));
        let todo = actions(Section::Todo, "open", Lang::english());
        let values: Vec<&str> = todo.iter().map(|(status, _)| *status).collect();
        assert_eq!(values, ["resolved"]);
    }

    #[test]
    fn cards_show_source_project_and_escape_html() {
        let markup = entry_card(
            &entry(
                "anomaly",
                "open",
                "<script>alert(1)</script>",
                "line one\nline two",
            ),
            0,
            Section::Anomaly,
            "/?section=anomaly",
            true,
            Lang::english(),
        )
        .into_string();
        assert!(markup.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
        assert!(!markup.contains("<script>alert(1)</script>"));
        assert!(markup.contains("tools/wheelchair-agent"));
        assert!(markup.contains("spv"));
        assert!(markup.contains("data-status=\"open\""));
        assert!(markup.contains("value=\"read\""));
        assert!(!markup.contains("value=\"auto\""));
        assert!(markup.contains("line one"));
    }

    #[test]
    fn long_detail_is_previewed_and_expandable() {
        let long = "x".repeat(400);
        let markup = entry_card(
            &entry("todo", "open", "t", &long),
            0,
            Section::Todo,
            "/?section=todo",
            true,
            Lang::english(),
        )
        .into_string();
        assert!(markup.contains("wca-box-preview"));
        assert!(markup.contains("details class=\"wca-disclosure\""));
        assert!(markup.contains(&long));
    }

    #[test]
    fn dom_keys_stay_unique_for_duplicate_and_folded_ids() {
        assert_eq!(dom_key("a.b", 0), dom_key("a-b", 0));
        assert_ne!(dom_key("a.b", 0), dom_key("a-b", 1));
        assert_ne!(dom_key("same", 0), dom_key("same", 1));
        assert_eq!(dom_key("", 3), "invalid-3");
        assert!(valid_key(&dom_key("a.b", 0)));
        assert!(!valid_key("#box-error-raw.id"));
    }

    #[test]
    fn a_stale_snapshot_is_banner_and_disables_actions() {
        let snapshot = box_view::Snapshot {
            entries: vec![entry("anomaly", "open", "t", "d")],
            stale: true,
            snapshot_at: "2026-11-30T10:00:00Z".to_string(),
        };
        let markup = box_page(
            &[],
            Some(&snapshot),
            None,
            Section::Anomaly,
            &Filters::default(),
            BoxFilter::Open,
            Local::now(),
            Lang::english(),
            "fluid",
        )
        .into_string();
        assert!(markup.contains("data-wca-stale=\"true\""));
        assert!(markup.contains("The box lock is busy"));
        assert!(markup.contains("data-wca-stale-hint"));
        assert!(markup.contains("Status actions are paused"));
        assert!(!markup.contains("wca-box-action"));
    }

    #[test]
    fn an_entry_without_an_id_renders_without_a_form() {
        let mut entry = entry("anomaly", "open", "t", "");
        entry.id.clear();
        let markup = entry_card(
            &entry,
            3,
            Section::Anomaly,
            "/?section=anomaly",
            true,
            Lang::english(),
        )
        .into_string();
        assert!(markup.contains("box-item-invalid-3"));
        assert!(!markup.contains("wca-box-action"));
        assert!(markup.contains("no usable id"));
    }
}
