//! Settings page model and the save path.
//!
//! The defaults, validation, layering and optimistic-concurrency rules live in
//! `wca-core`'s settings engine. This module only supplies the on-disk blocks
//! (`values`, `filled`, `templates`, `hooks`) and writes the file atomically;
//! it deliberately contains no second copy of the key table.

use std::collections::BTreeMap;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use serde::Deserialize;
use serde_json::{Map, Value};
use wca_core::settings::{run, SettingsRequest};

use crate::copy::Lang;
use crate::store::{read_capped, write_json, MAX_SETTINGS_BYTES};

pub const SETTINGS_FILE: &str = "settings.json";

/// Display order and copy keys for the page. Settings keys come from `wca-core`.
pub const GROUPS: &[(&str, &[&str])] = &[
    ("settings.group.panel", &["panel.port", "panel.uiPort"]),
    ("settings.group.style", &["webui.style"]),
    ("settings.group.spv", &["spv.surface", "spv.webPort"]),
    ("settings.group.inbox", &["inbox.intervalSeconds"]),
    (
        "settings.group.merge",
        &["merge.installRepo", "merge.autoMerge"],
    ),
    (
        "settings.group.injection",
        &["injection.intervalMs", "injection.maxBodyChars"],
    ),
    (
        "settings.group.work",
        &["work.keep", "work.keepDays", "work.sweepOnMount"],
    ),
];

#[derive(Clone, Debug)]
pub struct SettingRow {
    pub key: String,
    pub label_zh: String,
    pub label_en: String,
    pub kind: String,
    pub stored: Value,
    pub effective: Value,
    pub default: Value,
    pub source: String,
    pub options: Vec<String>,
    pub min: Option<i64>,
    pub max: Option<i64>,
    pub env_name: Option<String>,
    pub env_present: bool,
    pub env_value: Option<String>,
}

impl SettingRow {
    pub fn label(&self, lang: Lang) -> &str {
        let chosen = if lang.is_zh() {
            &self.label_zh
        } else {
            &self.label_en
        };
        if chosen.trim().is_empty() {
            &self.key
        } else {
            chosen
        }
    }

    pub fn source_label(&self, lang: Lang) -> &'static str {
        let key = match self.source.as_str() {
            "file" => "settings.source.file",
            "config" => "settings.source.config",
            "env" => "settings.source.env",
            _ => "settings.source.default",
        };
        lang.text(key)
    }

    pub fn effective_text(&self, lang: Lang) -> String {
        value_text(&self.effective, lang)
    }

    pub fn default_text(&self, lang: Lang) -> String {
        value_text(&self.default, lang)
    }

    pub fn stored_text(&self, lang: Lang) -> String {
        value_text(&self.stored, lang)
    }

    pub fn is_on(&self) -> bool {
        self.effective.as_bool().unwrap_or(false)
    }

    /// A restart is required for these keys even though the file is read live
    /// for the other rows.
    pub fn restart_note(&self, lang: Lang) -> Option<&'static str> {
        match self.key.as_str() {
            "panel.port" | "panel.uiPort" => Some(lang.text("settings.restart.panel")),
            "spv.surface" => Some(lang.text("settings.restart.spv")),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct SettingsView {
    pub revision: i64,
    pub rows: Vec<SettingRow>,
    pub values: Map<String, Value>,
    pub filled: Vec<String>,
    pub warnings: Vec<String>,
    pub file_state: &'static str,
}

impl SettingsView {
    pub fn row(&self, key: &str) -> Option<&SettingRow> {
        self.rows.iter().find(|row| row.key == key)
    }
}

#[derive(Debug)]
pub enum SaveError {
    Conflict(String),
    Invalid(String),
    Io(String),
}

impl SaveError {
    /// A user-facing reason in the page language. The core's validation detail
    /// is appended verbatim; the prefix is what says whether anything changed.
    pub fn message(&self, lang: crate::copy::Lang) -> String {
        match self {
            SaveError::Conflict(_) => lang.text("settings.conflict.short").to_string(),
            SaveError::Invalid(detail) => {
                format!("{}: {detail}", lang.text("settings.invalid"))
            }
            SaveError::Io(detail) => format!("{}: {detail}", lang.text("settings.io")),
        }
    }

    pub fn tone(&self) -> &'static str {
        match self {
            SaveError::Conflict(_) => "warn",
            _ => "error",
        }
    }
}

