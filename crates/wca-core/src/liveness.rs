//! Pure liveness decisions and the minimal loopback HTTP probe, moved out of `src/spv/liveness/`.
//!
//! Every operation is one JSON request (`op` kebab-case, fields camelCase) and returns plain data;
//! no operation writes files or talks to an orchestrator API beyond the explicit `probe` GET. The
//! JavaScript modules keep the process/file seams (listener pid lookup, `/proc`, log discovery,
//! box and inbox writes, session/agent injection) and call these decisions through `livenessOp`.
//!
//! The `probe` operation is a deliberately small HTTP/1.1 GET over `std::net::TcpStream`: loopback
//! health checks need a status line and a small body, not a full hyper client. It never follows
//! redirects, never retries, and degrades every transport failure into `{reachable:false, reason}`.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};

use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::mailbox::parse_iso_ms;
use crate::time;

const MINUTE_MS: f64 = 60_000.0;
const DEFAULT_LADDER: [i64; 3] = [60_000, 5 * 60_000, 15 * 60_000];
const DEFAULT_TAIL: i64 = 15 * 60_000;
const RETRYABLE: [&str; 4] = [
    "provider-credit",
    "provider-rate",
    "provider-network",
    "interrupt",
];
const MAX_PROBE_BODY: usize = 4 * 1024 * 1024;

/// Absent field -> `None` (serde's default; this function is not called), explicit `null` ->
/// `Some(Some(Value::Null))`, any other value -> `Some(Some(value))`.
fn double_option<'de, D>(deserializer: D) -> Result<Option<Option<Value>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    // Deserialize as a plain Value, then wrap: a JSON `null` arrives as Value::Null, while an
    // absent field never calls this function at all (serde's `default`).
    Value::deserialize(deserializer).map(|value| Some(Some(value)))
}

/// Map the double option back to the JavaScript argument shape: `None` (absent/undefined) stays
/// `None`, while a present `Value::Null` or value stays present.
fn double_value(value: Option<&Option<Value>>) -> Option<&Value> {
    value.and_then(|inner| inner.as_ref())
}

/// One liveness request. Every field is optional JSON so a malformed caller value degrades to the
/// JavaScript answer (empty text, unknown cause) instead of failing the whole patrol round.
#[derive(Debug, Deserialize, JsonSchema)]
#[serde(tag = "op", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum LivenessRequest {
    Classify {
        #[serde(default)]
        text: Option<Value>,
    },
    Retryable {
        #[serde(default)]
        cause: Option<Value>,
    },
    CauseAssignment {
        #[serde(default)]
        assignment: Option<Value>,
    },
    CauseStale {
        #[serde(default)]
        log_text: Option<Value>,
    },
    Duration {
        #[serde(default)]
        value: Option<Value>,
    },
    RetryConfig {
        #[serde(default)]
        env: Option<Value>,
        #[serde(default)]
        values: Option<Value>,
    },
    Rung {
        // Double options keep "field absent" (None / JS undefined) distinct from an explicit JSON
        // `null` (Some(None) -> Some(Value::Null)): rungFor's tail fallback depends on that boundary.
        #[serde(default, deserialize_with = "double_option")]
        attempt: Option<Option<Value>>,
        #[serde(default, deserialize_with = "double_option")]
        ladder: Option<Option<Value>>,
        #[serde(default, deserialize_with = "double_option")]
        tail: Option<Option<Value>>,
    },
    RetryBlocker {
        #[serde(default)]
        ticket: Option<Value>,
    },
    Session {
        #[serde(default)]
        path: Option<Value>,
        #[serde(default)]
        picked: Option<Value>,
        #[serde(default)]
        info_kind: Option<Value>,
        #[serde(default)]
        size: Option<Value>,
        #[serde(default)]
        mtime_ms: Option<Value>,
        #[serde(default)]
        now: Option<Value>,
        #[serde(default)]
        idle_ms: Option<Value>,
    },
    Probe {
        #[serde(default)]
        host: Option<Value>,
        #[serde(default)]
        port: Option<Value>,
        #[serde(default)]
        path: Option<Value>,
        #[serde(default)]
        timeout_ms: Option<Value>,
        #[serde(default)]
        headers: Option<Value>,
    },
    ServicePlane {
        #[serde(default)]
        port: Option<Value>,
        #[serde(default)]
        pid: Option<Value>,
        #[serde(default)]
        answers: Option<Value>,
        #[serde(default)]
        pid_alive: Option<Value>,
    },
    OrchestratorPlane {
        #[serde(default)]
        port: Option<Value>,
        #[serde(default)]
        pid: Option<Value>,
        #[serde(default)]
        health: Option<Value>,
        #[serde(default)]
        probe_error: Option<Value>,
        #[serde(default)]
        pid_alive: Option<Value>,
    },
    Stale {
        #[serde(default)]
        tickets: Option<Value>,
        #[serde(default)]
        planes: Option<Value>,
        #[serde(default)]
        ledger: Option<Value>,
        #[serde(default)]
        now: Option<Value>,
        #[serde(default)]
        stale_ms: Option<Value>,
        #[serde(default)]
        log_text: Option<Value>,
    },
}

#[derive(Debug)]
pub struct LivenessError {
    pub code: String,
    pub message: String,
}

impl LivenessError {
    #[allow(dead_code)]
    fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: "invalid_request".to_string(),
            message: message.into(),
        }
    }
}

/// Run one request.
pub fn run(request: &LivenessRequest) -> Result<Value, LivenessError> {
    match request {
        LivenessRequest::Classify { text } => {
            Ok(json!({ "cause": classify(&text_string(text.as_ref())) }))
        }
        LivenessRequest::Retryable { cause } => {
            Ok(json!({ "retryable": retryable(&text_string(cause.as_ref())) }))
        }
        LivenessRequest::CauseAssignment { assignment } => {
            Ok(json!({ "cause": cause_of_assignment(assignment.as_ref()) }))
        }
        LivenessRequest::CauseStale { log_text } => {
            Ok(json!({ "cause": cause_of_stale(&text_string(log_text.as_ref())) }))
        }
        LivenessRequest::Duration { value } => {
            Ok(json!({ "ms": parse_duration_value(value.as_ref()) }))
        }
        LivenessRequest::RetryConfig { env, values } => {
            Ok(retry_config(env.as_ref(), values.as_ref()))
        }
        LivenessRequest::Rung {
            attempt,
            ladder,
            tail,
        } => Ok(json!({
            "ms": rung_for(
                double_value(attempt.as_ref()),
                double_value(ladder.as_ref()),
                double_value(tail.as_ref()),
            )
        })),
        LivenessRequest::RetryBlocker { ticket } => {
            Ok(json!({ "blocker": retry_blocker(ticket.as_ref()) }))
        }
        LivenessRequest::Session {
            path,
            picked,
            info_kind,
            size,
            mtime_ms,
            now,
            idle_ms,
        } => Ok(session_plane(
            path.as_ref(),
            picked.as_ref(),
            info_kind.as_ref(),
            size.as_ref(),
            mtime_ms.as_ref(),
            now.as_ref(),
            idle_ms.as_ref(),
        )),
        LivenessRequest::Probe {
            host,
            port,
            path,
            timeout_ms,
            headers,
        } => Ok(probe(
            host.as_ref(),
            port.as_ref(),
            path.as_ref(),
            timeout_ms.as_ref(),
            headers.as_ref(),
        )),
        LivenessRequest::ServicePlane {
            port,
            pid,
            answers,
            pid_alive,
        } => Ok(service_plane(
            port.as_ref(),
            pid.as_ref(),
            answers.as_ref(),
            pid_alive.as_ref(),
        )),
        LivenessRequest::OrchestratorPlane {
            port,
            pid,
            health,
            probe_error,
            pid_alive,
        } => Ok(orchestrator_plane(
            port.as_ref(),
            pid.as_ref(),
            health.as_ref(),
            probe_error.as_ref(),
            pid_alive.as_ref(),
        )),
        LivenessRequest::Stale {
            tickets,
            planes,
            ledger,
            now,
            stale_ms,
            log_text,
        } => Ok(stale_assignments(
            tickets.as_ref(),
            planes.as_ref(),
            ledger.as_ref(),
            now.as_ref(),
            stale_ms.as_ref(),
            &text_string(log_text.as_ref()),
        )),
    }
}

