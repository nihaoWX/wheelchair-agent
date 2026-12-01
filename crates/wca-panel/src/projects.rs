//! Read-only projects page: SPV projects -> workers -> their deployments.
//!
//! The source of truth is the two JSON registries the dsh plugin already
//! maintains. Liveness mirrors the old panel's `probeDeployment()`: three
//! concurrent GETs per deployment (`state`, `overview`, `tickets`), so one
//! stopped deployment becomes a readable `unavailable` row instead of a 500
//! or a serial 3x timeout.

use std::collections::BTreeMap;
use std::env;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::copy::Lang;
use crate::store::read_capped;

const PROBE_TIMEOUT: Duration = Duration::from_millis(800);
const SPV_PROBE_TIMEOUT: Duration = Duration::from_millis(800);
const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TicketView {
    pub id: String,
    pub title: String,
    pub stage: String,
    pub action: Option<String>,
}

#[derive(Clone, Debug)]
pub struct WorkerView {
    pub project: String,
    pub path: String,
    pub port: Option<u16>,
    pub queued: Option<i64>,
    pub workers: Option<i64>,
    pub running_tickets: Vec<TicketView>,
    pub setup_problem: Option<String>,
    pub state: &'static str,
    pub reason: Option<String>,
    pub deployment_url: Option<String>,
}

#[derive(Clone, Debug)]
pub struct ProjectView {
    pub root: String,
    pub exists: bool,
    pub workers: Vec<WorkerView>,
}

#[derive(Clone, Debug)]
pub struct SpvView {
    pub surface: String,
    pub port: Option<u16>,
    pub running: bool,
    pub url: Option<String>,
}

#[derive(Clone, Debug)]
pub struct ProjectsView {
    pub projects: Vec<ProjectView>,
    pub spv: SpvView,
    pub warning: Option<String>,
}

