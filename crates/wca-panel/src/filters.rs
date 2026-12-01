//! Inbox filters mirrored from the retired `webui/src/inbox-view.js`.
//!
//! The old panel filtered status in the browser, but it read `kind`, `repo`,
//! `since` and `until` from the query string. The standalone panel filters all
//! four server-side so a reload keeps exactly what the URL says.
//!
//! Defaults and fallbacks follow the old code: status starts at `pending`, and
//! a value that is not legal for this inbox falls back to that filter's default
//! instead of failing the page.

use std::collections::BTreeSet;

use chrono::{Duration, Local, NaiveDate};
use crate::inbox::{Item, Status};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum StatusFilter {
    All,
    Pending,
    Issue,
    Approved,
}

impl StatusFilter {
    pub(crate) fn parse(value: Option<&str>) -> Self {
        match value.map(str::trim).unwrap_or_default() {
            "all" => Self::All,
            "issue" => Self::Issue,
            "approved" => Self::Approved,
            _ => Self::Pending,
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Pending => "pending",
            Self::Issue => "issue",
            Self::Approved => "approved",
        }
    }

    pub(crate) fn label_key(self) -> &'static str {
        match self {
            Self::All => "filter.all",
            Self::Pending => "filter.pending",
            Self::Issue => "filter.issue",
            Self::Approved => "filter.approved",
        }
    }

    pub(crate) fn matches(self, status: Status) -> bool {
        match self {
            Self::All => true,
            Self::Pending => status == Status::Pending,
            Self::Issue => status == Status::Issue,
            Self::Approved => status == Status::Approved,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TimeFilter {
    All,
    Day,
    Week,
    Custom,
}

impl TimeFilter {
    fn parse(value: Option<&str>) -> Self {
        match value.map(str::trim).unwrap_or_default() {
            "day" => Self::Day,
            "week" => Self::Week,
            "custom" => Self::Custom,
            _ => Self::All,
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Day => "day",
            Self::Week => "week",
            Self::Custom => "custom",
        }
    }

    pub(crate) fn label_key(self) -> &'static str {
        match self {
            Self::All => "filter.time.all",
            Self::Day => "filter.time.day",
            Self::Week => "filter.time.week",
            Self::Custom => "filter.time.custom",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Filters {
    pub status: StatusFilter,
    pub kind: String,
    pub repo: String,
    pub time: TimeFilter,
    pub since: Option<NaiveDate>,
    pub until: Option<NaiveDate>,
}

impl Default for Filters {
    fn default() -> Self {
        Self {
            status: StatusFilter::Pending,
            kind: "all".to_string(),
            repo: "all".to_string(),
            time: TimeFilter::All,
            since: None,
            until: None,
        }
    }
}

/// One inbox row: status counts over the status-independent base set, then the
/// base set narrowed by the selected status.
pub(crate) struct View<'a> {
    pub items: Vec<&'a Item>,
    pub all: usize,
    pub pending: usize,
    pub issue: usize,
    pub approved: usize,
}

impl Filters {
    pub(crate) fn parse(query: &std::collections::HashMap<String, String>, items: &[Item]) -> Self {
        let mut filters = Self::default();
        filters.status = StatusFilter::parse(query.get("status").map(String::as_str));

        let kinds = available_kinds(items);
        let repos = available_repos(items);
        filters.kind = choose(query.get("kind"), "all", &kinds);
        // The retired view disables Repository for SPV decisions and resets it
        // to All; a URL that still carries a repo gets the same treatment.
        filters.repo = if filters.kind == "spv_message" {
            "all".to_string()
        } else {
            choose(query.get("repo"), "all", &repos)
        };

        let has_range = query
            .get("since")
            .or_else(|| query.get("until"))
            .is_some_and(|value| !value.trim().is_empty());
        filters.time = match query.get("time") {
            Some(value) if !value.trim().is_empty() => TimeFilter::parse(Some(value)),
            _ if has_range => TimeFilter::Custom,
            _ => TimeFilter::All,
        };
        if filters.time == TimeFilter::Custom {
            filters.since = parse_date(query.get("since"));
            filters.until = parse_date(query.get("until"));
        }
        filters
    }

    pub(crate) fn view<'a>(&self, items: &'a [Item], now: chrono::DateTime<Local>) -> View<'a> {
        let base: Vec<&Item> = items
            .iter()
            .filter(|item| self.kind_matches(item))
            .filter(|item| self.repo == "all" || item.repo.as_deref() == Some(self.repo.as_str()))
            .filter(|item| self.time_matches(item, now))
            .collect();

        let counts = |status: Status| base.iter().filter(|item| item.status() == status).count();
        View {
            items: base
                .iter()
                .copied()
                .filter(|item| self.status.matches(item.status()))
                .collect(),
            all: base.len(),
            pending: counts(Status::Pending),
            issue: counts(Status::Issue),
            approved: counts(Status::Approved),
        }
    }

    fn kind_matches(&self, item: &Item) -> bool {
        self.kind == "all" || kind_value(item) == self.kind
    }

    fn time_matches(&self, item: &Item, now: chrono::DateTime<Local>) -> bool {
        let stamp = crate::render::parse_stamp(item.display_time());
        match self.time {
            TimeFilter::All => true,
            TimeFilter::Day => stamp.is_some_and(|value| value >= now - Duration::hours(24)),
            TimeFilter::Week => stamp.is_some_and(|value| value >= now - Duration::days(7)),
            TimeFilter::Custom => match stamp {
                None => false,
                Some(_) if self.since.is_none() && self.until.is_none() => true,
                Some(stamp) => {
                    let date = stamp.date_naive();
                    self.since.map_or(true, |since| date >= since)
                        && self.until.map_or(true, |until| date <= until)
                }
            },
        }
    }

    /// The query string for this filter, with defaults omitted so the common
    /// inbox URL stays `/`.
    pub(crate) fn query_pairs(&self) -> Vec<(&'static str, String)> {
        let mut pairs = Vec::new();
        if self.status != StatusFilter::Pending {
            pairs.push(("status", self.status.as_str().to_string()));
        }
        if self.kind != "all" {
            pairs.push(("kind", self.kind.clone()));
        }
        if self.repo != "all" {
            pairs.push(("repo", self.repo.clone()));
        }
        if self.time != TimeFilter::All {
            pairs.push(("time", self.time.as_str().to_string()));
        }
        if self.time == TimeFilter::Custom {
            if let Some(since) = self.since {
                pairs.push(("since", since.format("%Y-%m-%d").to_string()));
            }
            if let Some(until) = self.until {
                pairs.push(("until", until.format("%Y-%m-%d").to_string()));
            }
        }
        pairs
    }

    pub(crate) fn url(&self, lang: crate::copy::Lang) -> String {
        let pairs = self.query_pairs();
        if pairs.is_empty() {
            return lang.link("/");
        }
        let query = serde_urlencoded::to_string(pairs).unwrap_or_default();
        lang.link(&format!("/?{query}"))
    }

    pub(crate) fn with_status(&self, status: StatusFilter) -> Self {
        let mut next = self.clone();
        next.status = status;
        next
    }
}

fn choose(value: Option<&String>, all: &str, available: &[String]) -> String {
    let value = match value.map(|value| value.trim()) {
        Some(value) if !value.is_empty() => value,
        _ => return all.to_string(),
    };
    if value == all || available.iter().any(|item| item == value) {
        value.to_string()
    } else {
        all.to_string()
    }
}

fn parse_date(value: Option<&String>) -> Option<NaiveDate> {
    let value = value?.trim();
    if value.is_empty() {
        return None;
    }
    NaiveDate::parse_from_str(value, "%Y-%m-%d").ok()
}

/// The raw kind, except that legacy/`pr` records are both the PR option. Other
/// kinds stay selectable even though the card keeps the PR glyph for them.
pub(crate) fn kind_value(item: &Item) -> &str {
    match item.kind.as_deref().map(str::trim) {
        Some("spv_message") => "spv_message",
        Some("pr") | None | Some("") => "pr",
        Some(other) => other,
    }
}

pub(crate) fn available_kinds(items: &[Item]) -> Vec<String> {
    let mut kinds: BTreeSet<String> = ["pr", "spv_message"]
        .into_iter()
        .map(str::to_string)
        .collect();
    for item in items {
        kinds.insert(kind_value(item).to_string());
    }
    kinds.into_iter().collect()
}

pub(crate) fn available_repos(items: &[Item]) -> Vec<String> {
    items
        .iter()
        .filter_map(|item| item.repo.as_deref())
        .map(str::trim)
        .filter(|repo| !repo.is_empty())
        .map(str::to_string)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(kind: Option<&str>, status: Status, at: &str, repo: &str) -> Item {
        let review = match status {
            Status::Pending => vec![],
            Status::Approved => vec![crate::inbox::Review {
                kind: "approve".into(),
                ..Default::default()
            }],
            Status::Issue => vec![crate::inbox::Review {
                kind: "issue".into(),
                ..Default::default()
            }],
        };
        Item {
            id: format!("{kind:?}-{at}"),
            kind: kind.map(str::to_string),
            at: Some(at.to_string()),
            repo: Some(repo.to_string()),
            review,
            ..Default::default()
        }
    }

    fn query(pairs: &[(&str, &str)]) -> std::collections::HashMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect()
    }

    #[test]
    fn defaults_to_pending_and_all_other_filters() {
        let items = [item(None, Status::Pending, "2026-11-30T10:00:00Z", "a/b")];
        let filters = Filters::parse(&query(&[]), &items);
        assert_eq!(filters.status, StatusFilter::Pending);
        assert_eq!(filters.kind, "all");
        assert_eq!(filters.repo, "all");
        assert_eq!(filters.time, TimeFilter::All);
        assert_eq!(filters.view(&items, Local::now()).items.len(), 1);
    }

    #[test]
    fn counts_ignore_the_status_filter() {
        let items = [
            item(None, Status::Pending, "2026-11-30T10:00:00Z", "a/b"),
            item(None, Status::Issue, "2026-11-30T11:00:00Z", "a/b"),
            item(Some("spv_message"), Status::Approved, "2026-11-30T12:00:00Z", "a/b"),
        ];
        let filters = Filters::parse(&query(&[("status", "issue")]), &items);
        let view = filters.view(&items, Local::now());
        assert_eq!(view.items.len(), 1);
        assert_eq!(view.all, 3);
        assert_eq!(view.pending, 1);
        assert_eq!(view.issue, 1);
        assert_eq!(view.approved, 1);
    }

    #[test]
    fn kind_and_repo_narrow_before_counting() {
        let items = [
            item(None, Status::Pending, "2026-11-30T10:00:00Z", "a/b"),
            item(None, Status::Pending, "2026-11-30T11:00:00Z", "c/d"),
            item(Some("spv_message"), Status::Issue, "2026-11-30T12:00:00Z", "a/b"),
        ];
        let filters = Filters::parse(
            &query(&[("kind", "spv_message"), ("repo", "a/b")]),
            &items,
        );
        let view = filters.view(&items, Local::now());
        assert_eq!(view.all, 1);
        assert_eq!(view.issue, 1);
        assert_eq!(view.pending, 0);
    }

    #[test]
    fn spv_messages_ignore_and_reset_the_repo_filter() {
        let items = [
            item(None, Status::Pending, "2026-11-30T10:00:00Z", "a/b"),
            item(Some("spv_message"), Status::Pending, "2026-11-30T11:00:00Z", "c/d"),
        ];
        let filters = Filters::parse(
            &query(&[("kind", "spv_message"), ("repo", "a/b")]),
            &items,
        );
        assert_eq!(filters.repo, "all");
        assert_eq!(filters.view(&items, Local::now()).all, 1);
    }

    #[test]
    fn invalid_values_fall_back_to_defaults() {
        let items = [item(None, Status::Pending, "2026-11-30T10:00:00Z", "a/b")];
        let filters = Filters::parse(
            &query(&[
                ("status", "banana"),
                ("kind", "nope"),
                ("repo", "nope/nope"),
                ("time", "year"),
            ]),
            &items,
        );
        assert_eq!(filters, Filters::default());
    }

    #[test]
    fn day_and_week_are_relative_to_now() {
        let now = Local::now();
        let fresh = (now - Duration::hours(2)).to_rfc3339();
        let old = (now - Duration::days(3)).to_rfc3339();
        let items = [
            item(None, Status::Pending, &fresh, "a/b"),
            item(None, Status::Pending, &old, "a/b"),
        ];
        let day = Filters::parse(&query(&[("time", "day")]), &items);
        assert_eq!(day.view(&items, now).all, 1);
        let week = Filters::parse(&query(&[("time", "week")]), &items);
        assert_eq!(week.view(&items, now).all, 2);
    }

    #[test]
    fn custom_range_uses_inclusive_local_dates() {
        use chrono::TimeZone;

        let local = |day: u32, hour: u32| {
            Local
                .with_ymd_and_hms(2026, 11, day, hour, 0, 0)
                .unwrap()
                .to_rfc3339()
        };
        let items = [
            item(None, Status::Pending, &local(29, 23), "a/b"),
            item(None, Status::Pending, &local(30, 10), "a/b"),
            item(None, Status::Pending, &local(30, 23), "a/b"),
        ];
        let filters = Filters::parse(
            &query(&[
                ("time", "custom"),
                ("since", "2026-11-30"),
                ("until", "2026-11-30"),
            ]),
            &items,
        );
        assert_eq!(filters.view(&items, Local::now()).all, 2);
        let narrow = Filters::parse(
            &query(&[
                ("time", "custom"),
                ("since", "2026-12-01"),
                ("until", "2026-12-01"),
            ]),
            &items,
        );
        assert_eq!(narrow.view(&items, Local::now()).all, 0);
    }

    #[test]
    fn urls_omit_defaults_and_keep_language() {
        let filters = Filters::default();
        assert_eq!(filters.url(crate::copy::Lang::english()), "/");
        assert_eq!(
            filters
                .with_status(StatusFilter::All)
                .url(crate::copy::Lang::english()),
            "/?status=all"
        );
        assert_eq!(
            Filters::default().url(crate::copy::Lang::resolve(Some("zh"), None)),
            "/?lang=zh"
        );
    }
}