// ---------------------------------------------------------------- strings and values

fn text_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(other) => other.to_string(),
    }
}

fn field<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    value.and_then(|item| item.get(key))
}

fn string_of(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        _ => String::new(),
    }
}

fn field_string(value: Option<&Value>, key: &str) -> String {
    string_of(field(value, key))
}

fn number_of(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|amount| amount.is_finite())
}

/// `Math.round()` for the non-negative amounts this module deals in.
fn round_js(amount: f64) -> f64 {
    (amount + 0.5).floor()
}

fn iso_or(text: &str) -> String {
    text.to_string()
}

// ---------------------------------------------------------------- cause classification

fn is_word_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// JS `\b401\b`: the digits are neither preceded nor followed by a word character.
fn contains_word(haystack: &str, word: &str) -> bool {
    let bytes = haystack.as_bytes();
    let needle = word.as_bytes();
    if needle.is_empty() || bytes.len() < needle.len() {
        return false;
    }
    for index in 0..=bytes.len() - needle.len() {
        if &bytes[index..index + needle.len()] != needle {
            continue;
        }
        let before_ok = index == 0 || !is_word_char(bytes[index - 1]);
        let after_ok =
            index + needle.len() == bytes.len() || !is_word_char(bytes[index + needle.len()]);
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

/// `/credits? (?:are|is)? ?(?:exhausted|exceeded|used up)/`
fn credit_exhausted(haystack: &str) -> bool {
    let bytes = haystack.as_bytes();
    let needle = b"credit";
    let mut index = 0;
    while let Some(found) = haystack[index..].find(std::str::from_utf8(needle).unwrap_or("credit"))
    {
        let start = index + found;
        let mut offset = start + needle.len();
        if bytes.get(offset).copied() == Some(b's') {
            offset += 1;
        }
        if bytes.get(offset).copied() != Some(b' ') {
            index = start + 1;
            continue;
        }
        offset += 1;
        let rest = &haystack[offset..];
        let rest = if let Some(trimmed) = rest.strip_prefix("are") {
            trimmed
        } else if let Some(trimmed) = rest.strip_prefix("is") {
            trimmed
        } else {
            rest
        };
        let rest = rest.strip_prefix(' ').unwrap_or(rest);
        if rest.starts_with("exhausted")
            || rest.starts_with("exceeded")
            || rest.starts_with("used up")
        {
            return true;
        }
        index = start + 1;
    }
    false
}

/// `/exceeded (?:its|the|your)? ?(?:credit|quota)/`
fn exceeded_credit_or_quota(haystack: &str) -> bool {
    let mut index = 0;
    while let Some(found) = haystack[index..].find("exceeded ") {
        let start = index + found;
        let rest = &haystack[start + "exceeded ".len()..];
        let rest = if let Some(trimmed) = rest.strip_prefix("its") {
            trimmed
        } else if let Some(trimmed) = rest.strip_prefix("the") {
            trimmed
        } else if let Some(trimmed) = rest.strip_prefix("your") {
            trimmed
        } else {
            rest
        };
        let rest = rest.strip_prefix(' ').unwrap_or(rest);
        if rest.starts_with("credit") || rest.starts_with("quota") {
            return true;
        }
        index = start + 1;
    }
    false
}

/// JS `/rate.?limit/`. `.` matches one character except a line terminator (`\n`, `\r`,
/// U+2028, U+2029), counted in UTF-16 code units: one BMP character, never a non-BMP character
/// (which is two code units in JS). So `rate中limit` matches, `rate😀limit` does not. Iterating
/// `match_indices` keeps every slice start on a UTF-8 character boundary, so non-ASCII text
/// (Chinese tickets/logs) never panics.
fn rate_limit(haystack: &str) -> bool {
    for (start, _) in haystack.match_indices("rate") {
        let after = start + 4;
        let rest = &haystack[after..];
        if rest.starts_with("limit") {
            return true;
        }
        let mut chars = rest.chars();
        match chars.next() {
            Some(character)
                if !matches!(character, '\n' | '\r' | '\u{2028}' | '\u{2029}')
                    && (character as u32) <= 0xFFFF
                    && chars.as_str().starts_with("limit") =>
            {
                return true;
            }
            _ => {}
        }
    }
    false
}

/// `/network (?:is|was)? ?unreachable/`
fn network_unreachable(haystack: &str) -> bool {
    let mut index = 0;
    while let Some(found) = haystack[index..].find("network ") {
        let start = index + found;
        let rest = &haystack[start + "network ".len()..];
        let rest = if let Some(trimmed) = rest.strip_prefix("is") {
            trimmed
        } else if let Some(trimmed) = rest.strip_prefix("was") {
            trimmed
        } else {
            rest
        };
        let rest = rest.strip_prefix(' ').unwrap_or(rest);
        if rest.starts_with("unreachable") {
            return true;
        }
        index = start + 1;
    }
    false
}

/// `/timed? ?out/`, scanned on ASCII match offsets (always UTF-8 char boundaries).
fn timed_out(haystack: &str) -> bool {
    let bytes = haystack.as_bytes();
    for (start, _) in haystack.match_indices("time") {
        let mut offset = start + 4;
        if bytes.get(offset).copied() == Some(b'd') {
            offset += 1;
        }
        if bytes.get(offset).copied() == Some(b' ') {
            offset += 1;
        }
        if haystack[offset..].starts_with("out") {
            return true;
        }
    }
    false
}

fn is_auth(haystack: &str) -> bool {
    contains_word(haystack, "401")
        || contains_word(haystack, "403")
        || haystack.contains("invalid api key")
        || haystack.contains("invalid credential")
        || haystack.contains("invalid token")
        || haystack.contains("unauthorized")
        || haystack.contains("unauthorised")
        || haystack.contains("authentication")
        || haystack.contains("forbidden")
}

fn is_provider_credit(haystack: &str) -> bool {
    haystack.contains("insufficient credit")
        || haystack.contains("credit balance")
        || haystack.contains("out of credit")
        || credit_exhausted(haystack)
        || exceeded_credit_or_quota(haystack)
        || haystack.contains("quota exceeded")
        || haystack.contains("payment required")
        || haystack.contains("billing")
        // JS `/402/` is a bare substring (unlike `/\b401\b/` for auth), so "x402" is credit.
        || haystack.contains("402")
}

fn is_provider_rate(haystack: &str) -> bool {
    rate_limit(haystack)
        || haystack.contains("too many requests")
        || haystack.contains("429")
        || haystack.contains("slow down")
        || haystack.contains("throttl")
}

fn is_provider_network(haystack: &str) -> bool {
    haystack.contains("econnrefused")
        || haystack.contains("econnreset")
        || haystack.contains("etimedout")
        || haystack.contains("enotfound")
        || haystack.contains("eai_again")
        || haystack.contains("socket hang up")
        || haystack.contains("fetch failed")
        || network_unreachable(haystack)
        || haystack.contains("connection refused")
        || haystack.contains("connection reset")
        || haystack.contains("connection timed out")
        || timed_out(haystack)
}

fn is_interrupt(haystack: &str) -> bool {
    [
        "restart",
        "interrupt",
        "shutdown",
        "crash",
        "host",
        "killed",
        "abort",
    ]
    .iter()
    .any(|word| haystack.contains(word))
}

/// Classify free text; `other` when nothing matches.
pub fn classify(text: &str) -> &'static str {
    if text.trim().is_empty() {
        return "other";
    }
    let haystack = text.to_lowercase();
    if is_auth(&haystack) {
        "auth"
    } else if is_provider_credit(&haystack) {
        "provider-credit"
    } else if is_provider_rate(&haystack) {
        "provider-rate"
    } else if is_provider_network(&haystack) {
        "provider-network"
    } else if is_interrupt(&haystack) {
        "interrupt"
    } else {
        "other"
    }
}

fn retryable(cause: &str) -> bool {
    RETRYABLE.contains(&cause)
}

fn cause_of_assignment(assignment: Option<&Value>) -> String {
    let report = field(assignment, "report");
    let report_text = field_string(report, "summary");
    let ended_reason = field_string(assignment, "endedReason");
    let state = field_string(report, "state");
    if state == "failed" {
        let cause = classify(&report_text);
        if cause != "other" {
            return cause.to_string();
        }
        return if ended_reason.is_empty() {
            "other".to_string()
        } else {
            classify(&ended_reason).to_string()
        };
    }
    if report.is_none() || matches!(report, Some(Value::Null)) {
        // JS `causeOfAssignment`: a missing report with an interrupt-style ended reason is
        // `interrupt` (the host walked away), checked before the provider rules exactly like JS.
        let lowered = ended_reason.to_lowercase();
        if is_interrupt(&lowered) {
            return "interrupt".to_string();
        }
        return classify(&ended_reason).to_string();
    }
    let joined = [report_text, ended_reason]
        .into_iter()
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    classify(&joined).to_string()
}

fn cause_of_stale(log_text: &str) -> &'static str {
    match classify(log_text) {
        "provider-credit" | "provider-rate" | "provider-network" => classify(log_text),
        _ => "interrupt",
    }
}