#[derive(Deserialize)]
struct SpecsEnvelope {
    specs: Map<String, Value>,
}

#[derive(Deserialize)]
struct ResolveEnvelope {
    #[serde(default)]
    values: Map<String, Value>,
    #[serde(default)]
    filled: Vec<String>,
    #[serde(default)]
    rows: Vec<RowJson>,
    #[serde(default)]
    filled_warnings: Vec<String>,
    #[serde(default)]
    values_warnings: Vec<String>,
    #[serde(default)]
    compose_warnings: Vec<String>,
}

#[derive(Deserialize)]
struct RowJson {
    key: String,
    value: Value,
    default: Value,
    source: String,
    #[serde(default)]
    env: Option<EnvJson>,
}

#[derive(Deserialize)]
struct EnvJson {
    name: String,
    #[serde(default)]
    present: bool,
    #[serde(default)]
    value: Option<String>,
}

#[derive(Deserialize)]
struct SpecJson {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    label: Option<LabelJson>,
    #[serde(default)]
    min: Option<i64>,
    #[serde(default)]
    max: Option<i64>,
    #[serde(default)]
    options: Option<Vec<String>>,
    #[serde(default)]
    env: Option<String>,
    #[serde(default)]
    default: Option<Value>,
}

#[derive(Deserialize)]
struct LabelJson {
    #[serde(default)]
    zh: String,
    #[serde(default)]
    en: String,
}

#[derive(Deserialize)]
struct SaveEnvelope {
    revision: i64,
    #[serde(default)]
    values: Map<String, Value>,
}

struct RawSettings {
    object: Map<String, Value>,
    revision: i64,
    values: Option<Value>,
    filled: Option<Value>,
    file_state: &'static str,
    warnings: Vec<String>,
}

fn settings_path(data_root: &Path) -> PathBuf {
    data_root.join(SETTINGS_FILE)
}

fn core_json(request: &SettingsRequest) -> Result<Value, String> {
    run(request).map_err(|error| format!("{}: {}", error.code, error.message))
}

fn env_map() -> Value {
    let mut map = Map::new();
    for name in [
        "SPV_PANEL_PORT",
        "SPV_INBOX_INTERVAL_SECONDS",
        "SPV_INSTALL_REPO",
    ] {
        if let Ok(value) = env::var(name) {
            if !value.is_empty() {
                map.insert(name.to_string(), Value::String(value));
            }
        }
    }
    Value::Object(map)
}

fn revision_of(object: &Map<String, Value>) -> Option<i64> {
    match object.get("revision") {
        Some(Value::Number(number)) => number.as_i64().filter(|value| *value >= 0),
        _ => None,
    }
}

fn corrupt_raw(warnings: Vec<String>) -> RawSettings {
    RawSettings {
        object: Map::new(),
        revision: 0,
        values: None,
        filled: None,
        file_state: "corrupt",
        warnings,
    }
}

fn read_raw(data_root: &Path, lang: Lang) -> RawSettings {
    let path = settings_path(data_root);
    let mut warnings = Vec::new();
    let text = match read_capped(&path, MAX_SETTINGS_BYTES) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return RawSettings {
                object: Map::new(),
                revision: 0,
                values: None,
                filled: None,
                file_state: "missing",
                warnings,
            }
        }
        Err(error) => {
            warnings.push(lang.format("settings.warn.read", &[("error", &error.to_string())]));
            return RawSettings {
                object: Map::new(),
                revision: 0,
                values: None,
                filled: None,
                file_state: "corrupt",
                warnings,
            };
        }
    };
    let value: Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(error) => {
            warnings.push(lang.format("settings.warn.parse", &[("error", &error.to_string())]));
            return RawSettings {
                object: Map::new(),
                revision: 0,
                values: None,
                filled: None,
                file_state: "corrupt",
                warnings,
            };
        }
    };
    let Value::Object(object) = value else {
        warnings.push(lang.text("settings.warn.top").to_string());
        return RawSettings {
            object: Map::new(),
            revision: 0,
            values: None,
            filled: None,
            file_state: "corrupt",
            warnings,
        };
    };
    if let Some(version) = object.get("version") {
        if version.as_i64() != Some(1) {
            warnings.push(lang.text("settings.warn.version").to_string());
            return corrupt_raw(warnings);
        }
    }
    let revision = match object.get("revision") {
        None => 0,
        Some(_) => match revision_of(&object) {
            Some(revision) => revision,
            None => {
                warnings.push(lang.text("settings.warn.revision").to_string());
                return corrupt_raw(warnings);
            }
        },
    };
    let values = match object.get("values") {
        None => None,
        Some(Value::Object(values)) => Some(Value::Object(values.clone())),
        Some(Value::Null) => {
            warnings.push(lang.text("settings.warn.nullValues").to_string());
            None
        }
        Some(_) => {
            warnings.push(lang.text("settings.warn.valuesType").to_string());
            None
        }
    };
    let filled = match object.get("filled") {
        None => None,
        Some(Value::Array(items)) if items.iter().all(Value::is_string) => {
            Some(Value::Array(items.clone()))
        }
        Some(_) => {
            warnings.push(lang.text("settings.warn.filledType").to_string());
            None
        }
    };
    RawSettings {
        object,
        revision,
        values,
        filled,
        file_state: "ok",
        warnings,
    }
}

