//! The result injector's data plane, moved out of `src/spv/injector.js`.
//!
//! The JavaScript shell owns only the dsh interaction: `agent.followup(...)`, the timer and the
//! `ctx.effect` teardown. Everything that reads queues, decides what is deliverable, claims a
//! message, renders its text and records what happened lives here. The operations are one JSON
//! request each:
//!
//!   - `mount`     capture each queue's baseline (messages already there at mount) and seed the
//!                 reply record once;
//!   - `take`      archive non-deliverables and stranded baseline results, scan the queues, apply
//!                 baseline/report/dedup rules, claim messages (rename into `outbox/read/`) and
//!                 return the formatted deliveries to inject;
//!   - `requeue`   put a consumed message back when the JS injection callback throws;
//!   - `delivered` record `ticketId -> at` in `<dataRoot>/records/spv-replies.json`;
//!   - `format`    render one message with the `injection` template (used by `formatResult`);
//!   - `stop`      remove the session's baseline memory.
//!
//! Semantics follow the old JavaScript tick: baseline per queue root, identity `root\0file\0thread`,
//! consume before inject, a synthetic report waits one tick unless a real report for the same task
//! is in the same batch, duplicate ids are consumed but not injected twice, and a failed injection
//! is requeued rather than silently lost.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::mailbox::{parse_iso_ms, random_bits};
use crate::queue::{self, QueueDirs};
use crate::time;
use crate::util;

/// Message kinds that count as a result worth injecting.
pub const RESULT_KINDS: [&str; 5] = ["reply", "notice", "review", "question", "report"];
/// Kinds that are never injected; `acknowledgement` is only "took the task", not a result.
pub const NON_DELIVERABLE_KINDS: [&str; 1] = ["acknowledgement"];
/// Polling default, in milliseconds (the panel setting normally supplies this).
pub const INJECT_INTERVAL_MS: f64 = 1000.0;
/// Body limit default (the panel setting normally supplies this).
pub const MAX_BODY_CHARS: usize = 12_000;
/// Lower bound for the polling interval; faster only spins.
pub const MIN_INTERVAL_MS: f64 = 50.0;
/// Cap on remembered deferred synthetic report keys; evicting an old key only delays one tick.
pub const DEFERRED_REPORT_KEYS_MAX: usize = 512;
/// Id prefix of synthesized end notices: not worker replies, so never recorded.
pub const END_NOTICE_PREFIX: &str = "end-";
/// Id prefix of synthesized ready-for-review notices: not worker replies, so never recorded.
pub const READY_NOTICE_PREFIX: &str = "ready-";
/// Reply record filename, beside `failure-notices.json`.
pub const REPLIES_FILE: &str = "spv-replies.json";
/// Default injection template (must match `src/shared/settings/templates.js`).
pub const INJECTION_DEFAULT: &str = "[spv] {kind} on thread \"{thread}\"{ticket}:\n{body}";
/// Bound dsh puts on a `notice` summary; longer summaries are ellipsized by the UI too.
pub const SUMMARY_MAX_CHARS: usize = 120;
/// Baseline reason persisted with archived results.
pub const BASELINE_REASON: &str =
    "result belonged to the baseline when the injector took it; this session never replays it";

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A failure as the envelope's code/message pair.
#[derive(Debug)]
pub struct InjectError {
    pub code: String,
    pub message: String,
}

impl InjectError {
    fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: "invalid_request".to_string(),
            message: message.into(),
        }
    }

    fn failed(message: impl Into<String>) -> Self {
        Self {
            code: "inject_failed".to_string(),
            message: message.into(),
        }
    }
}

/// One watched queue: a root plus the directories its files live in.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InjectDirs {
    #[serde(default)]
    pub root: String,
    pub outbox: String,
    pub read: String,
}

impl InjectDirs {
    fn from_layout(dirs: &QueueDirs) -> Self {
        Self {
            root: dirs.root.clone(),
            outbox: dirs.outbox.clone(),
            read: dirs.read.clone(),
        }
    }
}

/// A queue target passed from the JS shell.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InjectQueue {
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub root: String,
    #[serde(default)]
    pub dirs: Option<InjectDirs>,
    /// Optional explicit stream (`worker` or `subspv`); otherwise inferred from the root name.
    #[serde(default)]
    pub stream: Option<String>,
}

#[derive(Clone, Debug)]
struct Target {
    project: Option<String>,
    root: String,
    dirs: InjectDirs,
    stream: String,
}

impl Target {
    fn new(queue: &InjectQueue) -> Result<Self, InjectError> {
        let (dirs, root) = match &queue.dirs {
            Some(dirs) => {
                let root = if !queue.root.is_empty() {
                    queue.root.clone()
                } else if !dirs.root.is_empty() {
                    dirs.root.clone()
                } else {
                    dirs.outbox.clone()
                };
                (dirs.clone(), root)
            }
            None => {
                if queue.root.is_empty() {
                    return Err(InjectError::invalid(
                        "every queue needs a non-empty root or dirs",
                    ));
                }
                (InjectDirs::from_layout(&queue::layout(&queue.root)), queue.root.clone())
            }
        };
        if root.is_empty() || dirs.outbox.is_empty() || dirs.read.is_empty() {
            return Err(InjectError::invalid(
                "every queue needs root, outbox and read paths",
            ));
        }
        let stream = match queue.stream.as_deref() {
            Some("subspv") => "subspv".to_string(),
            Some("worker") => "worker".to_string(),
            _ => {
                if util::basename(&root) == "subspv" {
                    "subspv".to_string()
                } else {
                    "worker".to_string()
                }
            }
        };
        Ok(Self {
            project: queue.project.clone(),
            root,
            dirs,
            stream,
        })
    }
}

