use std::fs;
use std::path::Path;

use reqwest::redirect::Policy;
use reqwest::{Client, StatusCode};
use rusqlite::Connection;
use serde_json::json;
use tempfile::TempDir;
use wca_core::mailbox::{self, BoxOp};
use wca_panel::auth::{cookie_name, cookie_value};
use wca_panel::{router, AppState, PANEL_CSS};

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn write_item(root: &Path, name: &str, value: serde_json::Value) {
    fs::write(
        root.join(format!("{name}.json")),
        serde_json::to_vec_pretty(&value).unwrap(),
    )
    .unwrap();
}

fn fixture() -> (TempDir, std::path::PathBuf) {
    let dir = TempDir::new().unwrap();
    let inbox = dir.path().join("inbox");
    fs::create_dir_all(&inbox).unwrap();
    write_item(
        &inbox,
        "nihaoWX-wheelchair-agent-7",
        json!({
            "id": "nihaoWX-wheelchair-agent-7",
            "kind": "pr",
            "title": "Fix <b>HTML</b> escaping",
            "repo": "nihaoWX/wheelchair-agent",
            "pr": 7,
            "state": "open",
            "additions": 12,
            "deletions": 3,
            "changedFiles": 2,
            "url": "https://github.com/nihaoWX/wheelchair-agent/pull/7",
            "body": "## What changed\n\nFirst paragraph with <script>alert(1)</script>.\n\nSecond paragraph.\n\n- one\n  - two\n\n[docs](https://example.com)",
            "createdAt": "2026-11-30T10:00:00Z",
            "at": "2026-11-30T10:00:00Z",
            "review": [{"kind": "issue", "text": "needs work", "at": "2026-11-30T11:00:00Z"}]
        }),
    );
    write_item(
        &inbox,
        "spv-20261130-decision",
        json!({
            "kind": "spv_message",
            "title": "Migration direction",
            "thread": "spv:rust-webui",
            "body": "Move the panel to Rust SSR.",
            "at": "2026-11-29T09:00:00Z"
        }),
    );
    // Older item without kind, and with no id in the JSON: the panel falls
    // back to the file stem and treats it as a PR, exactly like items.js.
    write_item(
        &inbox,
        "legacy-item",
        json!({
            "title": "Legacy item",
            "body": "old body",
            "at": "2026-11-28T09:00:00Z"
        }),
    );
    // Agent-authored links must not become javascript:/data: hrefs.
    write_item(
        &inbox,
        "unsafe-link",
        json!({
            "title": "Unsafe link",
            "url": "javascript:alert(1)",
            "at": "2026-11-27T09:00:00Z",
            "review": null,
            "pr": "8",
            "additions": "5"
        }),
    );
    fs::write(inbox.join("broken.json"), b"{not json").unwrap();
    fs::write(inbox.join(".hidden.json"), b"{}").unwrap();
    fs::write(inbox.join("README.txt"), b"not an item").unwrap();

    // Step 2 fixtures: a sparse settings file with blocks that must survive a
    // save, one custom hook and one failed run, and one registered deployment.
    fs::write(
        dir.path().join("settings.json"),
        serde_json::to_vec_pretty(&json!({
            "version": 1,
            "revision": 3,
            "values": {"panel.port": 3086, "work.keep": 3},
            "filled": ["spv.surface", "spv.webPort", "injection.maxBodyChars", "work.keepDays", "work.sweepOnMount"],
            "templates": {"worker": "keep me"},
            "hooks": {
                "enabled": true,
                "items": [{"id": "hook-audit", "event": "ticket.started", "name": "audit", "enabled": true, "script": "echo audit"}]
            }
        }))
        .unwrap(),
    )
    .unwrap();
    fs::create_dir_all(dir.path().join("records")).unwrap();
    fs::write(
        dir.path().join("records/hooks.jsonl"),
        concat!(
            "{\"ts\":\"2026-11-30T09:00:00Z\",\"event\":\"ticket.started\",\"eventId\":\"ticket.started\",\"hookId\":\"hook-audit\",\"name\":\"audit\",\"durationMs\":12,\"exit\":1,\"stderr\":\"boom\"}\n",
            "{\"ts\":\"2026-11-30T09:01:00Z\",\"event\":\"ticket.delivered\",\"eventId\":\"ticket.delivered\",\"hookId\":\"builtin:injection\",\"name\":\"inject\",\"durationMs\":8,\"exit\":0}\n"
        ),
    )
    .unwrap();
    fs::write(
        dir.path().join("spv-projects.json"),
        serde_json::to_vec_pretty(&json!({
            "version": 1,
            "spvProjects": [{"root": dir.path().join("spv").to_string_lossy(), "workers": ["alpha"]}]
        }))
        .unwrap(),
    )
    .unwrap();
    fs::write(
        dir.path().join("deployments.json"),
        serde_json::to_vec_pretty(&json!({
            "version": 1,
            "deployments": [{
                "project": "alpha", "profile": "wca-alpha", "stateDir": dir.path().join("state").to_string_lossy(),
                "queueDir": dir.path().join("queue").to_string_lossy(), "port": 3099, "installedSha": "abc1234",
                "repository": "nihaoWX/wheelchair-agent"
            }]
        }))
        .unwrap(),
    )
    .unwrap();

    // Box fixtures: all four anomaly states, one todo, and one hand-edited
    // status that only the "all" filter may show. `createdAt` is close to now
    // so the core's seven-day expiry sweep cannot turn the open anomaly into
    // `auto` while the test runs.
    let box_now = chrono::Utc::now()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string();
    let long_detail = "A worker stopped responding. ".repeat(20);
    let box_lines = [
        json!({
            "id": "box-100-open",
            "kind": "anomaly",
            "status": "open",
            "title": "Worker stalled",
            "detail": long_detail,
            "project": "tools/wheelchair-agent",
            "source": "spv",
            "ticket": "t-123",
            "createdAt": &box_now
        }),
        json!({
            "id": "box-101-read",
            "kind": "anomaly",
            "status": "read",
            "title": "Retry exhausted",
            "detail": "The retry budget ran out.",
            "project": "tools/wheelchair-agent",
            "source": "subspv:alpha",
            "createdAt": &box_now,
            "readAt": &box_now
        }),
        json!({
            "id": "box-102-resolved",
            "kind": "anomaly",
            "status": "resolved",
            "title": "Old outage",
            "detail": "Survived the outage.",
            "project": "tools/wheelchair-agent",
            "source": "liveness",
            "createdAt": &box_now,
            "resolvedAt": &box_now
        }),
        json!({
            "id": "box-103-auto",
            "kind": "anomaly",
            "status": "auto",
            "title": "Expired anomaly",
            "detail": "Closed by the expiry sweep.",
            "project": "tools/wheelchair-agent",
            "source": "silent-waiting",
            "createdAt": &box_now,
            "autoAt": &box_now,
            "autoReason": "expired"
        }),
        json!({
            "id": "box-104-todo",
            "kind": "todo",
            "status": "open",
            "title": "Ship the Box view",
            "detail": "Add the panel page.",
            "project": "tools/wheelchair-agent",
            "source": "wca_box_add",
            "createdAt": &box_now
        }),
        json!({
            "id": "box-105-weird",
            "kind": "anomaly",
            "status": "pending",
            "title": "Hand edited",
            "detail": "An unknown status.",
            "createdAt": &box_now
        }),
    ]
    .iter()
    .map(serde_json::Value::to_string)
    .collect::<Vec<_>>()
    .join("\n");
    fs::create_dir_all(dir.path().join("wca-box")).unwrap();
    fs::write(
        dir.path().join("wca-box/box.jsonl"),
        format!("{box_lines}\n"),
    )
    .unwrap();
    (dir, inbox)
}

