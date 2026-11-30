//! Read-only projects page: SPV projects -> workers -> their deployments.
//!
//! The source of truth is the two JSON registries the dsh plugin already
//! maintains. We only read them; liveness is a short GET against the local
//! orchestrator overview endpoint, with the same headers the original panel
//! uses, and failures are displayed as "unavailable" rather than hidden.

use std::collections::BTreeMap;
use std::env;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

use crate::store::read_capped;

const PROBE_TIMEOUT: Duration = Duration::from_millis(600);
const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct WorkerView {
    pub project: String,
    pub path: String,
    pub port: Option<u16>,
    pub running: Option<i64>,
    pub queued: Option<i64>,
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
pub struct ProjectsView {
    pub projects: Vec<ProjectView>,
    pub warning: Option<String>,
}

#[derive(Clone, Debug)]
struct Deployment {
    port: Option<u16>,
}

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

fn read_deployments(data_root: &Path) -> (BTreeMap<String, Deployment>, Option<String>) {
    let path = data_root.join("deployments.json");
    let value = match read_json(&path, 2 * 1024 * 1024) {
        Ok(value) => value,
        Err(error) => {
            return (
                BTreeMap::new(),
                Some(format!("读取 deployments.json 失败：{error}")),
            )
        }
    };
    let Some(rows) = value.get("deployments").and_then(Value::as_array) else {
        return (
            BTreeMap::new(),
            Some("deployments.json 没有 deployments 数组".to_string()),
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

fn read_spv_projects(data_root: &Path) -> (Vec<(String, Vec<String>)>, Option<String>) {
    let path = data_root.join("spv-projects.json");
    let value = match read_json(&path, 2 * 1024 * 1024) {
        Ok(value) => value,
        Err(error) => {
            return (
                Vec::new(),
                Some(format!("读取 spv-projects.json 失败：{error}")),
            )
        }
    };
    let Some(rows) = value.get("spvProjects").and_then(Value::as_array) else {
        return (
            Vec::new(),
            Some("spv-projects.json 没有 spvProjects 数组".to_string()),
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

fn deployment_url(project: &str) -> Option<String> {
    let directory = dsh_home()?.join(".artifacts");
    let name = format!("wca-{}.log", slug(project));
    let path = directory.join(name);
    let text = read_capped(&path, MAX_LOG_BYTES).ok()?;
    text.split_whitespace()
        .rfind(|word| word.starts_with("http://") || word.starts_with("https://"))
        .map(|word| {
            word.trim_matches(|ch: char| {
                ch == '"' || ch == '\'' || ch == ')' || ch == ']' || ch == '>' || ch == ','
            })
            .to_string()
        })
}

fn probe(port: u16) -> Result<(i64, i64), String> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, PROBE_TIMEOUT)
        .map_err(|error| format!("无法连接端口 {port}：{error}"))?;
    let _ = stream.set_read_timeout(Some(PROBE_TIMEOUT));
    let _ = stream.set_write_timeout(Some(PROBE_TIMEOUT));
    let request = format!(
        "GET /orchestrator/api/overview HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nx-orchestrator-request: 1\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("请求端口 {port} 失败：{error}"))?;
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 16 * 1024];
    loop {
        match stream.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                bytes.extend_from_slice(&buffer[..read]);
                if bytes.len() > 1024 * 1024 {
                    return Err(format!("端口 {port} 的响应过大"));
                }
            }
            Err(error) => return Err(format!("读取端口 {port} 的响应失败：{error}")),
        }
    }
    let text = String::from_utf8_lossy(&bytes);
    let (headers, body) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| format!("端口 {port} 返回了无法解析的 HTTP 响应"))?;
    if !headers.lines().next().unwrap_or_default().contains(" 200 ") {
        return Err(format!("端口 {port} 的 overview 不是 200"));
    }
    let value: Value = serde_json::from_str(body)
        .map_err(|error| format!("端口 {port} 的 overview 不是合法 JSON：{error}"))?;
    let executor = value.get("executor").and_then(Value::as_object);
    let running = count(executor.and_then(|executor| executor.get("running")));
    let queued = count(executor.and_then(|executor| executor.get("queued")));
    Ok((running, queued))
}

/// The overview exposes a number in some builds and an array in others; the
/// original panel accepts both (`src/spv/projects-view.js:100`).
fn count(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(number)) => number.as_i64().unwrap_or(0).max(0),
        Some(Value::Array(rows)) => i64::try_from(rows.len()).unwrap_or(0),
        _ => 0,
    }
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

/// Build the projects view from the two registries and the local probes.
pub fn load(data_root: &Path) -> ProjectsView {
    let (projects, project_warning) = read_spv_projects(data_root);
    let (deployments, deployment_warning) = read_deployments(data_root);
    let mut views = Vec::with_capacity(projects.len());
    let checkout_root = projects_root();
    for (root, workers) in projects {
        let mut worker_views = Vec::with_capacity(workers.len());
        for project in workers {
            let path = checkout_root.join(&project);
            let deployment = deployments.get(&project);
            let port = deployment.and_then(|deployment| deployment.port);
            let (running, queued, state, reason) = match port {
                None => (
                    None,
                    None,
                    "unavailable",
                    Some("没有部署记录或缺少端口".to_string()),
                ),
                Some(port) => match probe(port) {
                    Ok((running, queued)) => (Some(running), Some(queued), "ok", None),
                    Err(reason) => (None, None, "unavailable", Some(reason)),
                },
            };
            worker_views.push(WorkerView {
                project: project.clone(),
                path: path.to_string_lossy().into_owned(),
                port,
                running,
                queued,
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
    ProjectsView {
        projects: views,
        warning: project_warning.or(deployment_warning),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