/// One `inject` request. All operations are synchronous and take one JSON request on stdin.
#[derive(Debug, Deserialize, JsonSchema)]
#[serde(tag = "op", rename_all = "kebab-case")]
pub enum InjectRequest {
    Mount(MountRequest),
    Take(TakeRequest),
    Requeue(RequeueRequest),
    Delivered(DeliveredRequest),
    Format(FormatRequest),
    Stop(StopRequest),
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MountRequest {
    pub session_id: String,
    #[serde(default)]
    pub queues: Vec<InjectQueue>,
    #[serde(default)]
    pub data_root: Option<String>,
    #[serde(default)]
    pub state_file: Option<String>,
    #[serde(default)]
    pub now: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TakeRequest {
    pub session_id: String,
    #[serde(default)]
    pub queues: Vec<InjectQueue>,
    #[serde(default)]
    pub agent: bool,
    #[serde(default)]
    pub settings: Option<Value>,
    #[serde(default)]
    pub state_file: Option<String>,
    /// Baselines last returned by `mount` (or `take`), kept in the JS shell's memory. Used only
    /// when the state file has gone missing, so a state write that initially failed can recover
    /// without rebaselining and archiving messages that arrived in the meantime.
    #[serde(default)]
    pub baselines: Option<HashMap<String, Vec<String>>>,
    #[serde(default)]
    pub now: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RequeueRequest {
    pub file: String,
    pub read_file: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeliveredRequest {
    #[serde(default)]
    pub data_root: Option<String>,
    pub message: Value,
    #[serde(default)]
    pub now: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FormatRequest {
    pub message: Value,
    #[serde(default)]
    pub read: Option<String>,
    #[serde(default)]
    pub settings: Option<Value>,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct StopRequest {
    pub session_id: String,
    #[serde(default)]
    pub state_file: Option<String>,
}

/// One formatted message for the JS shell to hand to `agent.followup(...)`.
#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub message_id: Option<String>,
    pub channel: String,
    pub text: String,
    pub thread: String,
    pub ticket_id: Option<String>,
    pub kind: String,
    pub project: Option<String>,
    /// The original outbox path; the requeue target when injection throws.
    pub file: String,
    /// Where the message currently lives after the claim (`outbox/read/<name>`).
    pub read_file: String,
    /// One-line account for the dsh `notice` source.
    pub summary: String,
    /// The message as read from the queue (with its `file`).
    pub message: Value,
}

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TakeResponse {
    pub deliveries: Vec<Delivery>,
    pub warnings: Vec<String>,
    pub interval_ms: f64,
    /// Present when this tick had a complete session state; the JS shell keeps it as the
    /// in-memory fallback if the state file later disappears.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub baselines: Option<HashMap<String, Vec<String>>>,
}

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct MountResponse {
    pub warnings: Vec<String>,
    /// Identities that were already in each queue at mount time. The JS shell keeps this map so a
    /// failed state write (for example a read-only data root) can recover later without treating
    /// messages that arrived after mount as baseline.
    pub baselines: HashMap<String, Vec<String>>,
    pub persisted: bool,
}

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RequeueResponse {
    pub requeued: bool,
}

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeliveredResponse {
    pub recorded: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FormatResponse {
    pub text: String,
}

/// Run one injector operation.
pub fn run(request: &InjectRequest) -> Result<Value, InjectError> {
    match request {
        InjectRequest::Mount(request) => {
            let response = mount(request)?;
            to_value(response)
        }
        InjectRequest::Take(request) => {
            let response = take(request)?;
            to_value(response)
        }
        InjectRequest::Requeue(request) => {
            let response = RequeueResponse {
                requeued: requeue_consumed(&request.file, &request.read_file),
            };
            to_value(response)
        }
        InjectRequest::Delivered(request) => {
            let mut warnings = Vec::new();
            let now = request
                .now
                .clone()
                .unwrap_or_else(|| time::iso(time::now_ms()));
            let recorded = match request.data_root.as_deref() {
                Some(root) if !root.is_empty() => {
                    record_reply(root, &request.message, &now, &mut warnings)
                }
                _ => false,
            };
            to_value(DeliveredResponse {
                warnings,
                recorded,
            })
        }
        InjectRequest::Format(request) => {
            let settings = InjectionSettings::from_value(request.settings.as_ref());
            let text = format_result(&request.message, request.read.as_deref(), &settings);
            to_value(FormatResponse { text })
        }
        InjectRequest::Stop(request) => {
            let path = state_path(&request.session_id, request.state_file.as_deref());
            let _ = fs::remove_file(&path);
            // The default state directory is shared by sessions; remove it only when this stop
            // leaves it empty and only for our own temp location (never an explicit stateFile's
            // parent, which belongs to the caller).
            if request.state_file.is_none() {
                if let Some(parent) = Path::new(&path).parent() {
                    let _ = fs::remove_dir(parent);
                }
            }
            Ok(Value::Null)
        }
    }
}

fn to_value<T: Serialize>(value: T) -> Result<Value, InjectError> {
    serde_json::to_value(value).map_err(|error| InjectError::failed(error.to_string()))
}

/// Reply record stored at `<dataRoot>/records/spv-replies.json`.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct ReplyRecord {
    #[serde(default = "reply_version")]
    version: u32,
    #[serde(default)]
    replies: HashMap<String, Value>,
    #[serde(default)]
    seeded_at: String,
}

fn reply_version() -> u32 {
    1
}

/// Per-session injector memory: baselines, deferred synthetic keys and one-shot warnings.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct SessionState {
    #[serde(default)]
    session_id: String,
    /// Set by `mount`. A state file without it is not a complete session state and must never
    /// trigger the "new deployment" baseline path.
    #[serde(default)]
    mounted: bool,
    #[serde(default)]
    baselines: HashMap<String, Vec<String>>,
    #[serde(default)]
    deferred: Vec<String>,
    #[serde(default)]
    missing_agent_warned: bool,
}

impl SessionState {
    fn fresh(session_id: &str) -> Self {
        Self {
            session_id: session_id.to_string(),
            ..Self::default()
        }
    }

    fn remember_deferred(&mut self, key: &str) {
        if self.deferred.iter().any(|item| item == key) {
            return;
        }
        self.deferred.push(key.to_string());
        while self.deferred.len() > DEFERRED_REPORT_KEYS_MAX {
            self.deferred.remove(0);
        }
    }

    fn forget_deferred(&mut self, key: &str) {
        self.deferred.retain(|item| item != key);
    }
}

fn mount(request: &MountRequest) -> Result<MountResponse, InjectError> {
    let targets = targets_of(&request.queues)?;
    let mut state = SessionState::fresh(&request.session_id);
    state.mounted = true;
    let mut warnings = Vec::new();
    for target in &targets {
        // A baseline read failure is retried and reported on the first tick, like the old shell:
        // mount itself stays silent about it.
        if let Ok(messages) = unread_messages(&target.dirs, None) {
            let identities = messages
                .iter()
                .map(|message| identity_of(target, message))
                .collect::<Vec<_>>();
            state.baselines.insert(target.root.clone(), identities);
        }
    }
    if let Some(data_root) = request.data_root.as_deref() {
        if !data_root.is_empty() {
            let now = request
                .now
                .clone()
                .unwrap_or_else(|| time::iso(time::now_ms()));
            seed_replies(data_root, &targets, &now, &mut warnings);
        }
    }
    let path = state_path(&request.session_id, request.state_file.as_deref());
    let persisted = match save_state(&path, &state) {
        Ok(()) => true,
        // A baseline that could not be written is still returned to the shell: a later take can
        // use it to retry the write without rebaselining messages that arrived after mount.
        Err(error) => {
            warnings.push(state_write_warning(&path, &error));
            false
        }
    };
    Ok(MountResponse {
        warnings,
        baselines: state.baselines.clone(),
        persisted,
    })
}

fn take(request: &TakeRequest) -> Result<TakeResponse, InjectError> {
    let targets = targets_of(&request.queues)?;
    let path = state_path(&request.session_id, request.state_file.as_deref());
    let settings = InjectionSettings::from_value(request.settings.as_ref());
    let now = request
        .now
        .clone()
        .unwrap_or_else(|| time::iso(time::now_ms()));
    let mut state = match load_state(&path) {
        Ok(state) if state.session_id == request.session_id && state.mounted => state,
        Ok(state) if state.session_id != request.session_id => {
            return Ok(TakeResponse {
                deliveries: Vec::new(),
                warnings: vec![format!(
                    "[spv] the result injector's state at {} belongs to another session; results stay in the outbox until this session remounts",
                    path
                )],
                interval_ms: settings.interval_ms,
                baselines: None,
            });
        }
        Ok(_) => {
            return Ok(TakeResponse {
                deliveries: Vec::new(),
                warnings: vec![format!(
                    "[spv] the result injector's state at {} was not written by mount; results stay in the outbox until this session remounts",
                    path
                )],
                interval_ms: settings.interval_ms,
                baselines: None,
            });
        }
        // Only a missing state can be rebuilt from the in-memory baseline the shell kept from
        // mount. A corrupt state or another session's state stays parked until a real mount.
        Err(StateLoadError::Missing) if request.baselines.is_some() => {
            let mut state = SessionState::fresh(&request.session_id);
            state.mounted = true;
            state.baselines = request.baselines.clone().unwrap_or_default();
            state
        }
        Err(error) => {
            return Ok(TakeResponse {
                deliveries: Vec::new(),
                warnings: vec![format!(
                    "[spv] the result injector's state is missing or unreadable at {}: {}; results stay in the outbox until this session remounts",
                    path, error
                )],
                interval_ms: settings.interval_ms,
                baselines: None,
            });
        }
    };
    // Probe that the state can still be written before touching any queue: an unwritable state
    // directory must park the tick, not let it archive or consume results whose baselines cannot
    // be persisted.
    if let Err(error) = save_state(&path, &state) {
        return Ok(TakeResponse {
            deliveries: Vec::new(),
            warnings: vec![state_write_warning(&path, &error)],
            interval_ms: settings.interval_ms,
            baselines: None,
        });
    }
    let mut warnings = Vec::new();

    // 1. Move acknowledgements out of the way. This happens even without an agent.
    for target in &targets {
        match archive_non_deliverable(&target.dirs, &mut warnings) {
            Ok(0) => {}
            Ok(count) => warnings.push(format!(
                "[spv] archived {} non-deliverable message(s) from {}",
                count, target.root
            )),
            Err(error) => warnings.push(format!(
                "[spv] the result injector could not archive the outbox at {}: {}",
                target.root, error
            )),
        }
    }

    // 2. Fill missing baselines (new deployments, or a read that failed at mount).
    for target in &targets {
        if state.baselines.contains_key(&target.root) {
            continue;
        }
        match unread_messages(&target.dirs, None) {
            Ok(messages) => {
                let identities = messages
                    .iter()
                    .map(|message| identity_of(target, message))
                    .collect::<Vec<_>>();
                state.baselines.insert(target.root.clone(), identities);
            }
            Err(error) => warnings.push(format!(
                "[spv] the result injector could not read the outbox at {}: {}",
                target.root, error
            )),
        }
    }

    // 3. Read each queue that has a baseline. A failed read skips only that queue this tick.
    let mut messages_by_queue: Vec<Option<Vec<Value>>> = Vec::with_capacity(targets.len());
    for target in &targets {
        if !state.baselines.contains_key(&target.root) {
            messages_by_queue.push(None);
            continue;
        }
        match unread_messages(&target.dirs, None) {
            Ok(messages) => messages_by_queue.push(Some(messages)),
            Err(error) => {
                warnings.push(format!(
                    "[spv] the result injector could not read the outbox at {}: {}",
                    target.root, error
                ));
                messages_by_queue.push(None);
            }
        }
    }

    // 4. Results that belong to the baseline are never replayed; archive them so they stop
    //    pretending to be undelivered. Baseline synthetic reports stay for the deferral path.
    for (index, target) in targets.iter().enumerate() {
        let Some(skip) = state.baselines.get(&target.root) else {
            continue;
        };
        let Some(messages) = messages_by_queue[index].as_ref() else {
            continue;
        };
        let skip_set: HashSet<&str> = skip.iter().map(String::as_str).collect();
        let stranded = messages
            .iter()
            .filter(|message| {
                !is_synthetic(message)
                    && is_result_kind(&kind_of(message))
                    && skip_set.contains(identity_of(target, message).as_str())
            })
            .cloned()
            .collect::<Vec<_>>();
        if stranded.is_empty() {
            continue;
        }
        let by = "spv injector";
        archive_superseded(
            &target.dirs,
            &stranded,
            by,
            &now,
            BASELINE_REASON,
            &mut warnings,
        );
    }

    // 5. Without a session handle nothing is consumed: consuming would drop results with no
    //    reader. Warn once, and only when something really is deliverable.
    if !request.agent {
        let deliverable = targets.iter().enumerate().any(|(index, target)| {
            let Some(messages) = messages_by_queue[index].as_ref() else {
                return false;
            };
            let skip = state.baselines.get(&target.root);
            messages.iter().any(|message| {
                let identity = identity_of(target, message);
                let in_baseline = skip
                    .map(|items| items.iter().any(|item| item == &identity))
                    .unwrap_or(false);
                is_result_kind(&kind_of(message))
                    && !is_non_deliverable(&kind_of(message))
                    && (!in_baseline || is_synthetic(message))
            })
        });
        if deliverable && !state.missing_agent_warned {
            state.missing_agent_warned = true;
            warnings.push("[spv] 本会话还没有会话句柄，结果暂不投递".to_string());
        }
        // Persist newly captured baselines/deferred state; a write failure only means the next
        // tick may re-read its baseline, so keep the warning rather than failing the tick.
        if let Err(error) = save_state(&path, &state) {
            warnings.push(state_write_warning(&path, &error));
        }
        return Ok(TakeResponse {
            deliveries: Vec::new(),
            warnings,
            interval_ms: settings.interval_ms,
            baselines: Some(state.baselines),
        });
    }

    // 6. Walk each queue in order, exactly like the old tick loop.
    let mut deliveries = Vec::new();
    for (index, target) in targets.iter().enumerate() {
        let Some(skip) = state.baselines.get(&target.root) else {
            continue;
        };
        let Some(messages) = messages_by_queue[index].as_ref() else {
            continue;
        };
        let skip_set: HashSet<String> = skip.iter().cloned().collect();
        let mut real_report_keys = HashSet::new();
        for message in messages {
            let identity = identity_of(target, message);
            if !skip_set.contains(&identity)
                && kind_of(message) == "report"
                && !is_synthetic(message)
                && message.get("taskId").is_some()
                && !js_string_opt(message.get("taskId")).trim().is_empty()
            {
                real_report_keys.insert(format!(
                    "{}\0{}",
                    target.root,
                    js_string_opt(message.get("taskId")).trim()
                ));
            }
        }
        let mut injected_reports: HashSet<String> = HashSet::new();
        for message in messages {
            let in_baseline = skip_set.contains(&identity_of(target, message));
            if in_baseline && !is_synthetic(message) {
                continue;
            }
            let kind = kind_of(message);
            if is_non_deliverable(&kind) || !is_result_kind(&kind) {
                continue;
            }
            let report_key = if kind == "report"
                && message.get("taskId").is_some()
                && !js_string_opt(message.get("taskId")).trim().is_empty()
            {
                Some(format!(
                    "{}\0{}",
                    target.root,
                    js_string_opt(message.get("taskId")).trim()
                ))
            } else {
                None
            };
            // A lone synthetic placeholder waits one tick for a real report. This must happen
            // before the claim: once consumed, nothing would bring it back.
            if let Some(key) = &report_key {
                if is_synthetic(message) {
                    if real_report_keys.contains(key) {
                        state.forget_deferred(key);
                    } else if !state.deferred.iter().any(|item| item == key) {
                        state.remember_deferred(key);
                        continue;
                    } else {
                        state.forget_deferred(key);
                    }
                }
            }
            let name = name_of(message);
            let file = message
                .get("file")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let target_file = util::join(&target.dirs.read, &name);
            let delivered_before = Path::new(&target_file).exists();
            match consume_message(&target.dirs, message) {
                Ok(true) => {}
                Ok(false) => continue,
                Err(error) => {
                    warnings.push(format!(
                        "[spv] could not consume {}: {}",
                        name, error
                    ));
                    continue;
                }
            }
            // Another reader claimed it, or this id was delivered before: consumed, not injected.
            if delivered_before {
                continue;
            }
            if let Some(key) = &report_key {
                if is_synthetic(message) && real_report_keys.contains(key) {
                    continue;
                }
                if injected_reports.contains(key) {
                    continue;
                }
                injected_reports.insert(key.clone());
            }
            let text = format_result(message, Some(&target_file), &settings);
            let thread = thread_of(message);
            let ticket_id = message
                .get("ticketId")
                .filter(|value| js_truthy(value))
                .map(util::js_string);
            let channel = channel_for(&target.stream, &kind);
            let summary = summary_for(&channel, &kind, &thread, ticket_id.as_deref(), target);
            deliveries.push(Delivery {
                message_id: message
                    .get("id")
                    .filter(|value| !value.is_null())
                    .map(util::js_string),
                channel,
                text,
                thread,
                ticket_id,
                kind,
                project: target.project.clone(),
                file,
                read_file: target_file,
                summary,
                message: message.clone(),
            });
        }
    }

    if let Err(error) = save_state(&path, &state) {
        warnings.push(state_write_warning(&path, &error));
    }
    Ok(TakeResponse {
        deliveries,
        warnings,
        interval_ms: settings.interval_ms,
        baselines: Some(state.baselines),
    })
}

fn targets_of(queues: &[InjectQueue]) -> Result<Vec<Target>, InjectError> {
    let mut targets = Vec::with_capacity(queues.len());
    for queue in queues {
        targets.push(Target::new(queue)?);
    }
    Ok(targets)
}

/// Rust-side view of the settings snapshot the JS shell already resolved.
pub(crate) struct InjectionSettings {
    template: String,
    max_body_chars: usize,
    interval_ms: f64,
}

impl InjectionSettings {
    fn from_value(value: Option<&Value>) -> Self {
        let template = value
            .and_then(|settings| settings.pointer("/templates/injection/text"))
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .unwrap_or(INJECTION_DEFAULT)
            .to_string();
        let limit = value
            .and_then(|settings| settings.pointer("/effective/injection.maxBodyChars"))
            .and_then(|value| {
                let number = util::js_to_number(value);
                if number.is_finite() && number.fract() == 0.0 && number >= 1.0 {
                    Some(number as usize)
                } else {
                    None
                }
            })
            .unwrap_or(MAX_BODY_CHARS);
        let interval = value
            .and_then(|settings| settings.pointer("/effective/injection.intervalMs"))
            .and_then(|value| {
                let number = util::js_to_number(value);
                if number.is_finite() && number >= MIN_INTERVAL_MS {
                    Some(number)
                } else {
                    None
                }
            })
            .unwrap_or(INJECT_INTERVAL_MS);
        Self {
            template,
            max_body_chars: limit,
            interval_ms: interval,
        }
    }
}

fn kind_of(message: &Value) -> String {
    js_string_opt(message.get("kind"))
}

fn js_string_opt(value: Option<&Value>) -> String {
    match value {
        Some(Value::Null) => "null".to_string(),
        Some(value) => util::js_string(value),
        None => "undefined".to_string(),
    }
}

fn is_synthetic(message: &Value) -> bool {
    message.get("synthetic") == Some(&Value::Bool(true))
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().map(|value| value != 0.0).unwrap_or(false),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn is_result_kind(kind: &str) -> bool {
    RESULT_KINDS.contains(&kind)
}

fn is_non_deliverable(kind: &str) -> bool {
    NON_DELIVERABLE_KINDS.contains(&kind)
}

/// `message.thread ?? message.address.thread ?? 'main'`.
fn thread_of(message: &Value) -> String {
    let thread = message.get("thread").filter(|value| !value.is_null());
    if let Some(value) = thread {
        return util::js_string(value);
    }
    if let Some(address) = message.get("address") {
        if let Some(value) = address.get("thread").filter(|value| !value.is_null()) {
            return util::js_string(value);
        }
    }
    "main".to_string()
}

/// Busy the filename: baseline identity uses the filename, `id` only as a fallback.
fn name_of(message: &Value) -> String {
    let raw = match message.get("file") {
        Some(Value::Null) | None => message.get("id").cloned().unwrap_or(Value::Null),
        Some(value) => value.clone(),
    };
    util::basename(&util::js_string(&raw))
}

/// Dedup identity: queue root + filename + thread.
fn identity_of(target: &Target, message: &Value) -> String {
    format!(
        "{}\0{}\0{}",
        target.root,
        name_of(message),
        thread_of(message)
    )
}

/// file://<queue>/x.json → x.json (see [`name_of`]).
fn channel_for(stream: &str, kind: &str) -> String {
    if stream == "subspv" {
        match kind {
            "report" => "subspv-report".to_string(),
            "question" => "subspv-question".to_string(),
            _ => "subspv-result".to_string(),
        }
    } else {
        "worker-result".to_string()
    }
}

fn summary_for(
    channel: &str,
    kind: &str,
    thread: &str,
    ticket_id: Option<&str>,
    target: &Target,
) -> String {
    let ticket = ticket_id
        .map(|ticket| format!(" (ticket {})", ticket))
        .unwrap_or_default();
    let project = target
        .project
        .as_deref()
        .filter(|project| !project.is_empty())
        .map(|project| format!(" · {}", project))
        .unwrap_or_default();
    let line = format!(
        "{}: {} on thread \"{}\"{}{}",
        channel, kind, thread, ticket, project
    );
    // dsh bounds summaries to 120 UTF-16 code units. Truncate by the same unit and never split a
    // surrogate pair (Rust strings cannot hold a lone surrogate).
    if line.encode_utf16().count() <= SUMMARY_MAX_CHARS {
        return line;
    }
    let mut units = 0usize;
    let mut shortened = String::new();
    for ch in line.chars() {
        let width = ch.len_utf16();
        if units + width > SUMMARY_MAX_CHARS - 1 {
            shortened.push('…');
            return shortened;
        }
        units += width;
        shortened.push(ch);
    }
    shortened
}

/// Render one message with the configured `injection` template.
pub(crate) fn format_result(message: &Value, read: Option<&str>, settings: &InjectionSettings) -> String {
    let limit = settings.max_body_chars;
    let thread = thread_of(message);
    let ticket = match message.get("ticketId") {
        Some(value) if js_truthy(value) => format!(" (ticket {})", util::js_string(value)),
        _ => String::new(),
    };
    let raw_body = match message.get("text") {
        Some(value) if !value.is_null() => value,
        _ => match message.get("body") {
            Some(value) if !value.is_null() => value,
            _ => &Value::String(String::new()),
        },
    };
    let body = trim_js(&util::js_string(raw_body));
    let chars: Vec<char> = body.chars().collect();
    let mut body = if chars.len() > limit {
        let where_part = read
            .map(|path| format!("; full message: {}", path))
            .unwrap_or_default();
        format!(
            "{}\n[truncated after {} characters{}]",
            chars.into_iter().take(limit).collect::<String>(),
            limit,
            where_part
        )
    } else {
        body
    };
    let mut shown = if body.is_empty() {
        "(empty message)".to_string()
    } else {
        body.clone()
    };
    if kind_of(message) == "question" && message.get("deadlineAt").is_some() {
        shown.push_str(&format!(
            "\n[question deadline: {}]",
            js_string_opt(message.get("deadlineAt"))
        ));
    }
    if is_synthetic(message) {
        shown.push_str("\n[synthetic: true]");
    }
    body = shown;
    render_template(
        &settings.template,
        &[
            ("kind", js_string_opt(message.get("kind"))),
            ("thread", thread),
            ("ticket", ticket),
            ("body", body),
        ],
    )
}

fn trim_js(text: &str) -> String {
    text.trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
        .to_string()
}

/// Replace only the declared `{kind}` `{thread}` `{ticket}` `{body}` placeholders.
fn render_template(template: &str, values: &[(&str, String)]) -> String {
    let source = if template.is_empty() {
        INJECTION_DEFAULT
    } else {
        template
    };
    let mut output = String::new();
    let mut rest = source;
    while let Some(start) = rest.find('{') {
        output.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('}') {
            Some(end) => {
                let name = &after[..end];
                if name.contains('{') {
                    // The JS regex /\{([^{}]*)\}/g would not treat this `{` as the start.
                    output.push('{');
                    rest = after;
                    continue;
                }
                match values.iter().find(|(key, _)| *key == name) {
                    Some((_, value)) => output.push_str(value),
                    None => {
                        output.push('{');
                        output.push_str(name);
                        output.push('}');
                    }
                }
                rest = &after[end + 1..];
            }
            None => {
                output.push_str(&rest[start..]);
                rest = "";
            }
        }
    }
    output.push_str(rest);
    output
}

fn state_path(session_id: &str, override_path: Option<&str>) -> String {
    if let Some(path) = override_path {
        return path.to_string();
    }
    let safe: String = session_id
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let safe = if safe.is_empty() {
        "session".to_string()
    } else {
        safe
    };
    let dir = default_state_dir();
    util::join(&dir, &format!("{}.json", safe))
}

/// Per-user state directory: the data root when `$WHEELCHAIR_AGENT_HOME` is usable, otherwise a
/// temp directory suffixed with the current uid, never a shared `/tmp` directory where another
/// user could own or remove the files.
fn default_state_dir() -> String {
    if let Some(root) = std::env::var_os("WHEELCHAIR_AGENT_HOME") {
        let root = Path::new(&root);
        if root.is_absolute() {
            return root
                .join("state")
                .join("injector")
                .to_string_lossy()
                .into_owned();
        }
    }
    let uid = match fs::metadata("/proc/self") {
        Ok(metadata) => metadata.uid().to_string(),
        Err(_) => {
            let user = std::env::var("USER").unwrap_or_else(|_| "user".to_string());
            let user: String = user
                .chars()
                .map(|ch| {
                    if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                        ch
                    } else {
                        '_'
                    }
                })
                .collect();
            if user.is_empty() {
                "user".to_string()
            } else {
                user
            }
        }
    };
    util::join(
        &std::env::temp_dir().to_string_lossy(),
        &format!("wheelchair-agent-injector-{}", uid),
    )
}

enum StateLoadError {
    Missing,
    Unreadable(String),
}

impl std::fmt::Display for StateLoadError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StateLoadError::Missing => write!(formatter, "no such file"),
            StateLoadError::Unreadable(error) => write!(formatter, "{}", error),
        }
    }
}

fn load_state(path: &str) -> Result<SessionState, StateLoadError> {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if is_enoent(&error) => return Err(StateLoadError::Missing),
        Err(error) => return Err(StateLoadError::Unreadable(describe_io(&error, "open", path))),
    };
    serde_json::from_str(&raw).map_err(|error| {
        StateLoadError::Unreadable(format!("invalid JSON in '{}': {}", path, error))
    })
}

