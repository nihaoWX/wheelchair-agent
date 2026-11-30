//! Read-only hooks page: the nine event contracts, built-in rows, custom rows
//! and the last five runs of each event.
//!
//! The hook records and their parsing live in `wca-core`'s hooks module. The
//! event table lives in the JavaScript frontend, so the panel carries only the
//! ids, short titles and built-in labels — not the long documentation prose.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::{Map, Value};
use wca_core::hooks::{run, HooksRequest};

use crate::store::{read_capped, MAX_SETTINGS_BYTES};

struct EventDef {
    id: &'static str,
    title: &'static str,
    builtins: &'static [(&'static str, &'static str)],
}

const EVENTS: &[EventDef] = &[
    EventDef {
        id: "ticket.started",
        title: "worker 启动",
        builtins: &[("builtin:prepare", "superagent 的 executor.prepare")],
    },
    EventDef {
        id: "ticket.acknowledged",
        title: "worker 接单",
        builtins: &[],
    },
    EventDef {
        id: "ticket.delivered",
        title: "worker 报告",
        builtins: &[
            ("builtin:injection", "把 worker 的回信注入 SPV 会话"),
            ("builtin:archiveSession", "归档 worker 会话"),
            ("builtin:autoMerge", "交付后自动合并工单 PR"),
        ],
    },
    EventDef {
        id: "ticket.attention",
        title: "worker 需要人 / 停下来了",
        builtins: &[("builtin:injection", "把 worker 的提问注入 SPV 会话")],
    },
    EventDef {
        id: "inbox.approved",
        title: "收件箱：通过",
        builtins: &[("builtin:reviewRecord", "把「通过」写进收件箱")],
    },
    EventDef {
        id: "inbox.issue",
        title: "收件箱：有问题",
        builtins: &[
            ("builtin:prIssue", "PR「有问题」转给 SPV"),
            ("builtin:spvObjection", "质疑 SPV 的自主决定"),
        ],
    },
    EventDef {
        id: "inbox.merged",
        title: "收件箱：PR 已合并",
        builtins: &[
            ("builtin:mergePull", "合并后 git pull --ff-only"),
            ("builtin:coldInstallNotice", "冷安装提醒"),
        ],
    },
    EventDef {
        id: "spv.dispatch",
        title: "SPV 派活",
        builtins: &[],
    },
    EventDef {
        id: "cron.spv_cron",
        title: "SPV 轮询到点",
        builtins: &[],
    },
];

#[derive(Clone, Debug)]
pub struct BuiltinRow {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug)]
pub struct CustomRow {
    pub id: String,
    pub event: String,
    pub name: String,
    pub enabled: bool,
    pub script: String,
}

#[derive(Clone, Debug)]
pub struct RunRow {
    pub at: String,
    pub hook_id: String,
    pub name: String,
    pub status: &'static str,
    pub duration_ms: Option<i64>,
    pub error: Option<String>,
    pub stderr_tail: String,
}

#[derive(Clone, Debug)]
pub struct EventView {
    pub id: &'static str,
    pub title: &'static str,
    pub builtin: Vec<BuiltinRow>,
    pub custom: Vec<CustomRow>,
    pub runs: Vec<RunRow>,
}

#[derive(Clone, Debug)]
pub struct HooksView {
    pub enabled: bool,
    pub interval_seconds: i64,
    pub timeout_ms: i64,
    pub events: Vec<EventView>,
    pub warning: Option<String>,
}

fn number(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(number)) => number.as_i64(),
        Some(Value::String(text)) => text.trim().parse().ok(),
        _ => None,
    }
}

fn string(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

struct HookSettings {
    enabled: bool,
    interval_seconds: i64,
    timeout_ms: i64,
    items: Vec<CustomRow>,
    labels: BTreeMap<String, String>,
    warning: Option<String>,
}

fn read_settings(data_root: &Path) -> HookSettings {
    let path = data_root.join("settings.json");
    let text = match read_capped(&path, MAX_SETTINGS_BYTES) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return HookSettings {
                enabled: true,
                interval_seconds: 15,
                timeout_ms: 10_000,
                items: Vec::new(),
                labels: BTreeMap::new(),
                warning: None,
            }
        }
        Err(error) => {
            return HookSettings {
                enabled: true,
                interval_seconds: 15,
                timeout_ms: 10_000,
                items: Vec::new(),
                labels: BTreeMap::new(),
                warning: Some(format!("读取 settings.json 失败：{error}")),
            }
        }
    };
    let value: Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(error) => {
            return HookSettings {
                enabled: true,
                interval_seconds: 15,
                timeout_ms: 10_000,
                items: Vec::new(),
                labels: BTreeMap::new(),
                warning: Some(format!("settings.json 不是合法 JSON：{error}")),
            }
        }
    };
    let hooks = value.get("hooks").cloned().unwrap_or(Value::Null);
    let hooks = hooks.as_object().cloned().unwrap_or_default();
    let mut items = Vec::new();
    if let Some(Value::Array(rows)) = hooks.get("items") {
        for row in rows {
            let Some(object) = row.as_object() else {
                continue;
            };
            let id = string(object.get("id")).unwrap_or_default().to_string();
            let event = string(object.get("event")).unwrap_or_default().to_string();
            if id.is_empty() || event.is_empty() {
                continue;
            }
            items.push(CustomRow {
                id,
                event,
                name: string(object.get("name"))
                    .unwrap_or("未命名脚本")
                    .to_string(),
                enabled: object
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
                script: string(object.get("script")).unwrap_or_default().to_string(),
            });
        }
    }
    let mut labels = BTreeMap::new();
    if let Some(Value::Object(map)) = hooks.get("labels") {
        for (key, value) in map {
            if let Some(text) = value.as_str() {
                labels.insert(key.clone(), text.to_string());
            }
        }
    }
    HookSettings {
        enabled: hooks
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        interval_seconds: number(hooks.get("intervalSeconds")).unwrap_or(15),
        timeout_ms: number(hooks.get("scriptTimeoutMs")).unwrap_or(10_000),
        items,
        labels,
        warning: None,
    }
}