// ---------------------------------------------------------------- durations and retry ladder

/// `15m`/`90s`/`2h`; a bare number means minutes.
pub fn parse_duration_text(text: &str) -> Option<i64> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let mut index = 0;
    let mut digits = 0;
    while index < bytes.len() && bytes[index].is_ascii_digit() {
        index += 1;
        digits += 1;
    }
    if digits == 0 {
        return None;
    }
    if bytes.get(index).copied() == Some(b'.') {
        index += 1;
        let fraction_start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == fraction_start {
            return None;
        }
    }
    let number = trimmed[..index].parse::<f64>().ok()?;
    if !number.is_finite() || number <= 0.0 {
        return None;
    }
    while bytes
        .get(index)
        .is_some_and(|byte| byte.is_ascii_whitespace())
    {
        index += 1;
    }
    let unit = trimmed[index..].to_ascii_lowercase();
    if !matches!(unit.as_str(), "" | "ms" | "s" | "m" | "h" | "d") {
        return None;
    }
    let factor = match unit.as_str() {
        "ms" => 1.0,
        "s" => 1000.0,
        "h" => 3_600_000.0,
        "d" => 86_400_000.0,
        _ => MINUTE_MS,
    };
    let amount = round_js(number * factor);
    if !amount.is_finite() || amount <= 0.0 || amount > i64::MAX as f64 {
        return None;
    }
    Some(amount as i64)
}

fn parse_duration_value(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(number)) => {
            let amount = number.as_f64()?;
            if !amount.is_finite() || amount <= 0.0 {
                return None;
            }
            let millis = round_js(amount * MINUTE_MS);
            if millis.is_finite() && millis > 0.0 && millis <= i64::MAX as f64 {
                Some(millis as i64)
            } else {
                None
            }
        }
        Some(Value::String(text)) => parse_duration_text(text),
        _ => None,
    }
}

fn ladder_from(value: Option<&Value>) -> Option<Vec<i64>> {
    let value = value?;
    if matches!(value, Value::Null) {
        return None;
    }
    match value {
        Value::Array(items) => Some(
            items
                .iter()
                .filter_map(|item| parse_duration_value(Some(item)))
                .filter(|amount| *amount > 0)
                .collect(),
        ),
        other => {
            let text = text_string(Some(other));
            Some(
                text.split(',')
                    .filter_map(parse_duration_text)
                    .filter(|amount| *amount > 0)
                    .collect(),
            )
        }
    }
}

fn retry_config(env: Option<&Value>, values: Option<&Value>) -> Value {
    let ladder_raw = field(values, "retry.ladder")
        .filter(|item| !matches!(item, Value::Null))
        .or_else(|| {
            field(field(values, "retry"), "ladder").filter(|item| !matches!(item, Value::Null))
        })
        .or_else(|| field(env, "SPV_RETRY_LADDER").filter(|item| !matches!(item, Value::Null)));
    let ladder = ladder_from(ladder_raw)
        .map(|items| {
            if items.is_empty() {
                DEFAULT_LADDER.to_vec()
            } else {
                items
            }
        })
        .unwrap_or_else(|| DEFAULT_LADDER.to_vec());
    let tail_raw = field(values, "retry.tail")
        .filter(|item| !matches!(item, Value::Null))
        .or_else(|| {
            field(field(values, "retry"), "tail").filter(|item| !matches!(item, Value::Null))
        })
        .or_else(|| field(env, "SPV_RETRY_TAIL").filter(|item| !matches!(item, Value::Null)));
    let tail = parse_duration_value(tail_raw).unwrap_or(DEFAULT_TAIL);
    json!({ "ladder": ladder, "tail": tail })
}

/// `rungFor()` receives an already-resolved config: numbers are milliseconds, strings are parsed
/// like the retry spec (`15m`); unlike `parseDuration(value)`, a number here is not minutes.
fn milliseconds_of(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(number)) => {
            let amount = number.as_f64()?;
            if amount.is_finite() && amount > 0.0 && amount <= i64::MAX as f64 {
                Some(round_js(amount) as i64)
            } else {
                None
            }
        }
        Some(Value::String(text)) => parse_duration_text(text),
        _ => None,
    }
}

/// JS `Number(value)` for the attempt argument: `undefined`/non-numeric -> NaN (no rung, the
/// tail), explicit `null` -> 0, booleans -> 0/1, numeric strings -> their number.
fn js_number(value: Option<&Value>) -> Option<f64> {
    match value {
        None => None,
        Some(Value::Null) => Some(0.0),
        Some(Value::Bool(flag)) => Some(if *flag { 1.0 } else { 0.0 }),
        Some(Value::Number(number)) => number.as_f64().filter(|amount| amount.is_finite()),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Some(0.0)
            } else {
                trimmed
                    .parse::<f64>()
                    .ok()
                    .filter(|amount| amount.is_finite())
            }
        }
        Some(_) => None,
    }
}

/// The wait for the n-th (1-based) attempt. Mirrors `rungFor(attempt, {ladder, tail})` in the old
/// JS: the ladder is a resolved config array of millisecond numbers; a missing ladder uses
/// `[1m, 5m, 15m]`, while an explicit `null`/empty/non-array ladder uses `[15m]` (the JS
/// `parseDuration(DEFAULT_TAIL)` fallback, independent of the configured tail). A fractional
/// attempt inside the ladder has no array index in JS and returns `None` (`undefined` there,
/// `null` on the wire here); a fractional attempt beyond the ladder returns the tail. An explicit
/// `null` tail returns `None` (JS returns `null`); only a missing tail defaults to 15m. Ladder
/// entries are coerced like `millisecondsOf` (numbers are rounded ms, strings parse as durations)
/// so a resolved config with numeric ms behaves identically; raw strings in a ladder are not part
/// of the config contract and are coerced here rather than returned as strings.
fn rung_for(attempt: Option<&Value>, ladder: Option<&Value>, tail: Option<&Value>) -> Option<i64> {
    let number = js_number(attempt);
    let tail_ms: Option<i64> = match tail {
        None => Some(DEFAULT_TAIL),
        Some(Value::Null) => None,
        Some(_) => Some(milliseconds_of(tail).unwrap_or(DEFAULT_TAIL)),
    };
    let list: Vec<i64> = match ladder {
        None => DEFAULT_LADDER.to_vec(),
        Some(Value::Array(items)) if !items.is_empty() => items
            .iter()
            .map(|item| milliseconds_of(Some(item)).unwrap_or(0))
            .collect(),
        // JS: `Array.isArray(ladder) && ladder.length > 0 ? ladder : [parseDuration(DEFAULT_TAIL)]`.
        Some(_) => vec![DEFAULT_TAIL],
    };
    let Some(attempt) = number else {
        return tail_ms;
    };
    if attempt <= list.len() as f64 {
        let index = (attempt - 1.0).max(0.0);
        if index.fract() != 0.0 {
            return None;
        }
        list.get(index as usize).copied()
    } else {
        tail_ms
    }
}