#[derive(Clone, Debug)]
struct Deployment {
    port: Option<u16>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Probe {
    pub running_tickets: Vec<TicketView>,
    pub queued: i64,
    pub workers: i64,
    pub setup_problem: Option<String>,
}

type ProbeResult = Result<Probe, String>;

fn read_json(path: &Path, limit: u64) -> Result<Value, String> {
    let text = read_capped(path, limit).map_err(|error| format!("{}: {error}", path.display()))?;
    serde_json::from_str(&text).map_err(|error| format!("{}: {error}", path.display()))
}

fn port_of(value: Option<&Value>) -> Option<u16> {
    match value {
        Some(Value::Number(number)) => number
            .as_u64()
            .and_then(|port| u16::try_from(port).ok())
            .filter(|port| *port >= 1024),
        Some(Value::String(text)) => text.trim().parse::<u16>().ok().filter(|port| *port >= 1024),
        _ => None,
    }
}

fn read_deployments(
    data_root: &Path,
    lang: Lang,
) -> (BTreeMap<String, Deployment>, Option<String>) {
    let path = data_root.join("deployments.json");
    let value = match read_json(&path, 2 * 1024 * 1024) {
        Ok(value) => value,
        Err(error) => {
            return (
                BTreeMap::new(),
                Some(lang.format(
                    "projects.readFailed",
                    &[("file", "deployments.json"), ("error", &error)],
                )),
            )
        }
    };
    let Some(rows) = value.get("deployments").and_then(Value::as_array) else {
        return (
            BTreeMap::new(),
            Some(lang.format(
                "projects.malformed",
                &[("file", "deployments.json"), ("field", "deployments")],
            )),
        );
    };
    let mut deployments = BTreeMap::new();
    for row in rows {
        let Some(object) = row.as_object() else {
            continue;
        };
        let Some(project) = object.get("project").and_then(Value::as_str) else {
            continue;
        };
        deployments.insert(
            project.to_string(),
            Deployment {
                port: port_of(object.get("port")),
            },
        );
    }
    (deployments, None)
}

fn read_spv_projects(data_root: &Path, lang: Lang) -> (Vec<(String, Vec<String>)>, Option<String>) {
    let path = data_root.join("spv-projects.json");
    let value = match read_json(&path, 2 * 1024 * 1024) {
        Ok(value) => value,
        Err(error) => {
            return (
                Vec::new(),
                Some(lang.format(
                    "projects.readFailed",
                    &[("file", "spv-projects.json"), ("error", &error)],
                )),
            )
        }
    };
    let Some(rows) = value.get("spvProjects").and_then(Value::as_array) else {
        return (
            Vec::new(),
            Some(lang.format(
                "projects.malformed",
                &[("file", "spv-projects.json"), ("field", "spvProjects")],
            )),
        );
    };
    let mut projects = Vec::new();
    for row in rows {
        let Some(object) = row.as_object() else {
            continue;
        };
        let root = object
            .get("root")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        if root.is_empty() {
            continue;
        }
        let workers = object
            .get("workers")
            .and_then(Value::as_array)
            .map(|rows| {
                rows.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        projects.push((root, workers));
    }
    (projects, None)
}

fn dsh_home() -> Option<PathBuf> {
    if let Ok(value) = env::var("DSH_HOME") {
        if !value.trim().is_empty() {
            return Some(PathBuf::from(value));
        }
    }
    env::var("HOME")
        .ok()
        .filter(|home| !home.trim().is_empty())
        .map(|home| PathBuf::from(home).join(".dsh"))
}

fn slug(project: &str) -> String {
    let leaf = project.rsplit('/').next().unwrap_or(project).to_lowercase();
    let mut out = String::new();
    let mut last_dash = false;
    for ch in leaf.chars() {
        if ch.is_ascii_alphanumeric() || ch == '.' || ch == '_' {
            out.push(ch);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    out.trim_matches('-').to_string()
}

fn last_token_url(text: &str) -> Option<String> {
    text.split_whitespace()
        .map(|word| {
            word.trim_matches(|ch: char| {
                ch == '"' || ch == '\'' || ch == ')' || ch == ']' || ch == '>' || ch == ','
            })
        })
        .filter(|word| {
            (word.starts_with("http://") || word.starts_with("https://"))
                && (word.contains("?token=") || word.contains("&token="))
        })
        .last()
        .map(str::to_string)
}

fn deployment_url(project: &str) -> Option<String> {
    let directory = dsh_home()?.join(".artifacts");
    let name = format!("wca-{}.log", slug(project));
    let path = directory.join(name);
    let text = read_capped(&path, MAX_LOG_BYTES).ok()?;
    last_token_url(&text)
}

fn spv_url() -> Option<String> {
    let directory = dsh_home()?.join(".artifacts");
    let path = directory.join("wca-spv.log");
    let text = read_capped(&path, MAX_LOG_BYTES).ok()?;
    last_token_url(&text)
}

fn count(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(number)) => number.as_i64().unwrap_or(0).max(0),
        Some(Value::Array(rows)) => i64::try_from(rows.len()).unwrap_or(0),
        _ => 0,
    }
}

/// `setup.problem` is a string in some builds and `{detail}` / `{message}` in
/// others; the old `setupProblemText()` prefers `detail`, then `message`.
fn setup_problem(value: Option<&Value>) -> Option<String> {
    let value = value?;
    match value {
        Value::String(text) if !text.trim().is_empty() => Some(text.trim().to_string()),
        Value::Object(object) => {
            for key in ["detail", "message", "problem"] {
                if let Some(text) = object.get(key).and_then(Value::as_str) {
                    if !text.trim().is_empty() {
                        return Some(text.trim().to_string());
                    }
                }
            }
            None
        }
        _ => None,
    }
}

fn running_tickets(value: &Value) -> Vec<TicketView> {
    let items = value
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    items
        .iter()
        .filter(|item| item.get("stage").and_then(Value::as_str) == Some("working"))
        .map(|item| TicketView {
            id: item
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            title: item
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            stage: "working".to_string(),
            action: item
                .get("action")
                .and_then(Value::as_str)
                .map(str::to_string),
        })
        .collect()
}

fn http_get(port: u16, path: &str, timeout: Duration) -> Result<(u16, Value), String> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, timeout)
        .map_err(|error| format!("connect 127.0.0.1:{port}: {error}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nx-orchestrator-request: 1\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("write 127.0.0.1:{port}{path}: {error}"))?;
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 16 * 1024];
    loop {
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                bytes.extend_from_slice(&buffer[..read]);
                if bytes.len() > MAX_RESPONSE_BYTES {
                    return Err(format!("127.0.0.1:{port}{path}: response too large"));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                return Err(format!("127.0.0.1:{port}{path}: timed out"))
            }
            Err(error) if error.kind() == std::io::ErrorKind::TimedOut => {
                return Err(format!("127.0.0.1:{port}{path}: timed out"))
            }
            Err(error) => return Err(format!("127.0.0.1:{port}{path}: {error}")),
        }
    }
    let text = String::from_utf8_lossy(&bytes);
    let (headers, body) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| format!("127.0.0.1:{port}{path}: malformed HTTP response"))?;
    let status = headers
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| format!("127.0.0.1:{port}{path}: malformed HTTP status"))?;
    if status != 200 {
        return Err(format!("HTTP {status} from 127.0.0.1:{port}{path}"));
    }
    let value: Value = serde_json::from_str(body)
        .map_err(|error| format!("127.0.0.1:{port}{path}: invalid JSON: {error}"))?;
    Ok((status, value))
}