async fn start() -> (String, String, TempDir, AppState) {
    let (dir, inbox) = fixture();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let authority = listener.local_addr().unwrap().to_string();
    let state = AppState::new(TOKEN, dir.path().to_path_buf(), inbox, authority.clone());
    let app = router(state.clone());
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{authority}"), authority, dir, state)
}

fn cookie_header(response: &reqwest::Response) -> String {
    response
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .find(|value| value.starts_with("wca_panel"))
        .expect("auth redirect must set the panel cookie")
        .split(';')
        .next()
        .unwrap()
        .to_string()
}

async fn signed_in(base: &str) -> (Client, String) {
    let client = Client::builder().redirect(Policy::none()).build().unwrap();
    let response = client
        .get(format!("{base}/?token={TOKEN}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    let cookie = cookie_header(&response);
    (client, cookie)
}

fn dispatch_connection(root: &Path) -> Connection {
    let connection = Connection::open(root.join("dispatch.db")).unwrap();
    connection
        .execute_batch(
            "PRAGMA journal_mode=WAL;\
             CREATE TABLE dispatch(\
                 id TEXT PRIMARY KEY,\
                 parent_id TEXT NULL,\
                 actor TEXT NOT NULL,\
                 target TEXT NOT NULL,\
                 project TEXT NOT NULL,\
                 thread TEXT NOT NULL,\
                 ask TEXT NOT NULL,\
                 state TEXT NOT NULL,\
                 ticket_id TEXT NULL,\
                 created_at TEXT NOT NULL,\
                 updated_at TEXT NOT NULL\
             );",
        )
        .unwrap();
    connection
}

fn write_empty_dispatch_db(root: &Path) {
    drop(dispatch_connection(root));
}

fn remove_dispatch_sidecars(root: &Path) {
    for name in ["dispatch.db-wal", "dispatch.db-shm"] {
        let path = root.join(name);
        if path.exists() {
            fs::remove_file(path).unwrap();
        }
    }
}

fn write_dispatch_db(root: &Path) {
    let connection = dispatch_connection(root);
    let rows = [
        (
            "d-001",
            None,
            "spv",
            "worker-a",
            "alpha",
            "thread-a",
            "accepted",
            None,
            "2026-12-01T01:00:00Z",
        ),
        (
            "d-002",
            Some("d-001"),
            "<script>alert(1)</script>",
            "worker-a",
            "alpha",
            "thread-a",
            "done",
            Some("T-42"),
            "2026-12-01T03:00:00Z",
        ),
        (
            "d-003",
            None,
            "spv",
            "worker-b",
            "beta",
            "thread-b",
            "running",
            None,
            "2026-12-01T02:00:00Z",
        ),
    ];
    for (id, parent, actor, target, project, thread, state, ticket, updated) in rows {
        connection
            .execute(
                "INSERT INTO dispatch (id, parent_id, actor, target, project, thread, ask, state, ticket_id, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                rusqlite::params![
                    id,
                    parent,
                    actor,
                    target,
                    project,
                    thread,
                    "ask",
                    state,
                    ticket,
                    "2026-12-01T00:00:00Z",
                    updated,
                ],
            )
            .unwrap();
    }
}

#[tokio::test]
async fn auth_redirect_ssr_assets_and_htmx_partial() {
    let (base, _authority, _dir, _state) = start().await;
    let client = Client::builder().redirect(Policy::none()).build().unwrap();

    let response = client.get(format!("{base}/")).send().await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let body = response.text().await.unwrap();
    assert!(body.contains("reopen the URL printed by `wheelchair-agent-panel --print-url`"));

    // Assets are behind the same auth boundary as the page.
    let response = client
        .get(format!("{base}/assets/panel.css"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    let response = client
        .get(format!("{base}/?token=wrong"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    // A cookie minted for another authority must not authenticate.
    let stale = cookie_value(TOKEN, "127.0.0.1:1");
    let response = client
        .get(format!("{base}/"))
        .header(
            reqwest::header::COOKIE,
            format!("{}={stale}", cookie_name("127.0.0.1:1")),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    let response = client
        .get(format!("{base}/?token={TOKEN}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    assert_eq!(response.headers()[reqwest::header::LOCATION], "/");
    let set_cookie = response
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .find_map(|value| value.to_str().ok())
        .unwrap()
        .to_string();
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("SameSite=Lax"));
    assert!(set_cookie.contains("Path=/"));
    assert!(set_cookie.contains("Max-Age=2592000"));
    let cookie = cookie_header(&response);

    // A token on a deep link sets the cookie and returns to that deep link.
    let response = client
        .get(format!(
            "{base}/items/nihaoWX-wheelchair-agent-7?token={TOKEN}"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        response.headers()[reqwest::header::LOCATION],
        "/items/nihaoWX-wheelchair-agent-7"
    );

    // CSRF: an unsafe method without the header is refused even with a cookie.
    let response = client
        .post(format!("{base}/"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response = client
        .post(format!("{base}/"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);

    let response = client
        .get(format!("{base}/?status=all"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("text/html"));
    assert!(response.headers().get("x-frame-options").is_none());
    assert!(response.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .contains("frame-ancestors 'self' http://127.0.0.1:*"));
    let html = response.text().await.unwrap();
    assert!(html.contains("wheelchair-agent"));
    assert!(html.contains("Fix &lt;b&gt;HTML&lt;/b&gt; escaping"));
    assert!(!html.contains("<script>alert(1)</script>"));
    assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert!(html.contains("data-status=\"issue\""));
    assert!(html.contains("data-tone=\"danger\""));
    assert!(html.contains("Migration direction"));
    assert!(html.contains("Thread: spv:rust-webui"));
    assert!(html.contains("Legacy item"));
    assert!(html.contains("Unsafe link"));
    assert!(!html.contains("javascript:alert(1)"));
    assert!(html.contains("data-status=\"pending\""));
    assert!(html.contains("class=\"wca-day-rail\""));
    assert!(html.contains("Nov 30, 2026"));
    assert!(html.contains("class=\"wca-segment\""));
    assert!(html.contains("data-wca-autosubmit"));
    assert!(html.contains("<details class=\"wca-disclosure\">"));
    assert!(html.contains("<h2>What changed</h2>"));
    assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert!(!html.contains("## What changed"));
    assert!(html.contains("+12"));
    assert!(html.contains("−3"));
    assert!(html.contains("2 files"));
    assert!(!html.contains("−0"));
    assert!(html.contains("/assets/htmx.min.js"));
    assert!(html.contains("/assets/panel.css"));
    assert!(!html.contains("broken"));
    assert!(!html.contains(".hidden"));
    // Newest first: the PR (11-30) precedes the decision letter (11-29).
    let pr_at = html.find("Fix &lt;b&gt;HTML").unwrap();
    let message_at = html.find("Migration direction").unwrap();
    assert!(pr_at < message_at);

    let response = client
        .get(format!("{base}/assets/panel.css"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.text().await.unwrap(), PANEL_CSS);

    let response = client
        .get(format!("{base}/assets/htmx.min.js"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response.text().await.unwrap().contains("htmx 2.0.4"));

    let response = client
        .get(format!("{base}/items/nihaoWX-wheelchair-agent-7"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let html = response.text().await.unwrap();
    assert!(html.contains("Second paragraph."));
    assert!(html.contains("needs work"));
    assert!(html.contains("hx-target=\"#detail-item-nihaoWX-wheelchair-agent-7\""));
    assert!(html.contains("id=\"detail-item-nihaoWX-wheelchair-agent-7\""));

    let response = client
        .get(format!("{base}/items/nihaoWX-wheelchair-agent-7/body"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let html = response.text().await.unwrap();
    assert!(html.contains("wca-md"));
    assert!(html.contains("First paragraph with &lt;script&gt;"));
    assert!(html.contains("Second paragraph."));
    assert!(!html.contains("<!DOCTYPE html>"));

    let response = client
        .get(format!("{base}/items/does-not-exist"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    // Encoded traversal never reaches the filesystem path join.
    let response = client
        .get(format!("{base}/items/..%2F..%2Fetc%2Fpasswd"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    // Compression: the page is served gzipped when the client asks for gzip.
    let response = client
        .get(format!("{base}/"))
        .header(reqwest::header::COOKIE, &cookie)
        .header(reqwest::header::ACCEPT_ENCODING, "gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[reqwest::header::CONTENT_ENCODING],
        "gzip",
        "CompressionLayer must gzip the SSR page"
    );
}

#[tokio::test]
async fn inbox_filters_counts_markdown_and_empty_states() {
    let (base, _authority, _dir, _state) = start().await;
    let client = Client::builder().redirect(Policy::none()).build().unwrap();
    let response = client
        .get(format!("{base}/?token={TOKEN}"))
        .send()
        .await
        .unwrap();
    let cookie = cookie_header(&response);

    async fn get(client: &Client, base: &str, cookie: &str, path: &str) -> String {
        let response = client
            .get(format!("{base}{path}"))
            .header(reqwest::header::COOKIE, cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "GET {path}");
        response.text().await.unwrap()
    }

    // The old panel opened on "pending"; the issue card stays hidden until its
    // pill is selected, while the counts still describe the whole base set.
    let html = get(&client, &base, &cookie, "/").await;
    assert!(!html.contains("Fix &lt;b&gt;HTML"));
    assert!(html.contains("Legacy item"));
    assert!(html.contains(">All</span><span class=\"wca-segment-count\">4</span>"));
    assert!(html.contains(">Pending review</span><span class=\"wca-segment-count\">3</span>"));

    let html = get(&client, &base, &cookie, "/?status=all").await;
    assert!(html.contains("Fix &lt;b&gt;HTML"));
    assert!(html.contains("<h2>What changed</h2>"));
    assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert!(!html.contains("## What changed"));
    assert!(html.contains("<details class=\"wca-disclosure\">"));
    assert!(html.contains("PR description"));
    assert!(html.contains("+12"));
    assert!(html.contains("−3"));
    assert!(html.contains("2 files"));
    assert!(!html.contains("−0"));
    assert!(html.contains("wca-day-rail"));
    assert!(html.contains("Nov 30, 2026"));

    let html = get(&client, &base, &cookie, "/?status=all&kind=spv_message").await;
    assert!(html.contains("Migration direction"));
    assert!(!html.contains("Fix &lt;b&gt;HTML"));
    assert!(html.contains(">All</span><span class=\"wca-segment-count\">1</span>"));
    let repo = html.find("name=\"repo\"").expect("repository select");
    assert!(html[repo..repo + 200].contains("disabled"));

    // Illegal values do not fail the page; they fall back to the defaults.
    let html = get(
        &client,
        &base,
        &cookie,
        "/?status=banana&kind=nope&repo=nope%2Fnope&time=year",
    )
    .await;
    assert!(!html.contains("Fix &lt;b&gt;HTML"));
    assert!(html.contains("Legacy item"));

    let html = get(&client, &base, &cookie, "/?status=approved").await;
    assert!(html.contains("No letters in this filter."));

    let html = get(&client, &base, &cookie, "/?status=all&lang=zh").await;
    assert!(html.contains("11月30日"));
    assert!(html.contains("筛选"));
    assert!(html.contains("PR 说明"));
}

#[tokio::test]
async fn pages_speak_english_and_chinese() {
    let (base, _authority, _dir, _state) = start().await;
    let client = Client::builder().redirect(Policy::none()).build().unwrap();
    let auth = client
        .get(format!("{base}/settings?token={TOKEN}"))
        .send()
        .await
        .unwrap();
    let cookie = cookie_header(&auth);

    let english = client
        .get(format!("{base}/"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(english.contains("<html lang=\"en\">"));
    assert!(english.contains(">Inbox<"));
    assert!(!english.contains(">收件箱<"));
    assert!(english.contains("data-wca-style=\"fluid\""));

    let chinese = client
        .get(format!("{base}/?lang=zh"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(chinese.contains("<html lang=\"zh-CN\">"));
    assert!(chinese.contains(">收件箱<"));
    assert!(chinese.contains("href=\"/settings?lang=zh\""));

    let negotiated = client
        .get(format!("{base}/"))
        .header(reqwest::header::COOKIE, &cookie)
        .header(
            reqwest::header::ACCEPT_LANGUAGE,
            "en-US,en;q=0.9,zh-TW;q=0.8",
        )
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(negotiated.contains(">收件箱<"), "any zh tag wins");
    assert!(negotiated.contains("<html lang=\"zh-CN\">"));
}

#[tokio::test]
async fn step2_pages_save_and_review() {
    let (base, _authority, dir, _state) = start().await;
    let client = Client::builder().redirect(Policy::none()).build().unwrap();
    let auth = client
        .get(format!("{base}/settings?token={TOKEN}"))
        .send()
        .await
        .unwrap();
    assert_eq!(auth.status(), StatusCode::SEE_OTHER);
    let cookie = cookie_header(&auth);

    let settings = client
        .get(format!("{base}/settings"))
        .header(reqwest::header::COOKIE, &cookie)
        .header(reqwest::header::ACCEPT_LANGUAGE, "zh-CN")
        .send()
        .await
        .unwrap();
    assert_eq!(settings.status(), StatusCode::OK);
    let settings = settings.text().await.unwrap();
    assert!(settings.contains("revision 3"));
    assert!(settings.contains("独立面板端口"));
    assert!(settings.contains("SPV_PANEL_PORT"));

    let hooks = client
        .get(format!("{base}/hooks"))
        .header(reqwest::header::COOKIE, &cookie)
        .header(reqwest::header::ACCEPT_LANGUAGE, "zh-CN")
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert_eq!(hooks.matches("class=\"wca-hooks-event\"").count(), 9);
    assert!(hooks.contains("audit"));
    assert!(hooks.contains("失败"));

    let projects = client
        .get(format!("{base}/projects"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(projects.contains("alpha"));
    assert!(projects.contains(":3099"));
    // Checkout path is <projects root>/<worker>, never the registry's spv root.
    assert!(!projects.contains(&format!("{}/spv/alpha", dir.path().display())));
    assert!(projects.contains("/bioagentforge/alpha") || projects.contains("/srv/projects/alpha"));

    let save = client
        .post(format!("{base}/settings"))
        .header(reqwest::header::COOKIE, &cookie)
        .header(reqwest::header::ACCEPT_LANGUAGE, "zh-CN")
        .header("x-wca-request", "1")
        .header("HX-Request", "true")
        .form(&[("revision", "3"), ("panel.port", "3095")])
        .send()
        .await
        .unwrap();
    assert_eq!(save.status(), StatusCode::OK);
    assert_eq!(save.headers()["hx-retarget"], "body");
    assert_eq!(save.headers()["hx-reswap"], "innerHTML");
    let save = save.text().await.unwrap();
    assert!(save.contains("已保存"));
    assert!(save.contains("revision 4"));
    let stored: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(dir.path().join("settings.json")).unwrap())
            .unwrap();
    assert_eq!(stored["revision"], 4);
    assert_eq!(stored["values"]["panel.port"], 3095);
    // An unrelated save must not pin defaults or drop the env/config fallback.
    assert!(stored["values"].get("spv.surface").is_none());
    assert!(stored["values"].get("injection.maxBodyChars").is_none());
    let filled = stored["filled"]
        .as_array()
        .expect("filled must remain an array");
    assert!(filled.iter().any(|key| key == "spv.surface"));
    assert!(filled.iter().any(|key| key == "injection.maxBodyChars"));
    assert_eq!(stored["templates"]["worker"], "keep me");
    assert_eq!(stored["hooks"]["items"][0]["id"], "hook-audit");

    // Saving `webui.style` must repaint the current page: the response is a
    // whole-body swap, so the `.wca-page` style attribute changes immediately.
    let restyled = client
        .post(format!("{base}/settings"))
        .header(reqwest::header::COOKIE, &cookie)
        .header(reqwest::header::ACCEPT_LANGUAGE, "zh-CN")
        .header("x-wca-request", "1")
        .header("HX-Request", "true")
        .form(&[("revision", "4"), ("webui.style", "minimal")])
        .send()
        .await
        .unwrap();
    assert_eq!(restyled.status(), StatusCode::OK);
    assert_eq!(restyled.headers()["hx-retarget"], "body");
    let restyled = restyled.text().await.unwrap();
    assert!(restyled.contains("data-wca-style=\"minimal\""));
    assert!(restyled.contains("已保存"));

    let stale = client
        .post(format!("{base}/settings"))
        .header(reqwest::header::COOKIE, &cookie)
        .header(reqwest::header::ACCEPT_LANGUAGE, "zh-CN")
        .header("x-wca-request", "1")
        .header("HX-Request", "true")
        .form(&[("revision", "4"), ("panel.port", "3096")])
        .send()
        .await
        .unwrap();
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    assert!(stale.text().await.unwrap().contains("别人改过了"));

    let index = client
        .get(format!("{base}/"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(index.contains("data-wca-style=\"minimal\""));

    let approved = client
        .post(format!("{base}/items/nihaoWX-wheelchair-agent-7/review"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .header("HX-Request", "true")
        .form(&[("kind", "approve"), ("note", "ship it")])
        .send()
        .await
        .unwrap();
    assert_eq!(approved.status(), StatusCode::OK);
    let approved = approved.text().await.unwrap();
    assert!(approved.contains("hx-swap-oob=\"outerHTML\""));
    assert!(approved.contains("data-status=\"approved\""));
    let item: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(dir.path().join("inbox/nihaoWX-wheelchair-agent-7.json")).unwrap(),
    )
    .unwrap();
    let reviews = item["review"].as_array().unwrap();
    assert_eq!(reviews.last().unwrap()["kind"], "approve");
    assert_eq!(reviews.last().unwrap()["text"], "ship it");
    assert_eq!(reviews.len(), 2);

    let approve_credential: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(
            dir.path()
                .join("records/review-notices/nihaoWX-wheelchair-agent-7-1-approve.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(approve_credential["id"], "nihaoWX-wheelchair-agent-7");
    assert_eq!(approve_credential["index"], 1);
    assert_eq!(approve_credential["kind"], "approve");
    assert_eq!(approve_credential["text"], "ship it");
    assert_eq!(approve_credential["repo"], "nihaoWX/wheelchair-agent");
    assert_eq!(approve_credential["pr"], 7);

    // Repeating the same approval reuses the review and its credential file.
    let repeated = client
        .post(format!("{base}/items/nihaoWX-wheelchair-agent-7/review"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .header("HX-Request", "true")
        .form(&[("kind", "approve"), ("note", "ship it")])
        .send()
        .await
        .unwrap();
    assert_eq!(repeated.status(), StatusCode::OK);
    let item: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(dir.path().join("inbox/nihaoWX-wheelchair-agent-7.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(item["review"].as_array().unwrap().len(), 2);
    assert_eq!(
        fs::read_dir(dir.path().join("records/review-notices"))
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry
                .file_name()
                .to_string_lossy()
                .ends_with("-approve.json"))
            .count(),
        1,
        "a repeated approval keeps one credential"
    );

    let issued = client
        .post(format!("{base}/items/nihaoWX-wheelchair-agent-7/review"))
        .header(reqwest::header::COOKIE, &cookie)
        .header(reqwest::header::ACCEPT_LANGUAGE, "zh-CN")
        .header("x-wca-request", "1")
        .header("HX-Request", "true")
        .form(&[("kind", "issue"), ("note", "Please add a regression test.")])
        .send()
        .await
        .unwrap();
    assert_eq!(issued.status(), StatusCode::OK);
    let issued = issued.text().await.unwrap();
    assert!(
        issued.contains("待投递"),
        "the item page reports the pending credential"
    );
    let credential: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(
            dir.path()
                .join("records/review-notices/nihaoWX-wheelchair-agent-7-2-issue.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(credential["id"], "nihaoWX-wheelchair-agent-7");
    assert_eq!(credential["index"], 2);
    assert_eq!(credential["kind"], "issue");
    assert_eq!(credential["text"], "Please add a regression test.");
    assert_eq!(credential["pr"], 7);

    let empty = client
        .post(format!("{base}/items/nihaoWX-wheelchair-agent-7/review"))
        .header(reqwest::header::COOKIE, &cookie)
        .header(reqwest::header::ACCEPT_LANGUAGE, "zh-CN")
        .header("x-wca-request", "1")
        .header("HX-Request", "true")
        .form(&[("kind", "issue"), ("note", "")])
        .send()
        .await
        .unwrap();
    assert_eq!(empty.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert!(empty.text().await.unwrap().contains("请写一句说明"));

    let no_csrf_settings = client
        .post(format!("{base}/settings"))
        .header(reqwest::header::COOKIE, &cookie)
        .form(&[("revision", "4"), ("panel.port", "3098")])
        .send()
        .await
        .unwrap();
    assert_eq!(no_csrf_settings.status(), StatusCode::FORBIDDEN);

    let no_csrf = client
        .post(format!("{base}/items/nihaoWX-wheelchair-agent-7/review"))
        .header(reqwest::header::COOKIE, &cookie)
        .form(&[("kind", "approve"), ("note", "")])
        .send()
        .await
        .unwrap();
    assert_eq!(no_csrf.status(), StatusCode::FORBIDDEN);
}

fn stored_entry(root: &Path, id: &str) -> serde_json::Value {
    fs::read_to_string(root.join("wca-box/box.jsonl"))
        .unwrap()
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).unwrap())
        .find(|entry: &serde_json::Value| entry["id"] == json!(id))
        .unwrap()
}

fn revision(root: &Path, id: &str) -> String {
    let value = mailbox::run(
        root.to_str().unwrap(),
        &BoxOp::Get {
            id: id.to_string(),
            now: None,
        },
    )
    .unwrap();
    value["revision"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn box_sections_filters_and_status_writes() {
    let (base, _authority, dir, _state) = start().await;
    let (client, cookie) = signed_in(&base).await;

    let anomaly = client
        .get(format!("{base}/?section=anomaly"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(anomaly.status(), StatusCode::OK);
    let body = anomaly.text().await.unwrap();
    assert!(body.contains("Worker stalled"));
    assert!(body.contains("box-100-open"));
    assert!(body.contains("tools/wheelchair-agent"));
    assert!(body.contains("Source: spv"));
    assert!(body.contains("Ticket t-123"));
    // Todo entries and unknown statuses stay out of the default anomaly view.
    assert!(!body.contains("Ship the Box view"));
    assert!(!body.contains("Hand edited"));
    // The default chip is open, so only the open anomaly is listed.
    assert!(body.contains("data-status=\"open\""));
    assert!(!body.contains("data-status=\"read\""));
    assert!(!body.contains("data-status=\"resolved\""));
    assert!(!body.contains("data-status=\"auto\""));
    // The tabs are links, and exactly the anomaly section is the active one.
    assert!(body.contains("?section=todo"));
    assert!(body.contains("data-section=\"anomaly\" data-count=\"5\" data-active=\"true\""));
    assert_eq!(body.matches("aria-current=\"page\"").count(), 2); // section tab + status chip
                                                                  // The status chips carry their own counts.
    assert!(body.contains("data-filter=\"all\" data-count=\"5\""));
    assert!(body.contains("data-filter=\"open\" data-count=\"1\""));
    assert!(body.contains("data-filter=\"read\" data-count=\"1\""));
    assert!(body.contains("data-filter=\"resolved\" data-count=\"1\""));
    assert!(body.contains("data-filter=\"auto\" data-count=\"1\""));

    let resolved = client
        .get(format!("{base}/?section=anomaly&status=resolved"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(resolved.contains("Old outage"));
    assert!(resolved.contains("Survived the outage."));
    assert!(!resolved.contains("Worker stalled"));

    let auto = client
        .get(format!("{base}/?section=anomaly&status=auto"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(auto.contains("Expired anomaly"));
    assert!(!auto.contains("Worker stalled"));
    // Refresh keeps the active status filter instead of resetting to open.
    assert!(auto.contains("?section=anomaly&amp;status=auto"));

    let all = client
        .get(format!("{base}/?section=anomaly&status=all"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(all.contains("Hand edited"));
    assert!(all.contains("data-status=\"pending\""));
    assert!(all.contains("PENDING"));
    // Each state's own timestamp is rendered, not just the created time.
    assert!(all.contains("data-at=\"box.at.read\""));
    assert!(all.contains("data-at=\"box.at.resolved\""));
    assert!(all.contains("data-at=\"box.at.auto\""));

    let todo = client
        .get(format!("{base}/?section=todo"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(todo.contains("Ship the Box view"));
    // The shared tool marker says outright that it cannot tell spv from subspv.
    assert!(todo.contains("Source: wca_box_add (spv/subspv)"));
    assert!(!todo.contains("Worker stalled"));
    // Todo has no read state.
    assert!(!todo.contains("Mark read"));

    // An empty status filter uses the box copy, not the inbox's letter copy.
    let empty_todo = client
        .get(format!("{base}/?section=todo&status=resolved"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(empty_todo.contains("No entries in this filter."));
    assert!(!empty_todo.contains("No letters in this filter."));

    let zh = client
        .get(format!("{base}/?section=anomaly&lang=zh"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(zh.contains("异常"));
    assert!(zh.contains("待办"));
    assert!(zh.contains("来源：spv"));
    assert!(zh.contains("未解决"));

    // A manual resolve is a 303 back to the same section, and it persists.
    let expected = revision(dir.path(), "box-100-open");
    let resolve = client
        .post(format!("{base}/box/box-100-open/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .form(&[
            ("section", "anomaly"),
            ("status", "resolved"),
            ("expected", expected.as_str()),
            ("return_to", "/?section=anomaly"),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(resolve.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        resolve
            .headers()
            .get(reqwest::header::LOCATION)
            .unwrap()
            .to_str()
            .unwrap(),
        "/?section=anomaly"
    );
    let after = client
        .get(format!("{base}/?section=anomaly&status=all"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(after.contains("data-status=\"resolved\""));
    let file = fs::read_to_string(dir.path().join("wca-box/box.jsonl")).unwrap();
    let line = file
        .lines()
        .find(|line| line.contains("box-100-open"))
        .expect("the resolved entry must still be in the box file");
    assert!(line.contains("\"status\":\"resolved\""));
    assert!(line.contains("\"resolvedAt\""));

    // htmx writes repaint the page instead of following a 303.
    let expected = revision(dir.path(), "box-100-open");
    let htmx = client
        .post(format!("{base}/box/box-100-open/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .header("HX-Request", "true")
        .form(&[
            ("section", "anomaly"),
            ("status", "open"),
            ("expected", expected.as_str()),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(htmx.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        htmx.headers().get("hx-refresh").unwrap().to_str().unwrap(),
        "true"
    );

    // `auto` is system-only, and todo has no read state.
    let auto = client
        .post(format!("{base}/box/box-103-auto/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .form(&[("section", "anomaly"), ("status", "auto")])
        .send()
        .await
        .unwrap();
    assert_eq!(auto.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert!(auto.text().await.unwrap().contains("system state"));

    let todo_read = client
        .post(format!("{base}/box/box-104-todo/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .form(&[("section", "todo"), ("status", "read")])
        .send()
        .await
        .unwrap();
    assert_eq!(todo_read.status(), StatusCode::UNPROCESSABLE_ENTITY);

    // The UI's todo action is resolve/reopen only; resolving a todo persists.
    let expected = revision(dir.path(), "box-104-todo");
    let todo_resolve = client
        .post(format!("{base}/box/box-104-todo/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .form(&[
            ("section", "todo"),
            ("status", "resolved"),
            ("expected", expected.as_str()),
            ("target", "box-104-todo-0"),
            ("return_to", "/?section=todo"),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(todo_resolve.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        todo_resolve
            .headers()
            .get(reqwest::header::LOCATION)
            .unwrap()
            .to_str()
            .unwrap(),
        "/?section=todo"
    );
    let file = fs::read_to_string(dir.path().join("wca-box/box.jsonl")).unwrap();
    let line = file
        .lines()
        .find(|line| line.contains("box-104-todo"))
        .expect("the todo entry must still be in the box file");
    assert!(line.contains("\"status\":\"resolved\""));

    // A crafted return_to cannot redirect off-site.
    let expected = revision(dir.path(), "box-101-read");
    let offsite = client
        .post(format!("{base}/box/box-101-read/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .form(&[
            ("section", "anomaly"),
            ("status", "resolved"),
            ("expected", expected.as_str()),
            ("return_to", "//evil.example/"),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(offsite.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        offsite
            .headers()
            .get(reqwest::header::LOCATION)
            .unwrap()
            .to_str()
            .unwrap(),
        "/?section=anomaly"
    );

    let missing = client
        .post(format!("{base}/box/box-nope/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .form(&[
            ("section", "anomaly"),
            ("status", "resolved"),
            ("expected", "0"),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);

    let no_csrf = client
        .post(format!("{base}/box/box-101-read/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .form(&[("section", "anomaly"), ("status", "resolved")])
        .send()
        .await
        .unwrap();
    assert_eq!(no_csrf.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn box_status_requires_expected_and_rejects_a_stale_revision() {
    let (base, _authority, dir, _state) = start().await;
    let (client, cookie) = signed_in(&base).await;
    let root = dir.path();

    // The rendered page carries the revision the form must send back.
    let page = client
        .get(format!("{base}/?section=anomaly&status=open"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(page.contains("name=\"expected\""));
    let current = revision(root, "box-100-open");
    assert!(page.contains(&format!("value=\"{current}\"")));

    // A crafted direct POST with no expected revision is rejected before any
    // write, not silently accepted because it skipped the rendered form.
    let no_expected = client
        .post(format!("{base}/box/box-100-open/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .form(&[("section", "anomaly"), ("status", "resolved")])
        .send()
        .await
        .unwrap();
    assert_eq!(no_expected.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert!(no_expected
        .text()
        .await
        .unwrap()
        .contains("revision is required"));
    assert_eq!(stored_entry(root, "box-100-open")["status"], json!("open"));

    // Another tab resolves the entry after this page read it.
    mailbox::run(
        root.to_str().unwrap(),
        &BoxOp::Set {
            id: "box-100-open".to_string(),
            status: "resolved".to_string(),
            expected: Some(current.clone()),
            by: Some("other-tab".to_string()),
            note: None,
            now: None,
        },
    )
    .unwrap();
    let resolved_at = stored_entry(root, "box-100-open")["resolvedAt"].clone();
    assert!(resolved_at.is_string());

    // The old page's POST is a conflict: 409 and the resolved evidence stays.
    let stale = client
        .post(format!("{base}/box/box-100-open/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .form(&[
            ("section", "anomaly"),
            ("status", "open"),
            ("expected", current.as_str()),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    let stale_body = stale.text().await.unwrap();
    assert!(stale_body.contains("changed since this page was loaded"));
    assert!(stale_body.contains("nothing was written"));
    let untouched = stored_entry(root, "box-100-open");
    assert_eq!(untouched["status"], json!("resolved"));
    assert_eq!(untouched["resolvedAt"], resolved_at);
    assert!(untouched.get("reopenedAt").is_none());

    // A fresh page revision succeeds and reopens the entry.
    let fresh = revision(root, "box-100-open");
    let reopen = client
        .post(format!("{base}/box/box-100-open/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .form(&[
            ("section", "anomaly"),
            ("status", "open"),
            ("expected", fresh.as_str()),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(reopen.status(), StatusCode::SEE_OTHER);
    assert_eq!(stored_entry(root, "box-100-open")["status"], json!("open"));

    // Two tabs sharing one revision: the first write wins, the second is a
    // conflict and cannot undo it.
    let shared = revision(root, "box-100-open");
    let first = client
        .post(format!("{base}/box/box-100-open/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .form(&[
            ("section", "anomaly"),
            ("status", "resolved"),
            ("expected", shared.as_str()),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::SEE_OTHER);
    let second = client
        .post(format!("{base}/box/box-100-open/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .form(&[
            ("section", "anomaly"),
            ("status", "open"),
            ("expected", shared.as_str()),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(second.status(), StatusCode::CONFLICT);
    let winner = stored_entry(root, "box-100-open");
    assert_eq!(winner["status"], json!("resolved"));
    assert!(winner["resolvedAt"].is_string());
}

#[tokio::test]
async fn box_stale_snapshot_is_flagged_and_read_only() {
    let (base, _authority, dir, _state) = start().await;
    let (client, cookie) = signed_in(&base).await;
    // An open anomaly past the expiry window makes the core try the lock;
    // a live lock makes it return the pre-lock snapshot as stale.
    let file = dir.path().join("wca-box/box.jsonl");
    let mut text = fs::read_to_string(&file).unwrap();
    text.push_str(&format!(
        "{}\n",
        json!({
            "id": "box-106-expired",
            "kind": "anomaly",
            "status": "open",
            "title": "Expired candidate",
            "detail": "Old enough that the sweep wants the lock.",
            "project": "tools/wheelchair-agent",
            "source": "spv",
            "createdAt": "2020-01-01T00:00:00Z"
        })
    ));
    fs::write(&file, text).unwrap();
    let root = dir.path().to_str().unwrap();
    fs::write(
        mailbox::lock_path(root),
        format!("{}\n", std::process::id()),
    )
    .unwrap();

    let body = client
        .get(format!("{base}/?section=anomaly&status=all"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(body.contains("data-wca-stale=\"true\""));
    assert!(body.contains("The box lock is busy"));
    assert!(body.contains("Status actions are paused"));
    assert!(body.contains("data-wca-stale-hint"));
    assert!(body.contains("Expired candidate"));
    assert!(!body.contains("wca-box-action"));
    assert!(!body.contains("name=\"status\""));
}

#[tokio::test]
async fn box_empty_sections_use_their_own_copy() {
    let (base, _authority, dir, _state) = start().await;
    let (client, cookie) = signed_in(&base).await;
    fs::write(dir.path().join("wca-box/box.jsonl"), "").unwrap();

    let anomaly = client
        .get(format!("{base}/?section=anomaly"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(anomaly.contains("No runtime anomalies."));

    let todo = client
        .get(format!("{base}/?section=todo"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(todo.contains("No todo items."));
}

#[tokio::test]
async fn box_status_failures_target_the_page_banner() {
    let (base, _authority, _dir, _state) = start().await;
    let (client, cookie) = signed_in(&base).await;

    let page = client
        .get(format!("{base}/?section=todo"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(page.contains("id=\"box-form-error\""));

    // A form without a section cannot target its row; the response must land
    // in the page-level banner instead of a nonexistent row id.
    let no_section = client
        .post(format!("{base}/box/box-104-todo/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .header("HX-Request", "true")
        .form(&[("status", "resolved")])
        .send()
        .await
        .unwrap();
    assert_eq!(no_section.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        no_section
            .headers()
            .get("hx-retarget")
            .unwrap()
            .to_str()
            .unwrap(),
        "#box-form-error"
    );
    assert!(no_section
        .text()
        .await
        .unwrap()
        .contains("Status not changed"));
}

#[tokio::test]
async fn box_corruption_is_a_banner_not_a_crash() {
    let (base, _authority, dir, _state) = start().await;
    let (client, cookie) = signed_in(&base).await;
    fs::write(dir.path().join("wca-box/box.jsonl"), "{not json\n").unwrap();

    let response = client
        .get(format!("{base}/?section=anomaly"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.text().await.unwrap();
    assert!(body.contains("Could not read wca-box"));
    assert!(body.contains("corrupt"));

    // The inbox is a separate store: a broken box file must not hide it.
    let inbox = client
        .get(format!("{base}/?status=all"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(inbox.status(), StatusCode::OK);
    let inbox_body = inbox.text().await.unwrap();
    assert!(inbox_body.contains("Fix"));
    assert!(inbox_body.contains("escaping"));

    let write = client
        .post(format!("{base}/box/box-100-open/status"))
        .header(reqwest::header::COOKIE, &cookie)
        .header("x-wca-request", "1")
        .form(&[
            ("section", "anomaly"),
            ("status", "resolved"),
            ("expected", "0"),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(write.status(), StatusCode::INTERNAL_SERVER_ERROR);
}

#[tokio::test]
async fn dispatch_ledger_groups_fields_and_degrades() {
    let (base, _authority, dir, _state) = start().await;
    let (client, cookie) = signed_in(&base).await;
    let path = dir.path().join("dispatch.db");

    // Missing file: 200 with a banner, and no file is created.
    let response = client
        .get(format!("{base}/dispatches"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.text().await.unwrap();
    assert!(body.contains("data-dispatch-issue=\"missing\""));
    assert!(body.contains("dispatch.db was not found"));
    assert!(!path.exists());

    // Empty file: 200 with its own banner, still empty afterwards.
    fs::write(&path, b"").unwrap();
    let response = client
        .get(format!("{base}/dispatches"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.text().await.unwrap();
    assert!(body.contains("data-dispatch-issue=\"empty\""));
    assert!(body.contains("empty file"));
    assert_eq!(fs::metadata(&path).unwrap().len(), 0);

    // Corrupt file: 200 with an error banner, bytes untouched.
    fs::write(&path, b"this is not sqlite").unwrap();
    let response = client
        .get(format!("{base}/dispatches"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.text().await.unwrap();
    assert!(body.contains("data-dispatch-issue=\"unreadable\""));
    assert!(body.contains("Could not read dispatch.db"));
    assert_eq!(fs::read(&path).unwrap(), b"this is not sqlite");

    // Empty dispatch table: 200 with the no-rows message, not an issue banner.
    fs::remove_file(&path).unwrap();
    write_empty_dispatch_db(dir.path());
    let response = client
        .get(format!("{base}/dispatches"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.text().await.unwrap();
    assert!(!body.contains("data-dispatch-issue"));
    assert!(body.contains("class=\"wca-empty\""));
    assert!(body.contains("There are no dispatches in dispatch.db yet."));

    // Valid ledger: project -> thread -> card grouping and field rendering.
    fs::remove_file(&path).unwrap();
    remove_dispatch_sidecars(dir.path());
    write_dispatch_db(dir.path());
    remove_dispatch_sidecars(dir.path());
    assert!(!dir.path().join("dispatch.db-wal").exists());
    assert!(!dir.path().join("dispatch.db-shm").exists());
    let before = fs::read(&path).unwrap();
    let response = client
        .get(format!("{base}/dispatches"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.text().await.unwrap();
    assert!(body.contains("href=\"/dispatches\""));
    let alpha = body.find("data-project=\"alpha\"").unwrap();
    let beta = body.find("data-project=\"beta\"").unwrap();
    assert!(alpha < beta, "projects must be sorted alphabetically");
    let thread_a = body.find("data-thread=\"thread-a\"").unwrap();
    let thread_b = body.find("data-thread=\"thread-b\"").unwrap();
    assert!(thread_a < thread_b);
    let d1 = body.find("data-dispatch-id=\"d-001\"").unwrap();
    let d2 = body.find("data-dispatch-id=\"d-002\"").unwrap();
    let d3 = body.find("data-dispatch-id=\"d-003\"").unwrap();
    assert!(
        thread_a < d2 && d2 < d1 && d1 < thread_b && thread_b < d3,
        "threads and newest-updated cards must be ordered"
    );
    let d2_end = d2 + body[d2..].find("</article>").unwrap();
    let card2 = &body[d2..d2_end];
    assert!(card2.contains("data-dispatch-state=\"done\""));
    assert!(card2.contains("data-tone=\"success\""));
    assert!(card2.contains("<h5 class=\"wca-letter-title\">d-002</h5>"));
    assert!(card2.contains("<dt>Ticket</dt>"));
    assert!(card2.contains("T-42"));
    assert!(card2.contains("<dt>Parent dispatch</dt>"));
    assert!(card2.contains("d-001"));
    let d1_end = d1 + body[d1..].find("</article>").unwrap();
    let card1 = &body[d1..d1_end];
    assert!(card1.contains("data-tone=\"info\""));
    assert!(!card1.contains("<dt>Ticket</dt>"));
    assert!(!card1.contains("<dt>Parent dispatch</dt>"));
    assert!(!body.contains("<script>alert(1)</script>"));
    assert!(body.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert!(
        dir.path().join("dispatch.db-wal").exists() && dir.path().join("dispatch.db-shm").exists(),
        "a WAL read leaves both sidecars behind"
    );
    assert_eq!(
        fs::read(&path).unwrap(),
        before,
        "reading must not rewrite the main ledger file"
    );

    // Explicit Chinese rendering keeps the same fields.
    let zh = client
        .get(format!("{base}/dispatches?lang=zh"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(zh.contains("派单"));
    assert!(zh.contains("对方票号"));
}

#[cfg(unix)]
#[tokio::test]
async fn dispatch_ledger_readonly_data_root_degrades() {
    use std::os::unix::fs::PermissionsExt;

    let (base, _authority, dir, _state) = start().await;
    let (client, cookie) = signed_in(&base).await;
    write_dispatch_db(dir.path());
    remove_dispatch_sidecars(dir.path());
    let original = fs::metadata(dir.path()).unwrap().permissions();
    let mut readonly = original.clone();
    readonly.set_mode(0o555);
    fs::set_permissions(dir.path(), readonly).unwrap();

    let response = client
        .get(format!("{base}/dispatches"))
        .header(reqwest::header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();

    fs::set_permissions(dir.path(), original).unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.text().await.unwrap();
    assert!(body.contains("data-dispatch-issue=\"unreadable\""));
    assert!(body.contains("Could not read dispatch.db"));
    assert!(!dir.path().join("dispatch.db-wal").exists());
    assert!(!dir.path().join("dispatch.db-shm").exists());
}