// ---------------------------------------------------------------- retry blocker

fn latest_assignment(ticket: Option<&Value>) -> Option<&Value> {
    field(ticket, "assignments")
        .and_then(|value| value.as_array())
        .and_then(|items| items.last())
}

fn js_string_value(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "unknown".to_string(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(other) => other.to_string(),
    }
}

/// Mirror of superagent's `canRetry()` in words; `None` means the endpoint should accept it.
pub fn retry_blocker(ticket: Option<&Value>) -> Option<String> {
    let ticket = match ticket {
        None | Some(Value::Null) => return Some("工单不存在".to_string()),
        Some(value) => value,
    };
    let ended = field(Some(ticket), "ended");
    if let Some(ended) = ended.filter(|value| !matches!(value, Value::Null)) {
        let outcome = match field(Some(ended), "outcome") {
            Some(Value::String(text)) => text.clone(),
            _ => "ended".to_string(),
        };
        return Some(format!("工单已结束（{outcome}）：只有 open 工单能重试"));
    }
    let assignment = match latest_assignment(Some(ticket)) {
        Some(assignment) => assignment,
        None => return Some("工单没有 assignment，无法重试".to_string()),
    };
    let delivery_present =
        field(Some(ticket), "delivery").is_some_and(|value| !matches!(value, Value::Null));
    if delivery_present {
        return None;
    }
    let report = field(Some(assignment), "report");
    let report_state = field_string(report, "state");
    if report_state == "failed" || report_state == "blocked" {
        let reported_at = field_string(report, "at");
        let interrupted = field(Some(ticket), "inputs")
            .and_then(|value| value.as_array())
            .is_some_and(|inputs| {
                inputs.iter().any(|input| {
                    field_string(Some(input), "kind") == "trigger"
                        && matches!(field(Some(input), "human"), Some(Value::Bool(true)))
                        && !matches!(field(Some(input), "context"), Some(Value::Bool(true)))
                        && field(Some(input), "at").is_some_and(Value::is_string)
                        && field_string(Some(input), "at") > reported_at
                })
            });
        if interrupted {
            return Some(
                "失败后已有 operator 的新消息（waitsForPerson=false），重试会抢在人的回复前"
                    .to_string(),
            );
        }
        return None;
    }
    let state = field(Some(assignment), "state");
    if state.and_then(Value::as_str) == Some("running") {
        return Some(
            "最新 assignment 仍在 running：没有 failed/blocked 的 report，也没有失败的投递"
                .to_string(),
        );
    }
    Some(format!(
        "最新 assignment 状态为 {}：只有 failed/blocked 的 report（或失败的投递）才能重试",
        js_string_value(state)
    ))
}

// ---------------------------------------------------------------- session plane

fn session_plane(
    path: Option<&Value>,
    picked: Option<&Value>,
    info_kind: Option<&Value>,
    size: Option<&Value>,
    mtime_ms: Option<&Value>,
    now: Option<&Value>,
    idle_ms: Option<&Value>,
) -> Value {
    let path = string_of(path);
    let picked = string_of(picked);
    let kind = string_of(info_kind);
    let idle_ms = number_of(idle_ms)
        .filter(|value| *value > 0.0)
        .unwrap_or(24.0 * 60.0 * MINUTE_MS);
    let now = number_of(now).unwrap_or_else(time::now_ms);
    match kind.as_str() {
        "missing" => json!({
            "state": "unknown",
            "reason": format!("找不到 spv 会话日志 {path}，无法确认会话"),
            "facts": { "path": path, "picked": picked },
        }),
        "not-file" => json!({
            "state": "unknown",
            "reason": format!("会话日志 {path} 不是普通文件"),
            "facts": { "path": path },
        }),
        _ => {
            let size = number_of(size).unwrap_or(0.0);
            if size == 0.0 {
                return json!({
                    "state": "stale",
                    "reason": format!("会话日志 {path} 是 0 字节（没有启动证据）"),
                    "facts": { "path": path, "size": 0 },
                });
            }
            let mtime_ms = number_of(mtime_ms).unwrap_or(0.0);
            let age_ms = (now - mtime_ms).max(0.0);
            if age_ms > idle_ms {
                json!({
                    "state": "stale",
                    "reason": format!(
                        "会话日志 {path} 已 {} 分钟没有更新（阈值 {} 分钟）",
                        round_js(age_ms / MINUTE_MS),
                        round_js(idle_ms / MINUTE_MS)
                    ),
                    "facts": { "path": path, "ageMs": age_ms, "mtimeMs": mtime_ms },
                })
            } else {
                json!({
                    "state": "running",
                    "reason": format!("会话日志 {path} 最近有更新"),
                    "facts": { "path": path, "ageMs": age_ms, "mtimeMs": mtime_ms },
                })
            }
        }
    }
}

// ---------------------------------------------------------------- planes (pure decisions given probe results)

fn service_plane(
    port: Option<&Value>,
    pid: Option<&Value>,
    answers: Option<&Value>,
    pid_alive: Option<&Value>,
) -> Value {
    let numeric = number_of(port);
    let valid = numeric.is_some_and(|value| value >= 1.0 && value.fract() == 0.0);
    if !valid {
        return json!({
            "state": "unknown",
            "reason": "registry 里的部署没有端口，无法确认服务进程",
            "facts": {},
        });
    }
    let port = numeric.unwrap_or(0.0);
    let port_value = if port.fract() == 0.0 {
        json!(port as i64)
    } else {
        json!(port)
    };
    let pid_value = match pid {
        Some(Value::Number(number)) => json!(number),
        _ => Value::Null,
    };
    let answers = matches!(answers, Some(Value::Bool(true)));
    if !answers {
        return json!({
            "state": "stale",
            "reason": format!("端口 {port_value} 没有应答（服务进程/套接字不在）"),
            "facts": { "port": port_value, "pid": pid_value, "http": false },
        });
    }
    if pid_value.is_null() {
        return json!({
            "state": "stale",
            "reason": format!("HTTP 有应答，但找不到持有端口 {port_value} 的进程（旧 socket/backlog）"),
            "facts": { "port": port_value, "pid": pid_value, "http": true },
        });
    }
    if matches!(pid_alive, Some(Value::Bool(false))) {
        return json!({
            "state": "stale",
            "reason": format!("HTTP 有应答，但持有端口 {port_value} 的进程 {pid_value} 已退出（旧 socket/backlog）"),
            "facts": { "port": port_value, "pid": pid_value, "http": true },
        });
    }
    json!({
        "state": "running",
        "reason": format!("端口 {port_value} 有监听且有 HTTP 应答"),
        "facts": { "port": port_value, "pid": pid_value, "http": true },
    })
}