fn state_write_warning(path: &str, error: &str) -> String {
    format!(
        "[spv] the result injector could not write its state at {}: {}; results stay in the outbox until the state can be written",
        path, error
    )
}

fn save_state(path: &str, state: &SessionState) -> Result<(), String> {
    let parent = Path::new(path).parent();
    if let Some(parent) = parent {
        fs::create_dir_all(parent)
            .map_err(|error| describe_io(&error, "mkdir", &parent.to_string_lossy()))?;
    }
    let temporary = format!(
        "{}.tmp-{}-{}-{:016x}",
        path,
        std::process::id(),
        TEMP_COUNTER.fetch_add(1, Ordering::Relaxed),
        random_bits()
    );
    let text = serde_json::to_string(state).map_err(|error| error.to_string())?;
    fs::write(&temporary, text).map_err(|error| describe_io(&error, "open", path))?;
    fs::rename(&temporary, path).map_err(|error| describe_io(&error, "rename", path))
}

fn describe_io(error: &std::io::Error, syscall: &str, path: &str) -> String {
    match util::errno_name(error) {
        Some(code) => format!(
            "{}: {}, {} '{}'",
            code,
            util::errno_description(&code),
            syscall,
            path
        ),
        None => error.to_string(),
    }
}

fn is_enoent(error: &std::io::Error) -> bool {
    matches!(util::errno_name(error).as_deref(), Some("ENOENT"))
}