fn value_text(value: &Value, lang: Lang) -> String {
    match value {
        Value::Null => "—".to_string(),
        Value::Bool(true) => lang.text("settings.on").to_string(),
        Value::Bool(false) => lang.text("settings.off").to_string(),
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        other => other.to_string(),
    }
}

impl SettingsView {
    fn effective_string(&self, key: &str) -> Option<String> {
        self.row(key)
            .and_then(|row| row.effective.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    }

    /// The standalone shell's `data-wca-style`; unknown values fall back to
    /// the product default so a stale file cannot render an unstyled page.
    pub fn webui_style(&self) -> String {
        match self.effective_string("webui.style").as_deref() {
            Some("minimal") => "minimal".to_string(),
            _ => "fluid".to_string(),
        }
    }

    pub fn spv_surface(&self) -> String {
        match self.effective_string("spv.surface").as_deref() {
            Some("web") => "web".to_string(),
            _ => "tui".to_string(),
        }
    }

    pub fn spv_web_port(&self) -> u16 {
        self.row("spv.webPort")
            .and_then(|row| row.effective.as_u64())
            .and_then(|port| u16::try_from(port).ok())
            .filter(|port| *port >= 1)
            .unwrap_or(3081)
    }
}

/// Read the file once and let `wca-core` resolve defaults, env and config.
pub fn load(data_root: &Path, lang: Lang) -> Result<SettingsView, String> {
    let raw = read_raw(data_root, lang);
    let specs_json = core_json(&SettingsRequest::Specs)?;
    let specs: SpecsEnvelope = serde_json::from_value(specs_json)
        .map_err(|error| lang.format("settings.error.specs", &[("error", &error.to_string())]))?;
    let resolve_json = core_json(&SettingsRequest::Resolve {
        values: raw.values.clone(),
        filled: raw.filled.clone(),
        fill_missing: false,
        env: Some(env_map()),
        config: None,
    })?;
    let resolved: ResolveEnvelope = serde_json::from_value(resolve_json)
        .map_err(|error| lang.format("settings.error.resolve", &[("error", &error.to_string())]))?;
    let stored = raw.values.clone().unwrap_or(Value::Object(Map::new()));
    let stored = stored.as_object().cloned().unwrap_or_default();
    let mut rows = Vec::with_capacity(resolved.rows.len());
    for row in resolved.rows {
        let spec: Option<SpecJson> = specs
            .specs
            .get(&row.key)
            .cloned()
            .and_then(|value| serde_json::from_value(value).ok());
        let (kind, min, max, options, spec_env, label_zh, label_en) = match spec {
            Some(spec) => (
                spec.kind,
                spec.min,
                spec.max,
                spec.options.unwrap_or_default(),
                spec.env,
                spec.label
                    .as_ref()
                    .map(|label| label.zh.clone())
                    .unwrap_or_default(),
                spec.label.map(|label| label.en).unwrap_or_default(),
            ),
            None => (
                "string".to_string(),
                None,
                None,
                Vec::new(),
                None,
                String::new(),
                String::new(),
            ),
        };
        let stored_value = stored
            .get(&row.key)
            .cloned()
            .unwrap_or_else(|| row.default.clone());
        rows.push(SettingRow {
            label_en: if label_en.trim().is_empty() {
                row.key.clone()
            } else {
                label_en
            },
            label_zh: if label_zh.trim().is_empty() {
                row.key.clone()
            } else {
                label_zh
            },
            key: row.key,
            kind,
            stored: stored_value,
            effective: row.value,
            default: row.default,
            source: row.source,
            options,
            min,
            max,
            env_name: row.env.as_ref().map(|env| env.name.clone()).or(spec_env),
            env_present: row.env.as_ref().map(|env| env.present).unwrap_or(false),
            env_value: row.env.and_then(|env| env.value),
        });
    }
    let mut warnings = raw.warnings.clone();
    warnings.extend(resolved.filled_warnings);
    warnings.extend(resolved.values_warnings);
    warnings.extend(resolved.compose_warnings);
    Ok(SettingsView {
        revision: raw.revision,
        rows,
        values: resolved.values,
        filled: resolved.filled,
        warnings,
        file_state: raw.file_state,
    })
}

/// Serialize panel saves so the revision check and the write are one critical
/// section inside this process. The dsh-side writer is still authoritative; a
/// stale revision from outside is caught by the check below.
struct SettingsLock {
    path: PathBuf,
    token: String,
}

impl Drop for SettingsLock {
    fn drop(&mut self) {
        if fs::read_to_string(&self.path)
            .map(|content| content.trim() == self.token)
            .unwrap_or(false)
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn acquire_settings_lock(data_root: &Path, lang: Lang) -> Result<SettingsLock, SaveError> {
    let path = data_root.join(".settings.lock");
    let token = format!(
        "{} {}",
        std::process::id(),
        SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or_default()
    );
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                let _ = writeln!(file, "{token}");
                return Ok(SettingsLock { path, token });
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                // A crashed panel process must not block writes forever.
                let owner = fs::read_to_string(&path)
                    .ok()
                    .and_then(|content| content.split_whitespace().next()?.parse::<u32>().ok());
                if let Some(pid) = owner {
                    if !Path::new("/proc").join(pid.to_string()).exists() {
                        let _ = fs::remove_file(&path);
                        continue;
                    }
                }
                if Instant::now() >= deadline {
                    return Err(SaveError::Conflict(
                        "另一个保存正在进行，请稍后再试".to_string(),
                    ));
                }
                thread::sleep(Duration::from_millis(50));
            }
            Err(error) => {
                return Err(SaveError::Io(
                    lang.format("settings.error.lock", &[("error", &error.to_string())]),
                ));
            }
        }
    }
}