fn orchestrator_plane(
    port: Option<&Value>,
    pid: Option<&Value>,
    health: Option<&Value>,
    probe_error: Option<&Value>,
    pid_alive: Option<&Value>,
) -> Value {
    let numeric = number_of(port);
    let valid = numeric.is_some_and(|value| value >= 1.0 && value.fract() == 0.0);
    if !valid {
        return json!({
            "state": "unknown",
            "reason": "registry 里的部署没有端口，无法确认 orchestrator",
            "facts": {},
        });
    }
    let port = numeric.unwrap_or(0.0);
    let port_value = if port.fract() == 0.0 {
        json!(port as i64)
    } else {
        json!(port)
    };
    let pid_value = match pid {
        Some(Value::Number(number)) => json!(number),
        _ => Value::Null,
    };
    if let Some(error) = probe_error.and_then(|value| value.as_str()) {
        return json!({
            "state": "unknown",
            "reason": format!("orchestrator 探活失败：{error}"),
            "facts": { "port": port_value, "pid": pid_value },
        });
    }
    let healthy = matches!(field(health, "alive"), Some(Value::Bool(true)));
    if !healthy {
        let reason = field_string(health, "reason");
        let reason = if reason.is_empty() {
            "unknown".to_string()
        } else {
            reason
        };
        return json!({
            "state": "stale",
            "reason": format!("orchestrator HTTP 不答：{reason}"),
            "facts": { "port": port_value, "pid": pid_value, "http": false },
        });
    }
    if pid_value.is_null() {
        return json!({
            "state": "stale",
            "reason": format!("orchestrator HTTP 说 running，但找不到持有端口 {port_value} 的 pid（无法确认宿主）"),
            "facts": { "port": port_value, "pid": pid_value, "http": true },
        });
    }
    let pid_alive = match pid_alive {
        Some(Value::Bool(false)) => Some(false),
        Some(Value::Bool(true)) => Some(true),
        _ => None, // missing, null, or not a bool: the pid state is unknown
    };
    match pid_alive {
        Some(false) => json!({
            "state": "stale",
            "reason": format!("orchestrator HTTP 说 running，但 pid {pid_value} 已死"),
            "facts": { "port": port_value, "pid": pid_value, "http": true, "pidAlive": false },
        }),
        None => json!({
            "state": "unknown",
            "reason": format!("orchestrator HTTP 有应答，但无法确认 pid {pid_value} 是否存活"),
            "facts": { "port": port_value, "pid": pid_value, "http": true },
        }),
        Some(true) => json!({
            "state": "running",
            "reason": format!("orchestrator HTTP 正常，pid {pid_value} 存活"),
            "facts": { "port": port_value, "pid": pid_value, "http": true, "pidAlive": true },
        }),
    }
}

// ---------------------------------------------------------------- stale assignments

fn ledger_match<'a>(rows: &'a [Value], ticket_id: &str, queue_id: &str) -> Option<&'a Value> {
    if !queue_id.is_empty() {
        for row in rows {
            if field_string(Some(row), "id") == queue_id {
                return Some(row);
            }
        }
    }
    if !ticket_id.is_empty() {
        for row in rows {
            if field_string(Some(row), "ticket_id") == ticket_id {
                return Some(row);
            }
        }
    }
    None
}

fn ticket_directory(ticket: &Value) -> String {
    let directory =
        match field(Some(ticket), "execution").and_then(|execution| execution.get("directory")) {
            Some(value) if !matches!(value, Value::Null) => value,
            _ => match ticket.get("directory") {
                Some(value) if !matches!(value, Value::Null) => value,
                _ => return String::new(),
            },
        };
    match directory {
        Value::String(text) => text.trim().to_string(),
        _ => String::new(),
    }
}

fn ticket_scope(ticket: &Value) -> Option<&Value> {
    field(Some(ticket), "mandate")
        .and_then(|mandate| mandate.get("basis"))
        .and_then(|basis| basis.get("scope"))
}

fn last_activity(ticket: &Value, assignment: &Value) -> Option<f64> {
    let candidates = [
        field(Some(assignment), "startedAt"),
        field(Some(assignment), "deliveredAt"),
        field(field(Some(assignment), "report"), "at"),
        field(Some(ticket), "updatedAt"),
    ];
    let mut last: Option<f64> = None;
    for candidate in candidates.into_iter().flatten() {
        if let Some(text) = candidate.as_str() {
            if let Some(ms) = parse_iso_ms(text) {
                last = Some(match last {
                    Some(previous) => previous.max(ms),
                    None => ms,
                });
            }
        }
    }
    last
}

fn stale_assignments(
    tickets: Option<&Value>,
    planes: Option<&Value>,
    ledger: Option<&Value>,
    now: Option<&Value>,
    stale_ms: Option<&Value>,
    log_text: &str,
) -> Value {
    let empty: Vec<Value> = Vec::new();
    let tickets = tickets.and_then(Value::as_array).unwrap_or(&empty);
    let ledger_rows: Vec<Value> = ledger
        .and_then(Value::as_array)
        .map(|rows| rows.iter().filter(|row| row.is_object()).cloned().collect())
        .unwrap_or_default();
    let now_ms = number_of(now).unwrap_or_else(time::now_ms);
    let stale_ms = number_of(stale_ms)
        .filter(|value| *value >= 0.0)
        .unwrap_or(30.0 * MINUTE_MS);
    let cause = cause_of_stale(log_text);
    let mut stale = Vec::new();
    for ticket in tickets {
        if !ticket.is_object() {
            continue;
        }
        let ended = field(Some(ticket), "ended");
        if ended.is_some_and(|value| !matches!(value, Value::Null)) {
            continue;
        }
        let assignments = field(Some(ticket), "assignments")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let ticket_id = field_string(Some(ticket), "id");
        let ticket_title = field_string(Some(ticket), "title");
        let scope = ticket_scope(ticket);
        let scope_queue_id = field_string(scope, "queueId");
        for assignment in assignments {
            if field_string(Some(assignment), "state") != "running" {
                continue;
            }
            let Some(last) = last_activity(ticket, assignment) else {
                continue;
            };
            let age_ms = (now_ms - last).max(0.0);
            if age_ms <= stale_ms {
                continue;
            }
            let row = ledger_match(&ledger_rows, &ticket_id, &scope_queue_id);
            let (owner, project, thread, queue_id): (String, String, String, String) =
                if let Some(row) = row {
                    let actor = field_string(Some(row), "actor");
                    let target = field_string(Some(row), "target");
                    let owner = if actor.starts_with("subspv") || target == "subspv" {
                        "subspv"
                    } else {
                        "orchestrator"
                    };
                    let row_project = field_string(Some(row), "project");
                    let project = if row_project.is_empty() {
                        ticket_project(ticket, scope)
                    } else {
                        row_project
                    };
                    let row_thread = field_string(Some(row), "thread");
                    let thread = if row_thread.is_empty() {
                        ticket_thread(ticket, scope)
                    } else {
                        row_thread
                    };
                    let queue_id = field_string(Some(row), "id");
                    let queue_id = if queue_id.is_empty() {
                        scope_queue_id.clone()
                    } else {
                        queue_id
                    };
                    (owner.to_string(), project, thread, queue_id)
                } else {
                    (
                        ticket_owner(scope),
                        ticket_project(ticket, scope),
                        ticket_thread(ticket, scope),
                        scope_queue_id.clone(),
                    )
                };
            let owner_plane = if owner == "subspv" {
                field(planes, "subspv")
            } else {
                field(planes, "orchestrator")
            };
            let plane_state = match field_string(owner_plane, "state") {
                text if text.is_empty() => "unknown".to_string(),
                text => text,
            };
            if plane_state == "running" {
                continue;
            }
            let plane_reason = match field_string(owner_plane, "reason") {
                text if text.is_empty() => "没有该平面的结论".to_string(),
                text => text,
            };
            let assignment_id = field_string(Some(assignment), "id");
            stale.push(json!({
                "ticketId": ticket_id,
                "ticketTitle": ticket_title,
                "assignmentId": assignment_id,
                "project": project,
                "thread": thread,
                "queue": owner,
                "queueId": queue_id,
                "ageMs": age_ms,
                "lastAt": iso_or(&time::iso(last)),
                "cause": cause,
                "plane": plane_state,
                "planeReason": plane_reason,
            }));
        }
    }
    json!({ "stale": stale })
}

fn ticket_owner(scope: Option<&Value>) -> String {
    let queue_id = field_string(scope, "queueId");
    let source = field_string(scope, "source");
    if queue_id.starts_with("subspv") || source.contains("subspv") {
        "subspv".to_string()
    } else {
        "orchestrator".to_string()
    }
}

fn ticket_project(ticket: &Value, scope: Option<&Value>) -> String {
    let project = field_string(scope, "project").trim().to_string();
    if !project.is_empty() {
        project
    } else {
        ticket_directory(ticket)
    }
}

