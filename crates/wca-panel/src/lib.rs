//! The read-only SSR inbox panel.
//!
//! The panel is a separate local process from the dsh webui. It serves one
//! inbox page and a couple of htmx partials; all state lives in the existing
//! inbox JSON files, which are read and never written here.

pub mod auth;
pub mod inbox;
pub mod render;

use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::State;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{HeaderValue, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::get;
use axum::{middleware, Router};
use chrono::Local;
use maud::Markup;
use tower_http::compression::CompressionLayer;

pub use inbox::{read_item, read_items, resolve_data_root, resolve_inbox_root, Item};

/// Extracted verbatim from `webui/src/css-head.js` + `webui/src/css-tail.js`.
/// `tests/css_drift.rs` is the gate that keeps this copy identical while the
/// webui bundle still exists.
pub const PANEL_CSS: &str = include_str!("../assets/panel.css");
/// The only panel-local CSS: host theme tokens, a body reset, and the small
/// htmx detail-container glue. It does not restyle the existing components.
pub const TOKENS_CSS: &str = include_str!("../assets/tokens.css");
/// Vendored htmx 2.0.4 with its BSD-2-Clause header prepended.
pub const HTMX_JS: &str = include_str!("../assets/htmx.min.js");

#[derive(Clone)]
pub struct AppState {
    pub token: Arc<str>,
    pub inbox_root: PathBuf,
    /// Exact `host:port` this process was started with; cookies from another
    /// authority (for example a previous port) do not authenticate.
    pub authority: Arc<str>,
}

impl AppState {
    pub fn new(
        token: impl Into<String>,
        inbox_root: PathBuf,
        authority: impl Into<String>,
    ) -> Self {
        Self {
            token: Arc::from(token.into()),
            inbox_root,
            authority: Arc::from(authority.into()),
        }
    }
}

fn html_response(status: StatusCode, label: &str, markup: Markup) -> Response {
    let html = markup.into_string();
    eprintln!(
        "[panel] {label} -> {} ({} bytes)",
        status.as_u16(),
        html.len()
    );
    let mut response = (status, Html(html)).into_response();
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        axum::http::header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

fn server_error(error: std::io::Error) -> Response {
    eprintln!("[panel] inbox read failed: {error}");
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        "panel could not read the inbox\n",
    )
        .into_response()
}

async fn index(State(state): State<AppState>) -> Response {
    match read_items(&state.inbox_root) {
        Ok(items) => html_response(
            StatusCode::OK,
            "GET /",
            render::index_page(&items, Local::now()),
        ),
        Err(error) => server_error(error),
    }
}

async fn item_page(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Response {
    match read_item(&state.inbox_root, &id) {
        Ok(Some(item)) => html_response(
            StatusCode::OK,
            &format!("GET /items/{id}"),
            render::item_page(&item),
        ),
        Ok(None) => html_response(
            StatusCode::NOT_FOUND,
            &format!("GET /items/{id}"),
            render::not_found_page(),
        ),
        Err(error) => server_error(error),
    }
}

async fn item_body(
    State(state): State<AppState>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Response {
    match read_item(&state.inbox_root, &id) {
        Ok(Some(item)) => html_response(
            StatusCode::OK,
            &format!("GET /items/{id}/body"),
            render::item_body(&item),
        ),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            [(
                CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            )],
            "找不到这封信\n",
        )
            .into_response(),
        Err(error) => server_error(error),
    }
}

fn static_asset(body: &'static str, content_type: HeaderValue) -> Response {
    let mut response = body.into_response();
    response.headers_mut().insert(CONTENT_TYPE, content_type);
    response.headers_mut().insert(
        CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    response.headers_mut().insert(
        axum::http::header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

async fn panel_css() -> Response {
    static_asset(
        PANEL_CSS,
        HeaderValue::from_static("text/css; charset=utf-8"),
    )
}

async fn tokens_css() -> Response {
    static_asset(
        TOKENS_CSS,
        HeaderValue::from_static("text/css; charset=utf-8"),
    )
}

async fn htmx_js() -> Response {
    static_asset(
        HTMX_JS,
        HeaderValue::from_static("text/javascript; charset=utf-8"),
    )
}

async fn not_found() -> Response {
    html_response(StatusCode::NOT_FOUND, "fallback", render::not_found_page())
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/items/{id}", get(item_page))
        .route("/items/{id}/body", get(item_body))
        .route("/assets/panel.css", get(panel_css))
        .route("/assets/tokens.css", get(tokens_css))
        .route("/assets/htmx.min.js", get(htmx_js))
        .fallback(not_found)
        .with_state(state.clone())
        .layer(middleware::from_fn_with_state(state.clone(), auth::auth))
        .layer(middleware::from_fn(auth::csrf))
        .layer(CompressionLayer::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assets_are_embedded_and_htmx_is_labelled() {
        assert!(PANEL_CSS.contains(".wca-page"));
        assert!(TOKENS_CSS.contains("--dsw-alias-bg-base"));
        assert!(HTMX_JS.starts_with("/*! htmx 2.0.4"));
    }
}