/// Three concurrent GETs, matching `probeDeployment()` exactly.
pub(crate) fn probe_deployment(port: u16) -> ProbeResult {
    let (sender, receiver) = mpsc::channel();
    let paths = [
        "/orchestrator/api/state",
        "/orchestrator/api/overview",
        "/orchestrator/api/tickets?state=working&limit=20",
    ];
    for path in paths {
        let sender = sender.clone();
        std::thread::spawn(move || {
            let result = http_get(port, path, PROBE_TIMEOUT);
            let _ = sender.send((path, result));
        });
    }
    drop(sender);
    let mut responses: Vec<(&'static str, Result<(u16, Value), String>)> = Vec::with_capacity(3);
    let deadline = Instant::now() + PROBE_TIMEOUT * 2;
    for _ in 0..3 {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!("127.0.0.1:{port}: timed out"));
        }
        match receiver.recv_timeout(remaining) {
            Ok(result) => responses.push(result),
            Err(_) => return Err(format!("127.0.0.1:{port}: timed out")),
        }
    }
    // Responses arrive in completion order, so keep the path alongside each.
    let mut state = None;
    let mut overview = None;
    let mut tickets = None;
    for (path, response) in responses {
        let (_, value) = response?;
        if path.ends_with("/state") {
            state = Some(value);
        } else if path.ends_with("/overview") {
            overview = Some(value);
        } else {
            tickets = Some(value);
        }
    }
    let overview = overview.ok_or_else(|| format!("127.0.0.1:{port}: no overview response"))?;
    let tickets = tickets.ok_or_else(|| format!("127.0.0.1:{port}: no tickets response"))?;
    let state = state.ok_or_else(|| format!("127.0.0.1:{port}: no state response"))?;
    let executor = overview.get("executor");
    Ok(Probe {
        running_tickets: running_tickets(&tickets),
        queued: count(executor.and_then(|executor| executor.get("queued"))),
        workers: count(executor.and_then(|executor| executor.get("running"))),
        setup_problem: setup_problem(state.get("setup").and_then(|setup| setup.get("problem"))),
    })
}

/// `SPV_PROJECTS_ROOT` or `<home>/bioagentforge`, matching
/// `src/shared/deployments.js:projectsRootOf`.
fn projects_root_from(env_value: Option<&str>, home: Option<&str>) -> PathBuf {
    if let Some(value) = env_value.map(str::trim).filter(|value| !value.is_empty()) {
        return PathBuf::from(value);
    }
    PathBuf::from(home.unwrap_or("")).join("bioagentforge")
}

fn projects_root() -> PathBuf {
    projects_root_from(
        std::env::var("SPV_PROJECTS_ROOT").ok().as_deref(),
        std::env::var("HOME").ok().as_deref(),
    )
}

/// Any HTTP status proves the SPV web host is listening (dsh replies 401/303).
fn probe_any_status(port: u16, timeout: Duration) -> bool {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&address, timeout) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let request = format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut buffer = [0u8; 64];
    match stream.read(&mut buffer) {
        Ok(read) if read > 0 => {
            let text = String::from_utf8_lossy(&buffer[..read]);
            text.starts_with("HTTP/")
        }
        _ => false,
    }
}