fn ticket_thread(ticket: &Value, scope: Option<&Value>) -> String {
    let scoped = field(scope, "thread").filter(|value| !matches!(value, Value::Null));
    let thread = scoped.or_else(|| {
        field(Some(ticket), "channels")
            .and_then(Value::as_array)
            .and_then(|channels| channels.first())
            .and_then(|channel| channel.get("thread"))
    });
    match thread {
        Some(Value::String(text)) if !text.is_empty() => text.clone(),
        _ => "main".to_string(),
    }
}

// ---------------------------------------------------------------- minimal HTTP/1.1 probe

struct ProbeResponse {
    reachable: bool,
    status: Option<u16>,
    body: String,
    reason: Option<String>,
}

fn probe(
    host: Option<&Value>,
    port: Option<&Value>,
    path: Option<&Value>,
    timeout_ms: Option<&Value>,
    headers: Option<&Value>,
) -> Value {
    let host = string_of(host);
    let host = if host.trim().is_empty() {
        "127.0.0.1".to_string()
    } else {
        host.trim().to_string()
    };
    // Accept only an integer in 1..=65535. Anything else (0, negative, 70001, 65536, a
    // fractional number, a string, null) is an invalid port: never silently wrap through `as u16`.
    let valid_port = number_of(port)
        .filter(|value| {
            value.is_finite() && value.fract() == 0.0 && *value >= 1.0 && *value <= 65535.0
        })
        .map(|value| value as u16);
    let path = string_of(path);
    let path = if path.is_empty() {
        "/".to_string()
    } else if path.starts_with('/') {
        path
    } else {
        format!("/{path}")
    };
    let timeout_ms = number_of(timeout_ms)
        .filter(|value| *value > 0.0)
        .unwrap_or(800.0);
    let result = match valid_port {
        Some(port) => http_get(&host, port, &path, timeout_ms, headers),
        None => {
            let raw = match port {
                Some(Value::Number(number)) => number.to_string(),
                Some(Value::String(text)) => text.clone(),
                _ => String::new(),
            };
            ProbeResponse {
                reachable: false,
                status: None,
                body: String::new(),
                reason: Some(format!(
                    "probing http://{host}:{raw}{path} failed: invalid port"
                )),
            }
        }
    };
    let mut object = serde_json::Map::new();
    object.insert("reachable".to_string(), Value::Bool(result.reachable));
    object.insert(
        "status".to_string(),
        result
            .status
            .map(|status| json!(status))
            .unwrap_or(Value::Null),
    );
    object.insert("body".to_string(), Value::String(result.body));
    object.insert(
        "reason".to_string(),
        result.reason.map(Value::String).unwrap_or(Value::Null),
    );
    Value::Object(object)
}

/// Why a probe refused a host: only loopback may be probed. Literals in `127.0.0.0/8` and `::1`,
/// plus the exact name `localhost` (whose resolved addresses are then checked in `http_get`), are
/// accepted. Every other hostname is refused outright before any socket is opened; `http_get` also
/// refuses a `localhost` resolution that yields any non-loopback address.
fn loopback_refusal(host: &str) -> Option<String> {
    let trimmed = host.trim();
    if trimmed.eq_ignore_ascii_case("localhost") {
        return None;
    }
    match trimmed.parse::<std::net::IpAddr>() {
        Ok(address) if address.is_loopback() => None,
        Ok(_) => Some(format!(
            "probing refused: {trimmed} is not a loopback address"
        )),
        Err(_) => Some(format!(
            "probing refused: {trimmed} is not a loopback address or localhost"
        )),
    }
}

fn did_not_answer(url: &str, timeout_ms: f64) -> ProbeResponse {
    ProbeResponse {
        reachable: false,
        status: None,
        body: String::new(),
        reason: Some(format!(
            "{url} did not answer within {}ms",
            timeout_ms.round() as u64
        )),
    }
}

fn http_get(
    host: &str,
    port: u16,
    path: &str,
    timeout_ms: f64,
    headers: Option<&Value>,
) -> ProbeResponse {
    let url = format!("http://{host}:{port}{path}");
    if port == 0 {
        return ProbeResponse {
            reachable: false,
            status: None,
            body: String::new(),
            reason: Some(format!("probing {url} failed: invalid port")),
        };
    }
    if let Some(reason) = loopback_refusal(host) {
        return ProbeResponse {
            reachable: false,
            status: None,
            body: String::new(),
            reason: Some(reason),
        };
    }
    let started = Instant::now();
    let timeout = Duration::from_millis(timeout_ms.round().max(1.0) as u64);
    let address = match (host, port).to_socket_addrs() {
        Ok(addresses) => {
            let mut resolved: Vec<std::net::SocketAddr> = addresses.collect();
            if resolved.is_empty() {
                return ProbeResponse {
                    reachable: false,
                    status: None,
                    body: String::new(),
                    reason: Some(format!("the host in {url} cannot be resolved")),
                };
            }
            if resolved.iter().any(|address| !address.ip().is_loopback()) {
                return ProbeResponse {
                    reachable: false,
                    status: None,
                    body: String::new(),
                    reason: Some(format!(
                        "probing refused: {host} resolves to a non-loopback address"
                    )),
                };
            }
            resolved.remove(0)
        }
        Err(error) => {
            return ProbeResponse {
                reachable: false,
                status: None,
                body: String::new(),
                reason: Some(format!("the host in {url} cannot be resolved: {error}")),
            };
        }
    };
    let connect_budget = timeout.saturating_sub(started.elapsed());
    if connect_budget.is_zero() {
        return did_not_answer(&url, timeout_ms);
    }
    let mut stream = match TcpStream::connect_timeout(&address, connect_budget) {
        Ok(stream) => stream,
        Err(error) if error.kind() == std::io::ErrorKind::ConnectionRefused => {
            return ProbeResponse {
                reachable: false,
                status: None,
                body: String::new(),
                reason: Some(format!("nothing is listening on {url}")),
            };
        }
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => {
            return ProbeResponse {
                reachable: false,
                status: None,
                body: String::new(),
                reason: Some(format!("{url} did not answer within {timeout_ms}ms")),
            };
        }
        Err(error) => {
            return ProbeResponse {
                reachable: false,
                status: None,
                body: String::new(),
                reason: Some(format!("probing {url} failed: {error}")),
            };
        }
    };
    let _ = stream.set_write_timeout(Some(
        timeout
            .saturating_sub(started.elapsed())
            .max(Duration::from_millis(1)),
    ));

    let mut request = format!("GET {path} HTTP/1.1\r\n");
    let mut host_header: Option<String> = None;
    if let Some(Value::Object(map)) = headers {
        for (key, value) in map {
            if key.contains(['\r', '\n']) {
                continue;
            }
            let text = match value {
                Value::String(text) => text.clone(),
                Value::Number(number) => number.to_string(),
                Value::Bool(flag) => flag.to_string(),
                _ => continue,
            };
            if text.contains(['\r', '\n']) {
                continue;
            }
            if key.eq_ignore_ascii_case("host") {
                host_header = Some(text.clone());
            }
            request.push_str(&format!("{key}: {text}\r\n"));
        }
    }
    if host_header.is_none() {
        request.push_str(&format!("Host: {host}:{port}\r\n"));
    }
    request.push_str("Connection: close\r\n\r\n");
    if let Err(error) = stream
        .write_all(request.as_bytes())
        .and_then(|()| stream.flush())
    {
        return ProbeResponse {
            reachable: false,
            status: None,
            body: String::new(),
            reason: Some(format!("probing {url} failed: {error}")),
        };
    }

    let mut buffer: Vec<u8> = Vec::new();
    let mut headers_end: Option<usize> = None;
    let mut status: Option<u16> = None;
    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    loop {
        // One total deadline for the whole exchange: a gradual (trickle) response cannot keep the
        // probe alive by sending a byte just before each per-read timeout expires.
        let remaining = timeout.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return did_not_answer(&url, timeout_ms);
        }
        let _ = stream.set_read_timeout(Some(remaining.max(Duration::from_millis(1))));
        let mut chunk = [0_u8; 4096];
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => {
                buffer.extend_from_slice(&chunk[..read]);
                if headers_end.is_none() {
                    if let Some(position) = find_bytes(&buffer, b"\r\n\r\n") {
                        headers_end = Some(position + 4);
                        let header_text = String::from_utf8_lossy(&buffer[..position]);
                        let mut lines = header_text.split("\r\n");
                        if let Some(status_line) = lines.next() {
                            status = status_line
                                .split_whitespace()
                                .nth(1)
                                .and_then(|value| value.parse::<u16>().ok());
                        }
                        for line in lines {
                            if let Some((key, value)) = line.split_once(':') {
                                let key = key.trim().to_ascii_lowercase();
                                let value = value.trim();
                                if key == "content-length" {
                                    content_length = value.parse::<usize>().ok();
                                }
                                if key == "transfer-encoding"
                                    && value.to_ascii_lowercase().contains("chunked")
                                {
                                    chunked = true;
                                }
                            }
                        }
                    }
                }
                if let Some(end) = headers_end {
                    let body = &buffer[end..];
                    if !chunked {
                        if let Some(length) = content_length {
                            if body.len() >= length {
                                break;
                            }
                        }
                    } else if chunked_complete(body) {
                        break;
                    }
                }
                if buffer.len() > MAX_PROBE_BODY {
                    break;
                }
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                return did_not_answer(&url, timeout_ms);
            }
            Err(error) => {
                if headers_end.is_none() {
                    return ProbeResponse {
                        reachable: false,
                        status: None,
                        body: String::new(),
                        reason: Some(format!("probing {url} failed: {error}")),
                    };
                }
                break;
            }
        }
        if started.elapsed() >= timeout {
            return did_not_answer(&url, timeout_ms);
        }
    }
    let Some(end) = headers_end else {
        return ProbeResponse {
            reachable: false,
            status: None,
            body: String::new(),
            reason: Some(format!("probing {url} failed: no HTTP response")),
        };
    };
    let Some(status) = status else {
        return ProbeResponse {
            reachable: false,
            status: None,
            body: String::new(),
            reason: Some(format!("probing {url} failed: invalid HTTP response")),
        };
    };
    let raw_body = &buffer[end..];
    let body_bytes: CowBytes = if chunked {
        CowBytes::Owned(decode_chunked(raw_body))
    } else if let Some(length) = content_length {
        CowBytes::Borrowed(&raw_body[..raw_body.len().min(length)])
    } else {
        CowBytes::Borrowed(raw_body)
    };
    ProbeResponse {
        reachable: true,
        status: Some(status),
        body: String::from_utf8_lossy(body_bytes.as_slice()).into_owned(),
        reason: None,
    }
}