fn same_value(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Bool(a), Value::Bool(b)) => a == b,
        (Value::String(a), Value::String(b)) => a == b,
        _ => false,
    }
}

/// Save the submitted form through `wca-core`, preserving unrelated blocks.
///
/// Only rows whose submitted value differs from the stored (or default) value
/// enter the patch. Writing all twelve rows back would turn defaults and env
/// fallbacks into explicit file values and silently disable the layering.
pub fn save(
    data_root: &Path,
    form: &BTreeMap<String, String>,
    lang: Lang,
) -> Result<SettingsView, SaveError> {
    let _lock = acquire_settings_lock(data_root, lang)?;
    let raw = read_raw(data_root, lang);
    if raw.file_state == "corrupt" {
        return Err(SaveError::Invalid(
            lang.text("settings.error.corrupt").to_string(),
        ));
    }
    let given = form
        .get("revision")
        .map(|value| value.trim())
        .unwrap_or_default();
    let given = given
        .parse::<i64>()
        .ok()
        .filter(|value| *value >= 0)
        .ok_or_else(|| SaveError::Invalid(lang.text("settings.error.revision").to_string()))?;
    if given != raw.revision {
        return Err(SaveError::Conflict("别人改过了，刷新再改".to_string()));
    }
    let specs = core_json(&SettingsRequest::Specs).map_err(|error| {
        SaveError::Invalid(lang.format("settings.error.specs", &[("error", &error.to_string())]))
    })?;
    let specs: SpecsEnvelope = serde_json::from_value(specs).map_err(|error| {
        SaveError::Invalid(lang.format("settings.error.specs", &[("error", &error.to_string())]))
    })?;
    let values = raw
        .values
        .clone()
        .filter(Value::is_object)
        .unwrap_or_else(|| Value::Object(Map::new()));
    let current = values.as_object().cloned().unwrap_or_default();
    let mut patch = Map::new();
    for (key, value) in form {
        if key == "revision" {
            continue;
        }
        let Some(spec_value) = specs.specs.get(key) else {
            continue;
        };
        let spec: SpecJson = serde_json::from_value(spec_value.clone()).map_err(|error| {
            SaveError::Invalid(lang.format(
                "settings.error.item",
                &[("key", key), ("error", &error.to_string())],
            ))
        })?;
        let submitted = match spec.kind.as_str() {
            "boolean" => Value::Bool(value == "true"),
            "integer" => value
                .trim()
                .parse::<i64>()
                .map(|number| Value::Number(number.into()))
                .unwrap_or_else(|_| Value::String(value.clone())),
            _ => Value::String(value.clone()),
        };
        let stored = current
            .get(key)
            .cloned()
            .or(spec.default)
            .unwrap_or(Value::Null);
        if !same_value(&submitted, &stored) {
            patch.insert(key.clone(), submitted);
        }
    }
    let saved = core_json(&SettingsRequest::Save {
        current: raw.revision,
        values,
        patch: Some(Value::Object(patch.clone())),
    })
    .map_err(|error| {
        SaveError::Invalid(lang.format("settings.error.specs", &[("error", &error.to_string())]))
    })?;
    let saved: SaveEnvelope = serde_json::from_value(saved).map_err(|error| {
        SaveError::Invalid(lang.format("settings.error.save", &[("error", &error.to_string())]))
    })?;
    let mut explicit = current;
    for key in patch.keys() {
        let normalized = saved.values.get(key).cloned().ok_or_else(|| {
            SaveError::Invalid(lang.format("settings.error.missing", &[("key", key)]))
        })?;
        explicit.insert(key.clone(), normalized);
    }
    // `filled` is the set of spec keys that are absent from `values`; core's
    // resolver uses it to decide whether the env/config layer still applies.
    let filled: Vec<String> = specs
        .specs
        .keys()
        .filter(|key| !explicit.contains_key(*key))
        .cloned()
        .collect();
    let mut object = raw.object;
    object.insert("version".to_string(), Value::Number(1.into()));
    object.insert("revision".to_string(), Value::Number(saved.revision.into()));
    object.insert("values".to_string(), Value::Object(explicit));
    if !object.contains_key("templates") {
        object.insert("templates".to_string(), Value::Object(Map::new()));
    }
    if filled.is_empty() {
        object.remove("filled");
    } else {
        object.insert(
            "filled".to_string(),
            Value::Array(filled.into_iter().map(Value::String).collect()),
        );
    }
    let path = settings_path(data_root);
    write_json(&path, &Value::Object(object)).map_err(|error| {
        SaveError::Io(lang.format("settings.error.write", &[("error", &error.to_string())]))
    })?;
    drop(_lock);
    load(data_root, lang).map_err(SaveError::Io)
}

