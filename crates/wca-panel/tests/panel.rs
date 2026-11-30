use std::fs;
use std::path::Path;

use reqwest::redirect::Policy;
use reqwest::{Client, StatusCode};
use serde_json::json;
use tempfile::TempDir;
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
            "body": "First paragraph with <script>alert(1)</script>.\n\nSecond paragraph.",
            "createdAt": "2026-11-30T10:00:00Z",
            "at": "2026-11-30T10:00:00Z",
            "review": [{"kind": "issue", "body": "needs work", "at": "2026-11-30T11:00:00Z"}]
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
    (dir, inbox)
}

async fn start() -> (String, String, TempDir, AppState) {
    let (dir, inbox) = fixture();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let authority = listener.local_addr().unwrap().to_string();
    let state = AppState::new(TOKEN, inbox, authority.clone());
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
        .get(format!("{base}/"))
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
    let html = response.text().await.unwrap();
    assert!(html.contains("wheelchair-agent"));
    assert!(html.contains("Fix &lt;b&gt;HTML&lt;/b&gt; escaping"));
    assert!(!html.contains("<script>alert(1)</script>"));
    assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert!(html.contains("data-status=\"issue\""));
    assert!(html.contains("data-tone=\"danger\""));
    assert!(html.contains("Migration direction"));
    assert!(html.contains("线程：spv:rust-webui"));
    assert!(html.contains("Legacy item"));
    assert!(html.contains("Unsafe link"));
    assert!(!html.contains("javascript:alert(1)"));
    assert!(html.contains("data-status=\"pending\""));
    assert!(html.contains("hx-get=\"/items/nihaoWX-wheelchair-agent-7/body\""));
    assert!(html.contains("hx-target=\"#inbox-detail\""));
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