enum CowBytes<'a> {
    Borrowed(&'a [u8]),
    Owned(Vec<u8>),
}

impl<'a> CowBytes<'a> {
    fn as_slice(&self) -> &[u8] {
        match self {
            CowBytes::Borrowed(bytes) => bytes,
            CowBytes::Owned(bytes) => bytes,
        }
    }
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    (0..=haystack.len() - needle.len())
        .find(|index| &haystack[*index..*index + needle.len()] == needle)
}

/// Whether `body` already holds the whole chunked body (a zero-size terminal chunk plus CRLF).
fn chunked_complete(body: &[u8]) -> bool {
    let mut offset = 0;
    loop {
        let Some(line_end) = find_bytes(&body[offset..], b"\r\n") else {
            return false;
        };
        let line_end = offset + line_end;
        let size_text = String::from_utf8_lossy(&body[offset..line_end]);
        let size_text = size_text.split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(size_text, 16) else {
            return false;
        };
        if size == 0 {
            return body.len() >= line_end + 2 + 2;
        }
        offset = line_end + 2 + size + 2;
        if offset > body.len() {
            return false;
        }
    }
}

fn decode_chunked(body: &[u8]) -> Vec<u8> {
    let mut output = Vec::new();
    let mut offset = 0;
    loop {
        let Some(line_end) = find_bytes(&body[offset..], b"\r\n") else {
            break;
        };
        let line_end = offset + line_end;
        let size_text = String::from_utf8_lossy(&body[offset..line_end]);
        let size_text = size_text.split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(size_text, 16) else {
            break;
        };
        if size == 0 {
            break;
        }
        let start = line_end + 2;
        let end = start.saturating_add(size).min(body.len());
        output.extend_from_slice(&body[start..end]);
        offset = end.saturating_add(2);
        if offset >= body.len() {
            break;
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classification_order_and_spellings_match_the_js_rules() {
        assert_eq!(classify("HTTP 401 body says: insufficient credits"), "auth");
        assert_eq!(classify("403 forbidden: the token is not allowed"), "auth");
        assert_eq!(classify("insufficient credits"), "provider-credit");
        assert_eq!(classify("402 payment required"), "provider-credit");
        assert_eq!(classify("credits are exhausted"), "provider-credit");
        assert_eq!(classify("exceeded its quota"), "provider-credit");
        assert_eq!(
            classify("429 Too Many Requests: rate limit exceeded"),
            "provider-rate"
        );
        assert_eq!(classify("please slow down or we throttle"), "provider-rate");
        assert_eq!(
            classify("connect ECONNREFUSED 127.0.0.1:443"),
            "provider-network"
        );
        assert_eq!(classify("the network was unreachable"), "provider-network");
        assert_eq!(classify("request time out"), "provider-network");
        assert_eq!(
            classify("the worker was killed by the host during restart"),
            "interrupt"
        );
        assert_eq!(classify("some other failure"), "other");
        assert_eq!(classify("   "), "other");
        assert_eq!(classify("x401x"), "other");
        assert_eq!(classify("HTTP 401"), "auth");
    }

    #[test]
    fn non_ascii_and_glued_tokens_classify_without_panicking() {
        // Regression: byte-index slicing in rate_limit/timed_out panicked on any non-ASCII text,
        // which broke every patrol round with Chinese ticket/worker/log text.
        assert_eq!(classify("任务失败：工单无法继续"), "other");
        assert_eq!(classify("rate中limit"), "provider-rate");
        assert_eq!(classify("时间 timeout"), "provider-network");
        assert_eq!(classify("时间timeout"), "provider-network");
        assert_eq!(classify("请求超时，time out"), "provider-network");
        assert_eq!(classify("限流：rate limit"), "provider-rate");
        // JS parity: `.` in /rate.?limit/ does not cross a line terminator, and counts one UTF-16
        // code unit, so a non-BMP emoji (two code units) does not sit between rate and limit.
        assert_eq!(classify("rate\nlimit"), "other");
        assert_eq!(classify("rate\rlimit"), "other");
        assert_eq!(classify("rate\u{2028}limit"), "other");
        assert_eq!(classify("rate😀limit"), "other");
        assert_eq!(classify("rate中limit"), "provider-rate");
        // JS parity: /402/ is a bare substring, unlike the word-bounded /\b401\b/.
        assert_eq!(classify("x402"), "provider-credit");
        assert_eq!(classify("x401"), "other");
    }

    #[test]
    fn rung_for_matches_js_edge_cases() {
        let ladder = json!([60_000, 300_000, 900_000]);
        let cases = [
            (
                json!(2.7),
                json!([60_000, 300_000, 900_000]),
                json!(900_000),
                None,
            ),
            (
                json!(2.7),
                json!([60_000, 300_000]),
                json!(900_000),
                Some(900_000),
            ),
            (json!(1.5), ladder.clone(), json!(900_000), None),
            (json!(0.5), ladder.clone(), json!(900_000), Some(60_000)),
            (json!(1), json!([]), json!(180_000), Some(900_000)),
            (json!(2), json!([]), json!(180_000), Some(180_000)),
            (json!(4), ladder.clone(), Value::Null, None),
            (json!(1), Value::Null, json!(180_000), Some(900_000)),
            // A non-numeric attempt is NaN in JS: it never indexes the ladder, so the tail wins.
            (json!("x"), json!([60_000]), json!(180_000), Some(180_000)),
            // A non-array ladder is [15m] in JS regardless of the configured tail.
            (json!(1), json!(180_000), json!(180_000), Some(900_000)),
            (json!("2"), ladder.clone(), json!(900_000), Some(300_000)),
            (Value::Null, ladder.clone(), json!(900_000), Some(60_000)),
        ];
        for (attempt, ladder_value, tail, expected) in cases {
            assert_eq!(
                rung_for(Some(&attempt), Some(&ladder_value), Some(&tail)),
                expected,
                "rung_for({attempt}, {ladder_value}, {tail})"
            );
        }
        assert_eq!(rung_for(None, None, None), Some(900_000));
    }

    #[test]
    fn probe_refuses_any_non_loopback_host() {
        for host in ["172.29.247.165", "192.0.2.1", "10.0.0.1", "example.com"] {
            let refused = probe(
                Some(&json!(host)),
                Some(&json!(80)),
                None,
                Some(&json!(300)),
                None,
            );
            assert_eq!(refused["reachable"], false, "{host}: {refused}");
            assert_eq!(refused["status"], Value::Null, "{host}");
            let reason = refused["reason"].as_str().unwrap_or("");
            assert!(
                reason.contains("not a loopback"),
                "{host} must be refused as non-loopback, got {reason:?}"
            );
        }
        assert_eq!(loopback_refusal("127.0.0.1"), None);
        assert_eq!(loopback_refusal("127.0.0.42"), None);
        assert_eq!(loopback_refusal("::1"), None);
        assert_eq!(loopback_refusal("localhost"), None);
        assert!(loopback_refusal("172.29.247.165").is_some());
    }

    #[test]
    fn probe_refuses_invalid_ports_instead_of_wrapping() {
        // Port 70001 used to wrap through `as u16` to 65535 and report "nothing is listening on
        // :65535"; every out-of-range or non-integer port must be "invalid port" before any socket.
        let cases: Vec<(Option<Value>, &str)> = vec![
            (Some(json!(0)), "0"),
            (Some(json!(70001)), "70001"),
            (Some(json!(65536)), "65536"),
            (Some(json!(-1)), "-1"),
            (Some(json!(1.5)), "1.5"),
            (Some(json!("80")), "80"),
            (Some(Value::Null), ""),
            (None, ""),
        ];
        for (port, label) in cases {
            let result = probe(
                Some(&json!("127.0.0.1")),
                port.as_ref(),
                Some(&json!("/")),
                Some(&json!(200)),
                None,
            );
            assert_eq!(result["reachable"], false, "port {label}: {result}");
            assert_eq!(result["status"], Value::Null, "port {label}");
            let reason = result["reason"].as_str().unwrap_or("");
            assert!(
                reason.contains("invalid port"),
                "port {label} must be refused as invalid, got {reason:?}"
            );
            assert!(
                !reason.contains(":65535") && !reason.contains("nothing is listening"),
                "port {label} must not wrap into a socket attempt: {reason:?}"
            );
        }
        // The accepted edges still reach the socket path (nothing listening on a closed loopback).
        let accepted = probe(
            Some(&json!("127.0.0.1")),
            Some(&json!(65535)),
            Some(&json!("/")),
            Some(&json!(100)),
            None,
        );
        let reason = accepted["reason"].as_str().unwrap_or("");
        assert!(
            !reason.contains("invalid port"),
            "65535 is a valid port: {reason:?}"
        );
    }

    #[test]
    fn probe_has_one_total_deadline_against_a_trickling_response() {
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind a loopback listener");
        let port = listener.local_addr().expect("listener address").port();
        // The server thread blocks in accept() until the probe connects, so the probe is called
        // right after spawning it (a "ready" handshake before accept would deadlock).
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept the probe connection");
            let mut request = [0_u8; 1024];
            let _ = stream.read(&mut request);
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\n\r\n")
                .expect("write probe headers");
            // Trickle one byte per 25ms for three seconds: a probe that resets its read timeout on
            // every read (or has no total deadline) stays alive until this loop ends; the total
            // deadline stops it at ~300ms.
            let body = b"x";
            let started = Instant::now();
            while started.elapsed() < Duration::from_secs(3) {
                if stream.write_all(body).is_err() {
                    break;
                }
                let _ = stream.flush();
                std::thread::sleep(Duration::from_millis(25));
            }
        });

        let began = Instant::now();
        let result = probe(
            Some(&json!("127.0.0.1")),
            Some(&json!(port)),
            None,
            Some(&json!(300)),
            None,
        );
        let elapsed = began.elapsed();

        server.join().expect("the trickle server exits");
        assert_eq!(
            result["reachable"], false,
            "a trickling body times out: {result}"
        );
        let reason = result["reason"].as_str().unwrap_or("");
        assert!(
            reason.contains("did not answer within 300ms"),
            "the reason names the configured timeout, got {reason:?}"
        );
        assert!(
            elapsed < Duration::from_millis(1200),
            "the total deadline must stop the probe around 300ms, took {elapsed:?}"
        );
    }

    #[test]
    fn durations_accept_the_same_spellings() {
        assert_eq!(parse_duration_text("15m"), Some(900_000));
        assert_eq!(parse_duration_text(" 7M "), Some(420_000));
        assert_eq!(parse_duration_text("15 m"), Some(900_000));
        assert_eq!(parse_duration_text("90s"), Some(90_000));
        assert_eq!(parse_duration_text("2h"), Some(7_200_000));
        assert_eq!(parse_duration_text("1.5h"), Some(5_400_000));
        assert_eq!(parse_duration_text("1.5ms"), Some(2));
        assert_eq!(parse_duration_text("15"), Some(900_000));
        assert_eq!(parse_duration_text("nope"), None);
        assert_eq!(parse_duration_text("0m"), None);
        assert_eq!(parse_duration_text("1d"), Some(86_400_000));
        assert_eq!(parse_duration_value(Some(&json!(2))), Some(120_000));
        assert_eq!(parse_duration_value(Some(&json!(-5))), None);
    }

    #[test]
    fn retry_blocker_mirrors_the_superagent_refusals() {
        assert_eq!(retry_blocker(None), Some("工单不存在".to_string()));
        assert_eq!(
            retry_blocker(Some(&Value::Null)),
            Some("工单不存在".to_string())
        );
        assert_eq!(
            retry_blocker(Some(
                &json!({"id":"t","ended":{"outcome":"done"},"assignments":[{"id":"a","state":"ended"}]})
            )),
            Some("工单已结束（done）：只有 open 工单能重试".to_string())
        );
        assert_eq!(
            retry_blocker(Some(&json!({"id":"t","ended":{},"assignments":[]}))),
            Some("工单已结束（ended）：只有 open 工单能重试".to_string())
        );
        assert_eq!(
            retry_blocker(Some(&json!({"id":"t","assignments":[]}))),
            Some("工单没有 assignment，无法重试".to_string())
        );
        assert_eq!(
            retry_blocker(Some(
                &json!({"id":"t","delivery":{"at":"x"},"assignments":[{"id":"a","state":"running"}]})
            )),
            None
        );
        assert_eq!(
            retry_blocker(Some(
                &json!({"id":"t","assignments":[{"id":"a","state":"ended","report":{"state":"failed","at":"2026-01-01T00:00:00Z"}}]})
            )),
            None
        );
        assert_eq!(
            retry_blocker(Some(&json!({
                "id":"t",
                "inputs":[{"kind":"trigger","human":true,"context":false,"at":"2026-01-01T00:01:00Z"}],
                "assignments":[{"id":"a","state":"ended","report":{"state":"failed","at":"2026-01-01T00:00:00Z"}}]
            }))),
            Some(
                "失败后已有 operator 的新消息（waitsForPerson=false），重试会抢在人的回复前"
                    .to_string()
            )
        );
    }
}