/// Create a defaults file when none exists. Existing files are never touched.
pub fn ensure(data_root: &Path) -> Result<(), String> {
    let path = settings_path(data_root);
    if path.exists() {
        return Ok(());
    }
    let defaults = core_json(&SettingsRequest::Defaults)?;
    let values = defaults.get("values").cloned().unwrap_or(Value::Null);
    let filled = defaults.get("filled").cloned().unwrap_or(Value::Null);
    let object = serde_json::json!({
        "version": 1,
        "revision": 0,
        "values": values,
        "templates": {},
        "filled": filled,
    });
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建设置目录失败：{error}"))?;
    }
    write_json(&path, &object).map_err(|error| format!("写入 settings.json 失败：{error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_table_covers_every_known_key_in_order() {
        let keys: Vec<&str> = GROUPS
            .iter()
            .flat_map(|(_, keys)| keys.iter().copied())
            .collect();
        assert_eq!(keys.len(), 13);
        assert_eq!(keys[0], "panel.port");
        assert_eq!(keys[12], "work.sweepOnMount");
    }

    #[test]
    fn text_renders_booleans_like_the_panel() {
        assert_eq!(value_text(&Value::Bool(true), Lang::chinese()), "开");
        assert_eq!(value_text(&Value::Bool(false), Lang::chinese()), "关");
        assert_eq!(value_text(&Value::Null, Lang::chinese()), "—");
    }
}