struct RawRun {
    index: usize,
    at: String,
    event: String,
    hook_id: String,
    name: String,
    status: &'static str,
    duration_ms: Option<i64>,
    error: Option<String>,
    stderr_tail: String,
}

fn run_status(record: &Map<String, Value>) -> &'static str {
    if record.get("skipped").and_then(Value::as_str) == Some("paused") {
        return "paused";
    }
    if record.get("timedOut").and_then(Value::as_bool) == Some(true) {
        return "timeout";
    }
    let failed_exit = record
        .get("exit")
        .and_then(Value::as_i64)
        .map(|code| code != 0)
        .unwrap_or(false);
    if failed_exit || record.get("error").is_some_and(|value| !value.is_null()) {
        return "failed";
    }
    "ok"
}

fn tail_text(text: &str) -> String {
    let text = text.trim();
    let mut chars: Vec<char> = text.chars().collect();
    if chars.len() > 600 {
        chars = chars.split_off(chars.len() - 600);
        return format!("…{}", chars.into_iter().collect::<String>());
    }
    text.to_string()
}

fn read_runs(data_root: &Path) -> (Vec<RawRun>, Option<String>) {
    let request = HooksRequest::Records {
        root: Some(data_root.to_string_lossy().into_owned()),
        tail: Some(Value::from(500)),
    };
    let value = match run(&request) {
        Ok(value) => value,
        Err(error) => {
            return (
                Vec::new(),
                Some(format!("读取插口记录失败：{}", error.message)),
            )
        }
    };
    let Some(Value::Array(records)) = value.get("records") else {
        return (Vec::new(), None);
    };
    let mut runs = Vec::new();
    for (index, record) in records.iter().enumerate() {
        let Some(object) = record.as_object() else {
            continue;
        };
        let Some(event) = object.get("event").and_then(Value::as_str) else {
            continue;
        };
        let at = object
            .get("ts")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let stderr_tail = if run_status(object) == "failed" {
            tail_text(
                object
                    .get("stderr")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            )
        } else {
            String::new()
        };
        runs.push(RawRun {
            index,
            at,
            event: event.to_string(),
            hook_id: object
                .get("hookId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            name: object
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            status: run_status(object),
            duration_ms: number(object.get("durationMs")),
            error: object
                .get("error")
                .and_then(Value::as_str)
                .map(str::to_string),
            stderr_tail,
        });
    }
    (runs, None)
}

/// Build the read-only hooks view from `settings.json` and the core records.
pub fn load(data_root: &Path) -> HooksView {
    let settings = read_settings(data_root);
    let (mut runs, records_warning) = read_runs(data_root);
    runs.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| b.index.cmp(&a.index)));
    let mut events = Vec::with_capacity(EVENTS.len());
    for event in EVENTS {
        let builtin = event
            .builtins
            .iter()
            .map(|(id, fallback)| BuiltinRow {
                id: (*id).to_string(),
                label: settings
                    .labels
                    .get(*id)
                    .cloned()
                    .unwrap_or_else(|| (*fallback).to_string()),
            })
            .collect();
        let custom = settings
            .items
            .iter()
            .filter(|item| item.event == event.id)
            .cloned()
            .collect();
        let runs = runs
            .iter()
            .filter(|run| run.event == event.id)
            .take(5)
            .map(|run| RunRow {
                at: run.at.clone(),
                hook_id: run.hook_id.clone(),
                name: run.name.clone(),
                status: run.status,
                duration_ms: run.duration_ms,
                error: run.error.clone(),
                stderr_tail: run.stderr_tail.clone(),
            })
            .collect();
        events.push(EventView {
            id: event.id,
            title: event.title,
            builtin,
            custom,
            runs,
        });
    }
    HooksView {
        enabled: settings.enabled,
        interval_seconds: settings.interval_seconds,
        timeout_ms: settings.timeout_ms,
        events,
        warning: settings.warning.or(records_warning),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_has_the_nine_documented_events_in_order() {
        assert_eq!(EVENTS.len(), 9);
        assert_eq!(EVENTS[0].id, "ticket.started");
        assert_eq!(EVENTS[7].id, "spv.dispatch");
        assert_eq!(EVENTS[8].id, "cron.spv_cron");
    }

    #[test]
    fn run_status_matches_the_js_descriptor() {
        let mut record = Map::new();
        assert_eq!(run_status(&record), "ok");
        record.insert("skipped".to_string(), Value::String("paused".to_string()));
        assert_eq!(run_status(&record), "paused");
        record.remove("skipped");
        record.insert("timedOut".to_string(), Value::Bool(true));
        assert_eq!(run_status(&record), "timeout");
        record.remove("timedOut");
        record.insert("exit".to_string(), Value::from(2));
        assert_eq!(run_status(&record), "failed");
    }
}