struct FileEntry {
    name: String,
    mtime: f64,
}

/// Outbox message filenames, oldest first (mtime, then name); dot files and directories skipped.
fn message_files(dirs: &InjectDirs) -> Result<Vec<FileEntry>, String> {
    let entries = match fs::read_dir(&dirs.outbox) {
        Ok(entries) => entries,
        Err(error) if is_enoent(&error) => return Ok(Vec::new()),
        Err(error) => return Err(describe_io(&error, "scandir", &dirs.outbox)),
    };
    let mut files = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".json") || name.starts_with('.') {
            continue;
        }
        let mtime = entry
            .metadata()
            .ok()
            .and_then(|metadata| metadata.modified().ok())
            .and_then(|modified| modified.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs_f64() * 1000.0)
            .unwrap_or(0.0);
        files.push(FileEntry { name, mtime });
    }
    files.sort_by(|left, right| {
        left.mtime
            .partial_cmp(&right.mtime)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| left.name.cmp(&right.name))
    });
    Ok(files)
}

fn read_message(file: &str) -> Option<Value> {
    let raw = fs::read_to_string(file).ok()?;
    let mut value: Value = serde_json::from_str(&raw).ok()?;
    let object = value.as_object_mut()?;
    object.insert("file".to_string(), Value::String(file.to_string()));
    Some(value)
}

/// Unread messages in a queue, oldest first; acknowledgements and unreadable files are skipped.
fn unread_messages(dirs: &InjectDirs, thread: Option<&str>) -> Result<Vec<Value>, String> {
    let mut messages = Vec::new();
    for entry in message_files(dirs)? {
        let file = util::join(&dirs.outbox, &entry.name);
        let Some(message) = read_message(&file) else {
            continue;
        };
        if is_non_deliverable(&kind_of(&message)) {
            continue;
        }
        if let Some(thread) = thread {
            if thread_of(&message) != thread {
                continue;
            }
        }
        messages.push(message);
    }
    Ok(messages)
}

/// Move acknowledgements into `outbox/acknowledged/`; returns the count moved.
fn archive_non_deliverable(
    dirs: &InjectDirs,
    warnings: &mut Vec<String>,
) -> Result<usize, String> {
    let target = util::join(&dirs.outbox, "acknowledged");
    let mut archived = 0;
    let mut failed = 0;
    let mut first_error: Option<String> = None;
    for entry in message_files(dirs)? {
        let file = util::join(&dirs.outbox, &entry.name);
        let Some(message) = read_message(&file) else {
            continue;
        };
        if !is_non_deliverable(&kind_of(&message)) {
            continue;
        }
        if let Err(error) = fs::create_dir_all(&target) {
            if !is_enoent(&error) {
                failed += 1;
                first_error.get_or_insert_with(|| describe_io(&error, "mkdir", &target));
            }
            continue;
        }
        match fs::rename(&file, util::join(&target, &entry.name)) {
            Ok(()) => archived += 1,
            Err(error) if is_enoent(&error) => {}
            Err(error) => {
                failed += 1;
                first_error.get_or_insert_with(|| describe_io(&error, "rename", &file));
            }
        }
    }
    if failed > 0 {
        warnings.push(format!(
            "[spv] could not archive {} non-deliverable message(s) from {}: {}",
            failed,
            dirs.outbox,
            first_error.unwrap_or_default()
        ));
    }
    Ok(archived)
}

/// Move messages to `outbox/read/superseded/` and write a marker for each.
fn archive_superseded(
    dirs: &InjectDirs,
    messages: &[Value],
    by: &str,
    at: &str,
    reason: &str,
    warnings: &mut Vec<String>,
) -> usize {
    let target = util::join(&dirs.read, "superseded");
    let meta = util::join(&target, "meta");
    let mut archived = 0;
    let mut failed = 0;
    let mut marker_failed = 0;
    let mut first_error: Option<String> = None;
    for message in messages {
        let Some(file) = message.get("file").and_then(Value::as_str) else {
            continue;
        };
        let name = util::basename(file);
        if let Err(error) = fs::create_dir_all(&target) {
            if is_enoent(&error) {
                continue;
            }
            failed += 1;
            first_error.get_or_insert_with(|| describe_io(&error, "mkdir", &target));
            continue;
        }
        match fs::rename(file, util::join(&target, &name)) {
            Ok(()) => archived += 1,
            Err(error) if is_enoent(&error) => continue,
            Err(error) => {
                failed += 1;
                first_error.get_or_insert_with(|| describe_io(&error, "rename", file));
                continue;
            }
        }
        let marker = serde_json::json!({
            "file": name,
            "by": by,
            "at": at,
            "reason": reason,
        });
        let body = match serde_json::to_string_pretty(&marker) {
            Ok(text) => format!("{}\n", text),
            Err(error) => {
                marker_failed += 1;
                first_error.get_or_insert_with(|| error.to_string());
                continue;
            }
        };
        if let Err(error) = fs::create_dir_all(&meta) {
            marker_failed += 1;
            first_error.get_or_insert_with(|| describe_io(&error, "mkdir", &meta));
            continue;
        }
        let marker_path = util::join(&meta, &format!("{}.meta.json", name));
        if let Err(error) = fs::write(&marker_path, body) {
            marker_failed += 1;
            first_error.get_or_insert_with(|| describe_io(&error, "open", &marker_path));
        }
    }
    if failed > 0 {
        warnings.push(format!(
            "[spv] could not archive {} superseded message(s) from {}: {}",
            failed,
            dirs.outbox,
            first_error.clone().unwrap_or_default()
        ));
    }
    if marker_failed > 0 {
        warnings.push(format!(
            "[spv] archived {} superseded message(s) without a marker in {}: {}",
            marker_failed,
            meta,
            first_error.unwrap_or_default()
        ));
    }
    archived
}

/// Claim one message by renaming it into `outbox/read/`. `false` means another reader got it.
fn consume_message(dirs: &InjectDirs, message: &Value) -> Result<bool, String> {
    let Some(file) = message.get("file").and_then(Value::as_str) else {
        return Ok(false);
    };
    let target = util::join(&dirs.read, &util::basename(file));
    fs::create_dir_all(&dirs.read).map_err(|error| describe_io(&error, "mkdir", &dirs.read))?;
    match fs::rename(file, &target) {
        Ok(()) => Ok(true),
        Err(error) if is_enoent(&error) => Ok(false),
        Err(error) => Err(describe_io(&error, "rename", file)),
    }
}

/// Put a consumed message back when injection fails; never overwrite a re-sent copy.
fn requeue_consumed(file: &str, read_file: &str) -> bool {
    if Path::new(file).exists() {
        return false;
    }
    fs::rename(read_file, file).is_ok()
}

/// Reply record helpers -----------------------------------------------------

fn replies_path(data_root: &str) -> String {
    util::join(&util::join(data_root, "records"), REPLIES_FILE)
}

fn read_replies(data_root: &str, warnings: &mut Vec<String>) -> ReplyRecord {
    if data_root.is_empty() {
        return ReplyRecord {
            version: 1,
            replies: HashMap::new(),
            seeded_at: String::new(),
        };
    }
    let file = replies_path(data_root);
    let raw = match fs::read_to_string(&file) {
        Ok(raw) => raw,
        Err(error) if is_enoent(&error) => {
            return ReplyRecord {
                version: 1,
                replies: HashMap::new(),
                seeded_at: String::new(),
            }
        }
        Err(error) => {
            warnings.push(format!(
                "[spv] warning: reply record: {}: {}",
                file,
                describe_io(&error, "open", &file)
            ));
            return ReplyRecord {
                version: 1,
                replies: HashMap::new(),
                seeded_at: String::new(),
            };
        }
    };
    if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
        if let Some(object) = parsed.as_object() {
            if let Some(replies) = object.get("replies").and_then(Value::as_object) {
                return ReplyRecord {
                    version: 1,
                    replies: replies
                        .iter()
                        .map(|(key, value)| (key.clone(), value.clone()))
                        .collect(),
                    seeded_at: text_value(object.get("seededAt")),
                };
            }
        }
    }
    warnings.push(format!(
        "[spv] warning: reply record: {} is not a reply record; treating it as empty",
        file
    ));
    ReplyRecord {
        version: 1,
        replies: HashMap::new(),
        seeded_at: String::new(),
    }
}

fn write_replies(data_root: &str, record: &ReplyRecord) -> Result<(), String> {
    let file = replies_path(data_root);
    if let Some(parent) = Path::new(&file).parent() {
        fs::create_dir_all(parent)
            .map_err(|error| describe_io(&error, "mkdir", &parent.to_string_lossy()))?;
    }
    let temporary = format!(
        "{}.tmp-{}-{}-{:016x}",
        file,
        std::process::id(),
        TEMP_COUNTER.fetch_add(1, Ordering::Relaxed),
        random_bits()
    );
    let payload = serde_json::json!({
        "version": 1,
        "replies": record.replies,
        "seededAt": record.seeded_at,
    });
    let body = format!(
        "{}\n",
        serde_json::to_string_pretty(&payload).map_err(|error| error.to_string())?
    );
    let mut handle = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o644)
        .open(&temporary)
        .map_err(|error| describe_io(&error, "open", &temporary))?;
    handle
        .write_all(body.as_bytes())
        .map_err(|error| describe_io(&error, "write", &temporary))?;
    fs::rename(&temporary, &file).map_err(|error| describe_io(&error, "rename", &temporary))
}

/// `text(value)`: trimmed string or empty.
fn text_value(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.trim().to_string(),
        _ => String::new(),
    }
}

fn reply_thread(message: &Value) -> String {
    let raw = match message.get("thread") {
        Some(value) if !value.is_null() => value,
        _ => match message.get("address") {
            Some(address) => address.get("thread").unwrap_or(&Value::Null),
            None => &Value::Null,
        },
    };
    text_value(Some(raw))
}

fn reply_at(message: &Value, now: &str) -> String {
    let at = text_value(message.get("at"));
    if at.is_empty() {
        now.to_string()
    } else {
        at
    }
}

/// Synthesized system notices (`end-…`, `ready-…`) reuse the reply kind but are not worker replies:
/// recording them would make `replyReached()` suppress a later real end/silent notice.
fn is_synthetic_notice(message: &Value) -> bool {
    let id = text_value(message.get("id"));
    id.starts_with(END_NOTICE_PREFIX) || id.starts_with(READY_NOTICE_PREFIX)
}

/// Record one delivered reply; returns whether the record was written.
fn record_reply(
    data_root: &str,
    message: &Value,
    now: &str,
    warnings: &mut Vec<String>,
) -> bool {
    if data_root.is_empty() {
        return false;
    }
    let ticket_id = text_value(message.get("ticketId"));
    if ticket_id.is_empty() {
        return false;
    }
    if is_synthetic_notice(message) {
        return false;
    }
    let at = reply_at(message, now);
    let Some(at_ms) = parse_iso_ms(&at) else {
        return false;
    };
    let mut record = read_replies(data_root, warnings);
    if let Some(previous) = record.replies.get(&ticket_id) {
        let previous_at = text_value(previous.get("at"));
        if let Some(previous_ms) = parse_iso_ms(&previous_at) {
            if previous_ms >= at_ms {
                return false;
            }
        }
    }
    let entry = serde_json::json!({
        "at": at,
        "thread": reply_thread(message),
        "kind": text_value(message.get("kind")),
    });
    record.replies.insert(ticket_id.clone(), entry);
    match write_replies(data_root, &record) {
        Ok(()) => true,
        Err(error) => {
            warnings.push(format!(
                "[spv] warning: reply record: could not record {}: {}",
                ticket_id, error
            ));
            false
        }
    }
}