/// Build the projects view from the two registries, the settings and the live probes.
pub fn load(data_root: &Path, lang: Lang, spv_surface: &str, spv_port: u16) -> ProjectsView {
    load_inner(data_root, lang, spv_surface, spv_port, projects_root())
}

fn load_inner(
    data_root: &Path,
    lang: Lang,
    spv_surface: &str,
    spv_port: u16,
    checkout_root: PathBuf,
) -> ProjectsView {
    let (projects, project_warning) = read_spv_projects(data_root, lang);
    let (deployments, deployment_warning) = read_deployments(data_root, lang);
    let mut views = Vec::with_capacity(projects.len());
    for (root, workers) in projects {
        let mut worker_views = Vec::with_capacity(workers.len());
        for project in workers {
            let path = checkout_root.join(&project);
            let deployment = deployments.get(&project);
            let port = deployment.and_then(|deployment| deployment.port);
            let (probe, state, reason) = match port {
                None => (
                    None,
                    "unavailable",
                    Some(lang.text("projects.missingPort").to_string()),
                ),
                Some(port) => match probe_deployment(port) {
                    Ok(probe) => (Some(probe), "ok", None),
                    Err(reason) => (None, "unavailable", Some(reason)),
                },
            };
            worker_views.push(WorkerView {
                project: project.clone(),
                path: path.to_string_lossy().into_owned(),
                port,
                queued: probe.as_ref().map(|probe| probe.queued),
                workers: probe.as_ref().map(|probe| probe.workers),
                running_tickets: probe
                    .as_ref()
                    .map(|probe| probe.running_tickets.clone())
                    .unwrap_or_default(),
                setup_problem: probe.and_then(|probe| probe.setup_problem),
                state,
                reason,
                deployment_url: deployment_url(&project),
            });
        }
        views.push(ProjectView {
            root: root.clone(),
            exists: Path::new(&root).exists(),
            workers: worker_views,
        });
    }
    let surface = if spv_surface == "web" { "web" } else { "tui" };
    let spv = if surface == "web" {
        SpvView {
            surface: surface.to_string(),
            port: Some(spv_port),
            running: probe_any_status(spv_port, SPV_PROBE_TIMEOUT),
            url: spv_url(),
        }
    } else {
        SpvView {
            surface: surface.to_string(),
            port: None,
            running: false,
            url: None,
        }
    };
    ProjectsView {
        projects: views,
        spv,
        warning: project_warning.or(deployment_warning),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_orchestrator(delay_tickets: bool) -> u16 {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind fake orchestrator");
        let port = listener.local_addr().expect("fake address").port();
        std::thread::spawn(move || {
            for stream in listener.incoming().take(3) {
                let Ok(mut stream) = stream else { continue };
                let mut buffer = [0u8; 4096];
                let read = stream.read(&mut buffer).unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]).to_string();
                let path = request.split_whitespace().nth(1).unwrap_or("/").to_string();
                if delay_tickets && path.contains("/tickets") {
                    std::thread::sleep(Duration::from_millis(1200));
                }
                let body = if path.contains("/state") {
                    r#"{"setup":{"problem":{"detail":"setup detail","message":"ignored"}}}"#
                } else if path.contains("/overview") {
                    r#"{"executor":{"running":2,"queued":1}}"#
                } else {
                    r#"{"items":[{"id":"t1","title":"Fix the panel","stage":"working"},{"id":"t2","title":"later","stage":"queued"}]}"#
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });
        port
    }

    #[test]
    fn load_probes_three_endpoints_and_keeps_other_workers_alive() {
        use std::fs;

        let alpha = fake_orchestrator(false);
        let beta = fake_orchestrator(true);
        let directory = tempfile::tempdir().unwrap();
        fs::write(
            directory.path().join("spv-projects.json"),
            r#"{"spvProjects":[{"root":"/nonexistent/spv","workers":["alpha","beta"]}]}"#,
        )
        .unwrap();
        fs::write(
            directory.path().join("deployments.json"),
            format!(
                r#"{{"deployments":[{{"project":"alpha","port":{alpha}}},{{"project":"beta","port":{beta}}}]}}"#
            ),
        )
        .unwrap();

        let view = load_inner(
            directory.path(),
            Lang::english(),
            "tui",
            3081,
            directory.path().join("checkouts"),
        );
        assert_eq!(view.projects.len(), 1);
        let workers = &view.projects[0].workers;
        assert_eq!(workers.len(), 2);

        let alpha = &workers[0];
        assert_eq!(alpha.state, "ok");
        assert_eq!(alpha.workers, Some(2));
        assert_eq!(alpha.queued, Some(1));
        assert_eq!(alpha.setup_problem.as_deref(), Some("setup detail"));
        assert_eq!(alpha.running_tickets.len(), 1);
        assert_eq!(alpha.running_tickets[0].title, "Fix the panel");

        let beta = &workers[1];
        assert_eq!(beta.state, "unavailable");
        assert!(
            beta.reason
                .as_deref()
                .unwrap_or_default()
                .contains("timed out"),
            "slow tickets probe: {:?}",
            beta.reason
        );
        assert_eq!(beta.running_tickets.len(), 0);
    }

    #[test]
    fn slugs_match_the_log_file_convention() {
        assert_eq!(slug("tools/wheelchair-agent"), "wheelchair-agent");
        assert_eq!(slug("tools/My Tool"), "my-tool");
        assert_eq!(slug("a//b__c"), "b__c");
    }

    #[test]
    fn overview_counts_accept_numbers_and_arrays() {
        assert_eq!(count(Some(&Value::from(2))), 2);
        assert_eq!(count(Some(&serde_json::json!([{}, {}]))), 2);
        assert_eq!(count(Some(&Value::Null)), 0);
        assert_eq!(count(None), 0);
    }

    #[test]
    fn ports_must_be_usable() {
        assert_eq!(port_of(Some(&Value::from(3080))), Some(3080));
        assert_eq!(port_of(Some(&Value::from(80))), None);
        assert_eq!(port_of(Some(&Value::String("0".to_string()))), None);
        assert_eq!(
            port_of(Some(&Value::String("3081".to_string()))),
            Some(3081)
        );
    }

    #[test]
    fn checkout_paths_use_the_projects_root() {
        assert_eq!(
            projects_root_from(Some("/srv/projects"), Some("/home/me")),
            PathBuf::from("/srv/projects")
        );
        assert_eq!(
            projects_root_from(None, Some("/home/me")),
            PathBuf::from("/home/me/bioagentforge")
        );
        assert_eq!(
            projects_root_from(Some("  "), Some("/home/me")),
            PathBuf::from("/home/me/bioagentforge")
        );
    }

    #[test]
    fn token_urls_must_carry_a_token() {
        assert_eq!(
            last_token_url("open http://127.0.0.1:3080/?token=abc now"),
            Some("http://127.0.0.1:3080/?token=abc".to_string())
        );
        assert_eq!(last_token_url("http://127.0.0.1:3080/"), None);
        assert_eq!(
            last_token_url("http://x/?token=a and http://y/?token=b"),
            Some("http://y/?token=b".to_string())
        );
    }

    #[test]
    fn setup_problem_prefers_detail() {
        assert_eq!(
            setup_problem(Some(&serde_json::json!({"detail": "missing binary"}))),
            Some("missing binary".to_string())
        );
        assert_eq!(
            setup_problem(Some(&serde_json::json!({"message": "no token"}))),
            Some("no token".to_string())
        );
        assert_eq!(
            setup_problem(Some(&Value::from("plain"))),
            Some("plain".to_string())
        );
        assert_eq!(setup_problem(Some(&Value::from(""))), None);
    }

    #[test]
    fn running_tickets_filter_working_stage() {
        let value = serde_json::json!({"items": [
            {"id": "a", "title": "first", "stage": "working"},
            {"id": "b", "title": "later", "stage": "queued"},
            {"id": "c", "stage": "working"}
        ]});
        let tickets = running_tickets(&value);
        assert_eq!(tickets.len(), 2);
        assert_eq!(tickets[0].title, "first");
        assert_eq!(tickets[1].id, "c");
    }
}