/// Seed the reply record once from every queue's already-delivered (`outbox/read/`) results.
fn seed_replies(
    data_root: &str,
    targets: &[Target],
    now: &str,
    warnings: &mut Vec<String>,
) {
    if data_root.is_empty() {
        return;
    }
    let mut record = read_replies(data_root, warnings);
    if !record.seeded_at.trim().is_empty() {
        return;
    }
    for target in targets {
        let entries = match fs::read_dir(&target.dirs.read) {
            Ok(entries) => entries,
            Err(error) if is_enoent(&error) => continue,
            Err(error) => {
                warnings.push(format!(
                    "[spv] warning: reply record: seed from {}: {}",
                    target.root,
                    describe_io(&error, "scandir", &target.dirs.read)
                ));
                continue;
            }
        };
        let mut names: Vec<String> = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".json") && !name.starts_with('.') {
                names.push(name);
            }
        }
        names.sort();
        for name in names {
            let Some(message) = read_message(&util::join(&target.dirs.read, &name)) else {
                continue;
            };
            let ticket_id = text_value(message.get("ticketId"));
            if ticket_id.is_empty() {
                continue;
            }
            if !is_result_kind(&kind_of(&message)) {
                continue;
            }
            if is_synthetic_notice(&message) {
                continue;
            }
            let at = text_value(message.get("at"));
            let Some(at_ms) = parse_iso_ms(&at) else {
                continue;
            };
            if let Some(previous) = record.replies.get(&ticket_id) {
                let previous_at = text_value(previous.get("at"));
                if let Some(previous_ms) = parse_iso_ms(&previous_at) {
                    if previous_ms >= at_ms {
                        continue;
                    }
                }
            }
            let entry = serde_json::json!({
                "at": at,
                "thread": reply_thread(&message),
                "kind": text_value(message.get("kind")),
            });
            record.replies.insert(ticket_id, entry);
        }
    }
    record.seeded_at = now.to_string();
    if let Err(error) = write_replies(data_root, &record) {
        warnings.push(format!(
            "[spv] warning: reply record: could not write the seed: {}",
            error
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::os::unix::fs::PermissionsExt;

    struct RestoreDirMode {
        path: std::path::PathBuf,
        mode: u32,
    }

    impl Drop for RestoreDirMode {
        fn drop(&mut self) {
            let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(self.mode));
        }
    }

    static SANDBOX_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct Sandbox {
        root: String,
        dirs: QueueDirs,
        state_file: String,
        data_root: String,
    }

    impl Sandbox {
        fn new() -> Self {
            Self::named("spv")
        }

        fn named(name: &str) -> Self {
            let id = SANDBOX_COUNTER.fetch_add(1, Ordering::Relaxed);
            let base = std::env::temp_dir().join(format!(
                "wca-inject-test-{}-{}-{:016x}",
                std::process::id(),
                id,
                random_bits()
            ));
            let root = base.join(name);
            let root_text = root.to_string_lossy().into_owned();
            let dirs = queue::layout(&root_text);
            fs::create_dir_all(&dirs.outbox).unwrap();
            fs::create_dir_all(&dirs.read).unwrap();
            let data_root = base.join("data").to_string_lossy().into_owned();
            fs::create_dir_all(&data_root).unwrap();
            Self {
                root: root_text,
                dirs,
                state_file: base.join("state.json").to_string_lossy().into_owned(),
                data_root,
            }
        }

        fn queue(&self, stream: Option<&str>) -> Value {
            let mut value = json!({ "root": self.root, "project": "tools/demo" });
            if let Some(stream) = stream {
                value["stream"] = Value::String(stream.to_string());
            }
            value
        }

        fn write(&self, name: &str, message: Value) {
            fs::write(
                util::join(&self.dirs.outbox, name),
                serde_json::to_string(&message).unwrap(),
            )
            .unwrap();
        }

        fn mount(&self) -> Value {
            self.mount_with(&self.data_root, "2026-12-01T00:00:00.000Z")
        }

        fn mount_with(&self, data_root: &str, now: &str) -> Value {
            call(json!({
                "op": "mount",
                "sessionId": "session-test",
                "queues": [self.queue(None)],
                "dataRoot": data_root,
                "stateFile": self.state_file,
                "now": now,
            }))
        }

        fn take(&self, agent: bool) -> Value {
            call(json!({
                "op": "take",
                "sessionId": "session-test",
                "queues": [self.queue(None)],
                "agent": agent,
                "stateFile": self.state_file,
                "now": "2026-12-02T00:00:00.000Z",
            }))
        }

        fn take_with(&self, queues: Value, session: &str, agent: bool) -> Value {
            call(json!({
                "op": "take",
                "sessionId": session,
                "queues": queues,
                "agent": agent,
                "stateFile": self.state_file,
                "now": "2026-12-02T00:00:00.000Z",
            }))
        }

        fn mount_session(&self, queues: Value, session: &str, now: &str) -> Value {
            call(json!({
                "op": "mount",
                "sessionId": session,
                "queues": queues,
                "dataRoot": self.data_root,
                "stateFile": self.state_file,
                "now": now,
            }))
        }
    }

    impl Drop for Sandbox {
        fn drop(&mut self) {
            if let Some(parent) = Path::new(&self.state_file).parent() {
                let _ = fs::remove_dir_all(parent);
            }
        }
    }

    fn call(value: Value) -> Value {
        let request: InjectRequest = serde_json::from_value(value).expect("valid request");
        run(&request).expect("injector operation succeeds")
    }

    fn call_error(value: Value) -> InjectError {
        let request: InjectRequest = serde_json::from_value(value).expect("valid request");
        run(&request).expect_err("injector operation fails")
    }

    fn deliveries(response: &Value) -> Vec<Value> {
        response["deliveries"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    }

    fn warnings(response: &Value) -> Vec<String> {
        response["warnings"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .map(|item| item.as_str().unwrap_or("").to_string())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn reply(id: &str, ticket: &str, text: &str) -> Value {
        json!({
            "id": id,
            "kind": "reply",
            "thread": "main",
            "ticketId": ticket,
            "at": "2026-12-05T06:00:00.000Z",
            "text": text,
        })
    }

    fn report(id: &str, task: &str, text: &str, synthetic: bool) -> Value {
        json!({
            "id": id,
            "kind": "report",
            "thread": "main",
            "taskId": task,
            "at": "2026-12-05T06:00:00.000Z",
            "text": text,
            "synthetic": synthetic,
        })
    }

    fn default_settings() -> Value {
        json!({
            "templates": { "injection": { "text": INJECTION_DEFAULT } },
            "effective": {
                "injection.maxBodyChars": MAX_BODY_CHARS,
                "injection.intervalMs": INJECT_INTERVAL_MS,
            },
        })
    }

    #[test]
    fn formats_default_and_custom_templates() {
        let message = json!({
            "kind": "reply", "thread": "t1", "ticketId": "tk-1", "text": "hello"
        });
        let settings = InjectionSettings::from_value(Some(&default_settings()));
        assert_eq!(
            format_result(&message, None, &settings),
            "[spv] reply on thread \"t1\" (ticket tk-1):\nhello"
        );

        let custom = json!({
            "templates": { "injection": { "text": "CUSTOM {kind}|{thread}|{ticket}|{body}|{unknown}" } },
            "effective": { "injection.maxBodyChars": 100 },
        });
        let settings = InjectionSettings::from_value(Some(&custom));
        assert_eq!(
            format_result(&message, None, &settings),
            "CUSTOM reply|t1| (ticket tk-1)|hello|{unknown}"
        );
        // Empty templates and bad limits fall back to the defaults.
        let bad = json!({
            "templates": { "injection": { "text": "" } },
            "effective": { "injection.maxBodyChars": 0, "injection.intervalMs": 10 },
        });
        let settings = InjectionSettings::from_value(Some(&bad));
        assert_eq!(settings.template, INJECTION_DEFAULT);
        assert_eq!(settings.max_body_chars, MAX_BODY_CHARS);
        assert_eq!(settings.interval_ms, INJECT_INTERVAL_MS);
        assert_eq!(
            format_result(&message, None, &settings),
            "[spv] reply on thread \"t1\" (ticket tk-1):\nhello"
        );
    }

    #[test]
    fn formats_empty_truncated_question_and_synthetic_messages() {
        let settings = InjectionSettings::from_value(Some(&default_settings()));
        let empty = json!({ "kind": "notice", "thread": "t2", "text": "   " });
        assert!(format_result(&empty, None, &settings).ends_with("|(empty message)") == false);
        assert!(format_result(&empty, None, &settings).ends_with("\n(empty message)"));

        // Truncation counts Unicode code points and points at the full file path.
        let long = json!({ "kind": "reply", "thread": "t1", "text": "😀".repeat(12) });
        let small = InjectionSettings::from_value(Some(&json!({
            "effective": { "injection.maxBodyChars": 10 }
        })));
        let text = format_result(&long, Some("/tmp/read/x.json"), &small);
        assert!(text.contains(&"😀".repeat(10)));
        assert!(!text.contains(&"😀".repeat(11)));
        assert!(text.ends_with("[truncated after 10 characters; full message: /tmp/read/x.json]"));

        let question = json!({
            "kind": "question", "thread": "q", "body": "which branch?",
            "deadlineAt": "2026-01-01T11:00:00.000Z"
        });
        let rendered = format_result(&question, None, &settings);
        assert!(rendered.contains("which branch?"));
        assert!(rendered.contains("[question deadline: 2026-01-01T11:00:00.000Z]"));

        let synthetic = json!({
            "kind": "report", "thread": "main", "taskId": "t1",
            "text": "no answer", "synthetic": true
        });
        assert!(format_result(&synthetic, None, &settings).ends_with("[synthetic: true]"));
        // `text` wins over `body`; ticketId is only shown when truthy (0/'' are not).
        let zero = json!({ "kind": "reply", "thread": "x", "ticketId": 0, "body": "b" });
        let rendered = format_result(&zero, None, &settings);
        assert!(!rendered.contains("ticket"));
        assert!(rendered.ends_with("\nb"));
    }

    #[test]
    fn claims_a_new_message_once_and_writes_the_reply() {
        let sb = Sandbox::new();
        sb.mount();
        sb.write("a.json", reply("r1", "tk-1", "hello"));
        let response = sb.take(true);
        assert!(warnings(&response).is_empty(), "{:?}", warnings(&response));
        let items = deliveries(&response);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["messageId"], "r1");
        assert_eq!(items[0]["channel"], "worker-result");
        assert_eq!(items[0]["thread"], "main");
        assert_eq!(items[0]["ticketId"], "tk-1");
        assert_eq!(items[0]["kind"], "reply");
        assert_eq!(items[0]["project"], "tools/demo");
        assert_eq!(items[0]["text"], "[spv] reply on thread \"main\" (ticket tk-1):\nhello");
        assert_eq!(
            items[0]["readFile"],
            util::join(&sb.dirs.read, "a.json")
        );
        assert!(Path::new(&util::join(&sb.dirs.read, "a.json")).exists());
        assert!(!Path::new(&util::join(&sb.dirs.outbox, "a.json")).exists());

        let again = sb.take(true);
        assert!(deliveries(&again).is_empty(), "claimed message is not replayed");
    }

    #[test]
    fn baseline_results_are_archived_and_never_replayed() {
        let sb = Sandbox::new();
        sb.write("old-reply.json", reply("old", "tk-old", "old result"));
        sb.write("old-ack.json", json!({ "id": "ack", "kind": "acknowledgement", "thread": "main" }));
        sb.mount();
        sb.write("new.json", reply("new", "tk-new", "new result"));

        let response = sb.take(true);
        let items = deliveries(&response);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["messageId"], "new");
        assert!(warnings(&response)
            .iter()
            .any(|line| line.contains("archived 1 non-deliverable")));
        assert!(Path::new(&util::join(&sb.dirs.outbox, "acknowledged/old-ack.json")).exists());
        assert!(Path::new(&util::join(&sb.dirs.read, "superseded/old-reply.json")).exists());
        assert!(!Path::new(&util::join(&sb.dirs.outbox, "old-reply.json")).exists());
        let meta = fs::read_to_string(util::join(
            &sb.dirs.read,
            "superseded/meta/old-reply.json.meta.json",
        ))
        .unwrap();
        let meta: Value = serde_json::from_str(&meta).unwrap();
        assert_eq!(meta["file"], "old-reply.json");
        assert_eq!(meta["by"], "spv injector");
        assert_eq!(meta["reason"], BASELINE_REASON);
        assert!(meta["at"].as_str().unwrap().ends_with('Z'));

        // A second tick does not warn or archive again.
        let again = sb.take(true);
        assert!(deliveries(&again).is_empty());
        assert!(warnings(&again).is_empty(), "{:?}", warnings(&again));
    }

    #[test]
    fn baseline_synthetic_report_is_still_delivered_after_one_deferred_tick() {
        let sb = Sandbox::new();
        sb.write("old-synthetic.json", report("old-s", "task-1", "no answer", true));
        sb.mount();

        let first = sb.take(true);
        assert!(deliveries(&first).is_empty(), "a synthetic report waits one tick");
        assert!(Path::new(&util::join(&sb.dirs.outbox, "old-synthetic.json")).exists());

        let second = sb.take(true);
        let items = deliveries(&second);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["messageId"], "old-s");
        assert!(items[0]["text"].as_str().unwrap().ends_with("[synthetic: true]"));
        assert!(Path::new(&util::join(&sb.dirs.read, "old-synthetic.json")).exists());
    }

    #[test]
    fn no_agent_does_not_consume_and_warns_once() {
        let sb = Sandbox::new();
        sb.mount();
        sb.write("a.json", reply("r1", "tk-1", "hello"));

        let first = sb.take(false);
        assert!(deliveries(&first).is_empty());
        assert_eq!(
            warnings(&first),
            vec!["[spv] 本会话还没有会话句柄，结果暂不投递"]
        );
        assert!(Path::new(&util::join(&sb.dirs.outbox, "a.json")).exists());

        let second = sb.take(false);
        assert!(deliveries(&second).is_empty());
        assert!(warnings(&second).is_empty(), "the missing-agent notice is once");

        let third = sb.take(true);
        assert_eq!(deliveries(&third).len(), 1);
        assert!(warnings(&third).is_empty());
    }

    #[test]
    fn no_agent_with_an_empty_outbox_does_not_warn() {
        let sb = Sandbox::new();
        sb.mount();
        let response = sb.take(false);
        assert!(deliveries(&response).is_empty());
        assert!(warnings(&response).is_empty());
    }

    #[test]
    fn acknowledgements_are_archived_without_an_agent_and_unknown_kinds_stay() {
        let sb = Sandbox::new();
        sb.mount();
        sb.write("ack.json", json!({ "id": "a", "kind": "acknowledgement", "thread": "main" }));
        sb.write("curious.json", json!({ "id": "u", "kind": "mystery", "thread": "main" }));

        let response = sb.take(false);
        assert!(deliveries(&response).is_empty());
        assert!(warnings(&response)
            .iter()
            .any(|line| line.contains("archived 1 non-deliverable")));
        assert!(Path::new(&util::join(&sb.dirs.outbox, "acknowledged/ack.json")).exists());
        assert!(!Path::new(&util::join(&sb.dirs.outbox, "ack.json")).exists());
        assert!(Path::new(&util::join(&sb.dirs.outbox, "curious.json")).exists());
    }

    #[test]
    fn synthetic_and_real_report_in_one_batch_inject_only_the_real_one() {
        let sb = Sandbox::new();
        sb.mount();
        sb.write("s.json", report("s", "task-1", "no answer", true));
        sb.write("r.json", report("r", "task-1", "real answer", false));

        let response = sb.take(true);
        let items = deliveries(&response);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["messageId"], "r");
        assert_eq!(items[0]["text"], "[spv] report on thread \"main\":\nreal answer");
        assert!(Path::new(&util::join(&sb.dirs.read, "s.json")).exists());
        assert!(Path::new(&util::join(&sb.dirs.read, "r.json")).exists());
    }

    #[test]
    fn a_lone_synthetic_report_is_deferred_one_tick_then_injected() {
        let sb = Sandbox::new();
        sb.mount();
        sb.write("s.json", report("s", "task-1", "no answer", true));

        let first = sb.take(true);
        assert!(deliveries(&first).is_empty());
        assert!(Path::new(&util::join(&sb.dirs.outbox, "s.json")).exists());

        let second = sb.take(true);
        let items = deliveries(&second);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["messageId"], "s");
        assert!(items[0]["text"].as_str().unwrap().contains("no answer"));
        assert!(items[0]["text"].as_str().unwrap().ends_with("[synthetic: true]"));
    }

    #[test]
    fn a_real_report_on_the_next_tick_wins_over_the_deferred_synthetic() {
        let sb = Sandbox::new();
        sb.mount();
        sb.write("s.json", report("s", "task-1", "synthetic", true));
        let first = sb.take(true);
        assert!(deliveries(&first).is_empty());

        sb.write("r.json", report("r", "task-1", "real", false));
        let second = sb.take(true);
        let items = deliveries(&second);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["messageId"], "r");
        assert!(Path::new(&util::join(&sb.dirs.read, "s.json")).exists());
        assert!(Path::new(&util::join(&sb.dirs.read, "r.json")).exists());
    }

    #[test]
    fn two_real_reports_for_one_task_in_one_batch_inject_only_the_oldest() {
        let sb = Sandbox::new();
        sb.mount();
        sb.write("one.json", report("one", "task-1", "first", false));
        sb.write("two.json", report("two", "task-1", "second", false));

        let response = sb.take(true);
        let items = deliveries(&response);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["messageId"], "one");
        assert!(Path::new(&util::join(&sb.dirs.read, "one.json")).exists());
        assert!(Path::new(&util::join(&sb.dirs.read, "two.json")).exists());
    }

    #[test]
    fn a_baseline_real_report_does_not_suppress_a_later_synthetic_one() {
        let sb = Sandbox::new();
        sb.write("old-real.json", report("old-real", "task-1", "old real", false));
        sb.mount();
        sb.write("new-synthetic.json", report("new-s", "task-1", "no answer", true));

        let first = sb.take(true);
        assert!(deliveries(&first).is_empty(), "new synthetic waits one tick");
        assert!(Path::new(&util::join(&sb.dirs.read, "superseded/old-real.json")).exists());

        let second = sb.take(true);
        let items = deliveries(&second);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["messageId"], "new-s");
    }

    #[test]
    fn duplicate_delivery_of_a_filename_is_consumed_but_not_injected_again() {
        let sb = Sandbox::new();
        sb.mount();
        sb.write("same.json", reply("r1", "tk-1", "first"));
        assert_eq!(deliveries(&sb.take(true)).len(), 1);

        sb.write("same.json", reply("r1", "tk-1", "resent"));
        sb.write("next.json", reply("r2", "tk-2", "next"));
        let response = sb.take(true);
        let items = deliveries(&response);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["messageId"], "r2");
        assert!(!Path::new(&util::join(&sb.dirs.outbox, "same.json")).exists());
        assert!(Path::new(&util::join(&sb.dirs.read, "same.json")).exists());
    }

    #[test]
    fn a_consume_failure_warns_and_does_not_starve_later_messages() {
        let sb = Sandbox::new();
        sb.mount();
        sb.write("bad.json", reply("bad", "tk-1", "bad"));
        sb.write("good.json", reply("good", "tk-2", "good"));
        // Renaming onto a directory fails, simulating an unreadable/unwritable destination.
        fs::create_dir_all(util::join(&sb.dirs.read, "bad.json")).unwrap();

        let response = sb.take(true);
        let warnings = warnings(&response);
        assert!(
            warnings
                .iter()
                .any(|line| line.contains("could not consume bad.json")),
            "{:?}",
            warnings
        );
        let items = deliveries(&response);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["messageId"], "good");
        assert!(Path::new(&util::join(&sb.dirs.outbox, "bad.json")).exists());
    }

    #[test]
    fn a_failed_injection_is_requeued_and_delivered_next_tick() {
        let sb = Sandbox::new();
        sb.mount();
        sb.write("a.json", reply("r1", "tk-1", "hello"));
        let first = sb.take(true);
        assert_eq!(deliveries(&first).len(), 1);
        let file = util::join(&sb.dirs.outbox, "a.json");
        let read_file = util::join(&sb.dirs.read, "a.json");
        let requeued = call(json!({
            "op": "requeue", "file": file, "readFile": read_file,
        }));
        assert_eq!(requeued["requeued"], true);
        assert!(Path::new(&file).exists());
        assert!(!Path::new(&read_file).exists());

        let second = sb.take(true);
        let items = deliveries(&second);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["messageId"], "r1");
    }

    #[test]
    fn requeue_never_overwrites_a_resent_copy() {
        let sb = Sandbox::new();
        sb.mount();
        sb.write("a.json", reply("r1", "tk-1", "hello"));
        let first = sb.take(true);
        assert_eq!(deliveries(&first).len(), 1);
        let file = util::join(&sb.dirs.outbox, "a.json");
        let read_file = util::join(&sb.dirs.read, "a.json");
        sb.write("a.json", reply("r1", "tk-1", "resent"));
        let response = call(json!({
            "op": "requeue", "file": file, "readFile": read_file,
        }));
        assert_eq!(response["requeued"], false);
        assert!(Path::new(&file).exists());
        assert!(Path::new(&read_file).exists());
        let text = fs::read_to_string(&file).unwrap();
        assert!(text.contains("resent"));
    }

    #[test]
    fn two_readers_with_separate_sessions_claim_a_message_only_once() {
        let sb = Sandbox::new();
        let queue = json!([sb.queue(None)]);
        sb.mount_session(queue.clone(), "session-a", "2026-12-01T00:00:00.000Z");
        let state_a = sb.state_file.clone();
        let state_b = Path::new(&sb.state_file)
            .with_file_name("state-b.json")
            .to_string_lossy()
            .into_owned();
        call(json!({
            "op": "mount",
            "sessionId": "session-b",
            "queues": queue,
            "stateFile": state_b,
            "now": "2026-12-01T00:00:00.000Z",
        }));
        sb.write("a.json", reply("r1", "tk-1", "hello"));

        let first = sb.take_with(queue.clone(), "session-a", true);
        assert_eq!(deliveries(&first).len(), 1);
        // session-b's state lives at a different path; use it explicitly for its take.
        let second = call(json!({
            "op": "take",
            "sessionId": "session-b",
            "queues": queue,
            "agent": true,
            "stateFile": state_b,
            "now": "2026-12-02T00:00:00.000Z",
        }));
        assert!(deliveries(&second).is_empty(), "the first reader owns the claim");
        let _ = state_a;
    }

    #[test]
    fn two_roots_with_the_same_filename_and_thread_both_deliver_in_order() {
        let sb_a = Sandbox::new();
        let sb_b = Sandbox::new();
        let queue_a = json!([sb_a.queue(None)]);
        let queue_b = json!([sb_b.queue(None)]);
        let state_a = sb_a.state_file.clone();
        let state_b = sb_b.state_file.clone();
        let combined = json!([sb_a.queue(None), sb_b.queue(None)]);
        call(json!({
            "op": "mount", "sessionId": "s", "queues": combined, "stateFile": state_a,
            "now": "2026-12-01T00:00:00.000Z",
        }));
        sb_a.write("same.json", reply("a1", "tk-a", "alpha"));
        sb_b.write("same.json", reply("b1", "tk-b", "beta"));
        let response = call(json!({
            "op": "take", "sessionId": "s", "queues": combined, "agent": true,
            "stateFile": state_a, "now": "2026-12-02T00:00:00.000Z",
        }));
        let items = deliveries(&response);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["messageId"], "a1");
        assert_eq!(items[1]["messageId"], "b1");
    }

    #[test]
    fn channels_name_worker_and_subspv_lines() {
        let worker = Sandbox::new();
        worker.mount();
        worker.write("r.json", reply("w", "tk-w", "worker"));
        let response = worker.take(true);
        assert_eq!(deliveries(&response)[0]["channel"], "worker-result");

        let subspv = Sandbox::named("subspv");
        subspv.mount();
        subspv.write(
            "report.json",
            report("s", "task-1", "subspv report", false),
        );
        subspv.write(
            "question.json",
            json!({
                "id": "q", "kind": "question", "thread": "main",
                "body": "which branch?", "deadlineAt": "2026-01-01T11:00:00.000Z",
            }),
        );
        subspv.write(
            "reply.json",
            reply("r", "tk-r", "subspv reply"),
        );
        let response = subspv.take(true);
        let items = deliveries(&response);
        assert_eq!(items.len(), 3);
        let by_id = |id: &str| {
            items
                .iter()
                .find(|item| item["messageId"] == id)
                .expect("message delivered")
        };
        assert_eq!(by_id("s")["channel"], "subspv-report");
        assert_eq!(by_id("q")["channel"], "subspv-question");
        assert_eq!(by_id("r")["channel"], "subspv-result");
        assert!(by_id("s")["summary"].as_str().unwrap().contains("subspv-report"));
    }

    #[test]
    fn settings_template_and_body_limit_apply_without_a_restart() {
        let sb = Sandbox::new();
        sb.mount();
        sb.write("r1.json", reply("r1", "tk-1", &"y".repeat(140)));
        let response = call(json!({
            "op": "take",
            "sessionId": "session-test",
            "queues": [sb.queue(None)],
            "agent": true,
            "stateFile": sb.state_file,
            "settings": {
                "templates": { "injection": { "text": "TICK {kind}/{thread}: {body}" } },
                "effective": { "injection.maxBodyChars": 100 },
            },
        }));
        let items = deliveries(&response);
        assert_eq!(items.len(), 1);
        let text = items[0]["text"].as_str().unwrap();
        assert!(text.starts_with("TICK reply/main: "));
        assert!(text.contains("[truncated after 100 characters; full message: "));

        sb.write("r2.json", reply("r2", "tk-2", "second"));
        let response = call(json!({
            "op": "take",
            "sessionId": "session-test",
            "queues": [sb.queue(None)],
            "agent": true,
            "stateFile": sb.state_file,
            "settings": {
                "templates": { "injection": { "text": "NEW {kind}/{thread}: {body}" } },
            },
        }));
        assert_eq!(deliveries(&response)[0]["text"], "NEW reply/main: second");
    }

    #[test]
    fn delivered_records_the_latest_reply_per_ticket_and_ignores_end_notices() {
        let sb = Sandbox::new();
        let record = json!({
            "op": "delivered",
            "dataRoot": sb.data_root,
            "now": "2026-12-05T07:00:00.000Z",
            "message": {
                "id": "r1", "ticketId": "tk-1", "thread": "t1", "kind": "reply",
                "at": "2026-12-05T06:00:00.000Z",
            },
        });
        let response = call(record.clone());
        assert_eq!(response["recorded"], true);
        let path = replies_path(&sb.data_root);
        let stored: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(stored["replies"]["tk-1"]["at"], "2026-12-05T06:00:00.000Z");
        assert_eq!(stored["replies"]["tk-1"]["thread"], "t1");
        assert_eq!(stored["replies"]["tk-1"]["kind"], "reply");

        // Older message does not overwrite the newer record.
        let older = json!({
            "op": "delivered",
            "dataRoot": sb.data_root,
            "now": "2026-12-05T07:00:00.000Z",
            "message": {
                "id": "r0", "ticketId": "tk-1", "thread": "t0", "kind": "reply",
                "at": "2026-12-05T05:00:00.000Z",
            },
        });
        call(older);
        let stored: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(stored["replies"]["tk-1"]["thread"], "t1");

        // End and ready notices, blank tickets and unparseable times are not recorded.
        for message in [
            json!({ "id": "end-1", "ticketId": "tk-end", "kind": "reply", "at": "2026-12-05T06:00:00.000Z" }),
            json!({ "id": "ready-1", "ticketId": "tk-ready", "kind": "reply", "at": "2026-12-05T06:00:00.000Z" }),
            json!({ "id": "x", "ticketId": "   ", "kind": "reply", "at": "2026-12-05T06:00:00.000Z" }),
            json!({ "id": "x", "ticketId": "tk-bad", "kind": "reply", "at": "not-a-date" }),
        ] {
            call(json!({
                "op": "delivered", "dataRoot": sb.data_root, "message": message,
                "now": "2026-12-05T07:00:00.000Z",
            }));
        }
        let stored: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert!(stored["replies"].get("tk-end").is_none());
        assert!(stored["replies"].get("tk-ready").is_none());
        assert!(stored["replies"].get("tk-bad").is_none());
    }

    #[test]
    fn mount_seeds_the_reply_record_once_from_delivered_results() {
        let sb = Sandbox::new();
        sb.write("old.json", reply("old", "tk-old", "old")); // outbox, not delivered
        fs::write(
            util::join(&sb.dirs.read, "pre.json"),
            serde_json::to_string(&json!({
                "id": "pre", "kind": "reply", "thread": "t-pre", "ticketId": "tk-seed",
                "at": "2026-12-01T00:00:00.000Z", "text": "seed",
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            util::join(&sb.dirs.read, "ack.json"),
            serde_json::to_string(&json!({
                "id": "ack", "kind": "acknowledgement", "thread": "main",
                "ticketId": "tk-ack", "at": "2026-12-01T00:00:00.000Z",
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            util::join(&sb.dirs.read, "ready.json"),
            serde_json::to_string(&json!({
                "id": "ready-x", "kind": "reply", "thread": "t-ready",
                "ticketId": "tk-ready", "at": "2026-12-01T00:00:00.000Z", "text": "ready",
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            util::join(&sb.dirs.read, "end.json"),
            serde_json::to_string(&json!({
                "id": "end-x", "kind": "reply", "thread": "t-end",
                "ticketId": "tk-ended", "at": "2026-12-01T00:00:00.000Z", "text": "end",
            }))
            .unwrap(),
        )
        .unwrap();
        let response = sb.mount_with(&sb.data_root, "2026-12-02T00:00:00.000Z");
        assert!(warnings(&response).is_empty(), "{:?}", warnings(&response));
        let path = replies_path(&sb.data_root);
        let stored: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(stored["seededAt"], "2026-12-02T00:00:00.000Z");
        assert_eq!(stored["replies"]["tk-seed"]["at"], "2026-12-01T00:00:00.000Z");
        assert!(stored["replies"].get("tk-ack").is_none());
        assert!(stored["replies"].get("tk-ready").is_none());
        assert!(stored["replies"].get("tk-ended").is_none());

        // A second mount with an already-seeded record does not absorb newer delivered files.
        fs::write(
            util::join(&sb.dirs.read, "late.json"),
            serde_json::to_string(&json!({
                "id": "late", "kind": "reply", "thread": "t-late", "ticketId": "tk-late",
                "at": "2026-12-03T00:00:00.000Z", "text": "late",
            }))
            .unwrap(),
        )
        .unwrap();
        sb.mount_with(&sb.data_root, "2026-12-04T00:00:00.000Z");
        let stored: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(stored["seededAt"], "2026-12-02T00:00:00.000Z");
        assert!(stored["replies"].get("tk-late").is_none());
    }

    #[test]
    fn remember_deferred_key_bounds_the_set() {
        let mut state = SessionState::fresh("s");
        for index in 0..DEFERRED_REPORT_KEYS_MAX + 5 {
            state.remember_deferred(&format!("root\0task-{index}"));
        }
        assert_eq!(state.deferred.len(), DEFERRED_REPORT_KEYS_MAX);
        assert!(!state.deferred.iter().any(|key| key == "root\0task-0"));
        assert!(state
            .deferred
            .iter()
            .any(|key| key == &format!("root\0task-{}", DEFERRED_REPORT_KEYS_MAX + 4)));
    }

    #[test]
    fn missing_or_corrupt_state_never_baselines_or_archives_outbox_messages() {
        let missing = Sandbox::new();
        missing.mount();
        fs::remove_file(&missing.state_file).unwrap();
        missing.write("new1.json", reply("new1", "tk-new", "arrived after state vanished"));
        let outbox_file = util::join(&missing.dirs.outbox, "new1.json");
        let before = fs::read_to_string(&outbox_file).unwrap();
        let response = missing.take(true);
        assert!(deliveries(&response).is_empty());
        assert!(
            warnings(&response)
                .iter()
                .any(|line| line.contains("state is missing or unreadable")),
            "warns: {:?}",
            warnings(&response)
        );
        assert_eq!(fs::read_to_string(&outbox_file).unwrap(), before);
        assert!(!Path::new(&util::join(&missing.dirs.read, "new1.json")).exists());
        assert!(!Path::new(&util::join(&missing.dirs.read, "superseded/new1.json")).exists());
        // The next tick is parked as well instead of inventing a baseline.
        let again = missing.take(true);
        assert!(deliveries(&again).is_empty());
        assert!(Path::new(&outbox_file).exists());

        let corrupt = Sandbox::new();
        corrupt.mount();
        fs::write(&corrupt.state_file, "{ not json").unwrap();
        corrupt.write("new1.json", reply("new1", "tk-new", "after corruption"));
        let outbox_file = util::join(&corrupt.dirs.outbox, "new1.json");
        let response = corrupt.take(true);
        assert!(deliveries(&response).is_empty());
        assert!(
            warnings(&response)
                .iter()
                .any(|line| line.contains("state is missing or unreadable")),
            "warns: {:?}",
            warnings(&response)
        );
        assert!(Path::new(&outbox_file).exists());
        assert!(!Path::new(&util::join(&corrupt.dirs.read, "new1.json")).exists());
    }

    #[test]
    fn a_new_queue_after_mount_still_gets_its_baseline_on_take() {
        let sb = Sandbox::new();
        sb.mount();
        let second = Sandbox::named("subspv");
        let second_queue = second.queue(Some("subspv"));
        let queues = json!([sb.queue(None), second_queue]);
        second.write("old.json", reply("old", "tk-old", "already there"));
        let response = sb.take_with(queues.clone(), "session-test", true);
        assert!(deliveries(&response).is_empty());
        assert!(Path::new(&util::join(&second.dirs.read, "superseded/old.json")).exists());
        second.write("fresh.json", reply("fresh", "tk-fresh", "after baseline"));
        let response = sb.take_with(queues, "session-test", true);
        assert_eq!(deliveries(&response).len(), 1);
        assert_eq!(deliveries(&response)[0]["messageId"], "fresh");
    }

    #[test]
    fn historic_timestamps_with_offsets_or_spaces_compare_as_instants() {
        let utc = parse_iso_ms("2026-12-05T06:00:00Z");
        assert!(utc.is_some());
        assert_eq!(parse_iso_ms("2026-12-05T14:00:00+08:00"), utc);
        assert_eq!(parse_iso_ms("2026-12-05T01:00:00-05:00"), utc);
        assert_eq!(parse_iso_ms("2026-12-05 06:00:00"), utc);
        assert_eq!(parse_iso_ms("2026-12-05T06:00:00"), utc);
        assert_eq!(
            parse_iso_ms("2026-12-05"),
            parse_iso_ms("2026-12-05T00:00:00Z")
        );
        assert_eq!(
            parse_iso_ms("2026-12-05T06:00:00.123456Z"),
            parse_iso_ms("2026-12-05T06:00:00.123Z")
        );
        assert!(parse_iso_ms("not a time").is_none());
        assert!(parse_iso_ms("2026-13-05T06:00:00Z").is_none());
    }

    #[test]
    fn a_state_without_the_mounted_marker_is_refused() {
        let sb = Sandbox::new();
        sb.mount();
        sb.write("new1.json", reply("new1", "tk-new", "after mount marker vanished"));
        let mut stored: Value =
            serde_json::from_str(&fs::read_to_string(&sb.state_file).unwrap()).unwrap();
        stored.as_object_mut().unwrap().remove("mounted");
        fs::write(&sb.state_file, serde_json::to_string(&stored).unwrap()).unwrap();
        let response = sb.take(true);
        assert!(deliveries(&response).is_empty());
        assert!(
            warnings(&response)
                .iter()
                .any(|line| line.contains("was not written by mount")),
            "warns: {:?}",
            warnings(&response)
        );
        assert!(Path::new(&util::join(&sb.dirs.outbox, "new1.json")).exists());
        assert!(!Path::new(&util::join(&sb.dirs.read, "new1.json")).exists());
    }

    #[test]
    fn a_state_from_another_session_is_refused() {
        let sb = Sandbox::new();
        sb.mount();
        sb.write("new1.json", reply("new1", "tk-new", "other session's result"));
        let mut stored: Value =
            serde_json::from_str(&fs::read_to_string(&sb.state_file).unwrap()).unwrap();
        stored["session_id"] = json!("another-session");
        fs::write(&sb.state_file, serde_json::to_string(&stored).unwrap()).unwrap();
        let response = sb.take(true);
        assert!(deliveries(&response).is_empty());
        assert!(
            warnings(&response)
                .iter()
                .any(|line| line.contains("belongs to another session")),
            "warns: {:?}",
            warnings(&response)
        );
        assert!(Path::new(&util::join(&sb.dirs.outbox, "new1.json")).exists());
        assert!(!Path::new(&util::join(&sb.dirs.read, "new1.json")).exists());
    }

    #[test]
    fn take_before_mount_is_refused_and_keeps_the_outbox() {
        let sb = Sandbox::new();
        sb.write("new1.json", reply("new1", "tk-new", "never mounted"));
        let response = sb.take(true);
        assert!(deliveries(&response).is_empty());
        let lines = warnings(&response);
        assert!(
            lines
                .iter()
                .any(|line| line.contains("state is missing or unreadable")),
            "warns: {:?}",
            lines
        );
        assert!(
            lines.iter().any(|line| line.contains("no such file")),
            "warns: {:?}",
            lines
        );
        assert!(Path::new(&util::join(&sb.dirs.outbox, "new1.json")).exists());
        assert!(!Path::new(&util::join(&sb.dirs.read, "new1.json")).exists());
    }

    #[test]
    fn a_missing_state_recovers_from_the_mount_baseline_without_archiving_fresh_results() {
        let sb = Sandbox::new();
        sb.write("old.json", reply("old", "tk-old", "present at mount"));
        let mount = sb.mount();
        let baselines = mount["baselines"].clone();
        assert!(baselines.is_object());
        fs::remove_file(&sb.state_file).unwrap();
        sb.write("new1.json", reply("new1", "tk-new", "arrived after state vanished"));
        let response = call(json!({
            "op": "take",
            "sessionId": "session-test",
            "queues": [sb.queue(None)],
            "agent": true,
            "stateFile": sb.state_file,
            "baselines": baselines,
            "now": "2026-12-02T00:00:00.000Z",
        }));
        let items = deliveries(&response);
        assert_eq!(items.len(), 1, "{:?}", warnings(&response));
        assert_eq!(items[0]["messageId"], "new1");
        assert!(Path::new(&util::join(&sb.dirs.read, "superseded/old.json")).exists());
        assert!(Path::new(&sb.state_file).exists());
    }

    #[test]
    fn mount_keeps_its_baseline_when_the_state_cannot_be_written_and_recovers_later() {
        let sb = Sandbox::new();
        sb.write("old.json", reply("old", "tk-old", "present at mount"));
        let readonly_dir = Path::new(&sb.state_file)
            .parent()
            .unwrap()
            .join("readonly-state");
        fs::create_dir_all(&readonly_dir).unwrap();
        let _restore = RestoreDirMode {
            path: readonly_dir.clone(),
            mode: 0o755,
        };
        fs::set_permissions(&readonly_dir, fs::Permissions::from_mode(0o555)).unwrap();
        let blocked_state = readonly_dir.join("state.json").to_string_lossy().into_owned();
        let mount = call(json!({
            "op": "mount",
            "sessionId": "session-test",
            "queues": [sb.queue(None)],
            "dataRoot": sb.data_root,
            "stateFile": blocked_state,
            "now": "2026-12-01T00:00:00.000Z",
        }));
        assert_eq!(mount["persisted"], false);
        assert!(
            warnings(&mount)
                .iter()
                .any(|line| line.contains("could not write its state")),
            "warns: {:?}",
            warnings(&mount)
        );
        let baselines = mount["baselines"].clone();
        assert!(baselines.is_object());
        assert!(!Path::new(&blocked_state).exists());
        sb.write("after.json", reply("after", "tk-after", "arrived while state was unwritable"));
        let parked = call(json!({
            "op": "take",
            "sessionId": "session-test",
            "queues": [sb.queue(None)],
            "agent": true,
            "stateFile": blocked_state,
            "baselines": baselines,
            "now": "2026-12-02T00:00:00.000Z",
        }));
        assert!(deliveries(&parked).is_empty());
        assert!(
            warnings(&parked)
                .iter()
                .any(|line| line.contains("could not write its state")),
            "warns: {:?}",
            warnings(&parked)
        );
        for name in ["old.json", "after.json"] {
            assert!(Path::new(&util::join(&sb.dirs.outbox, name)).exists());
            assert!(!Path::new(&util::join(&sb.dirs.read, name)).exists());
        }

        fs::set_permissions(&readonly_dir, fs::Permissions::from_mode(0o755)).unwrap();
        let recovered = call(json!({
            "op": "take",
            "sessionId": "session-test",
            "queues": [sb.queue(None)],
            "agent": true,
            "stateFile": blocked_state,
            "baselines": baselines,
            "now": "2026-12-02T00:00:01.000Z",
        }));
        let items = deliveries(&recovered);
        assert_eq!(items.len(), 1, "{:?}", warnings(&recovered));
        assert_eq!(items[0]["messageId"], "after");
        assert!(Path::new(&blocked_state).exists());
        assert!(Path::new(&util::join(&sb.dirs.read, "superseded/old.json")).exists());
    }

    #[test]
    fn summary_truncates_at_utf16_surrogate_boundaries() {
        let target = Target {
            project: None,
            root: "/queue".to_string(),
            dirs: InjectDirs {
                root: "/queue".to_string(),
                outbox: "/queue/outbox".to_string(),
                read: "/queue/read".to_string(),
            },
            stream: "worker".to_string(),
        };
        let prefix = "worker-result: report on thread \"";
        let prefix_units = prefix.encode_utf16().count();

        // Exactly 120 UTF-16 units is kept verbatim (the closing quote adds one unit besides the thread).
        let exact_thread = "a".repeat(SUMMARY_MAX_CHARS - prefix_units - 1);
        let exact = summary_for("worker-result", "report", &exact_thread, None, &target);
        assert_eq!(exact.encode_utf16().count(), SUMMARY_MAX_CHARS);
        assert!(!exact.ends_with('…'));

        // A surrogate pair that fits before the ellipsis is kept whole.
        let fits_thread = format!(
            "{}😀bbbb",
            "a".repeat(117 - prefix_units)
        );
        let fits = summary_for("worker-result", "report", &fits_thread, None, &target);
        assert_eq!(fits.encode_utf16().count(), SUMMARY_MAX_CHARS);
        assert!(fits.ends_with("😀…"), "{:?}", fits);

        // A surrogate pair that would cross the boundary is replaced by the ellipsis, never split.
        let straddle_thread = format!(
            "{}😀bbbb",
            "a".repeat(118 - prefix_units)
        );
        let straddle = summary_for("worker-result", "report", &straddle_thread, None, &target);
        assert!(!straddle.contains('😀'), "{:?}", straddle);
        assert!(straddle.ends_with("a…"), "{:?}", straddle);
        assert!(straddle.encode_utf16().count() <= SUMMARY_MAX_CHARS);
    }

    #[test]
    fn stop_removes_the_session_state_and_bad_requests_fail_cleanly() {
        let sb = Sandbox::new();
        sb.mount();
        assert!(Path::new(&sb.state_file).exists());
        call(json!({
            "op": "stop", "sessionId": "session-test", "stateFile": sb.state_file,
        }));
        assert!(!Path::new(&sb.state_file).exists());

        let error = call_error(json!({
            "op": "take", "sessionId": "s", "queues": [{}], "agent": true,
        }));
        assert_eq!(error.code, "invalid_request");
    }

    #[test]
    fn a_malformed_message_file_is_skipped_without_failing_the_tick() {
        let sb = Sandbox::new();
        sb.mount();
        fs::write(util::join(&sb.dirs.outbox, "broken.json"), "{ not json").unwrap();
        sb.write("ok.json", reply("ok", "tk-ok", "fine"));
        let response = sb.take(true);
        let items = deliveries(&response);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["messageId"], "ok");
        assert!(Path::new(&util::join(&sb.dirs.outbox, "broken.json")).exists());
    }
}
