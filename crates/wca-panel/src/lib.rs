//! The SSR panel: the Box (inbox, anomaly and todo), settings, hooks and projects.
//!
//! The panel is a separate local process from the dsh webui. Its data plane is
//! the existing JSON files; settings validation is delegated to `wca-core`.
//! The writes are one settings save, one inbox review entry, and one
//! `wca-box` status transition.

pub mod auth;
pub mod box_render;
pub mod box_view;
mod copy;
mod credential;
pub mod dispatch;
mod filters;
pub mod hooks;
pub mod inbox;
mod markdown;
pub mod pages;
pub mod projects;
pub mod render;
pub mod review;
pub mod settings;
pub mod store;

use copy::Lang;

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::{Path, Query, RawForm, State};
use axum::http::header::{ACCEPT_LANGUAGE, CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{middleware, Router};
use chrono::Local;
use maud::{html, Markup};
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
pub const PANEL_JS: &str = include_str!("../assets/panel.js");

#[derive(Clone)]
pub struct AppState {
    pub token: Arc<str>,
    pub data_root: PathBuf,
    pub inbox_root: PathBuf,
    /// Exact `host:port` this process was started with; cookies from another
    /// authority (for example a previous port) do not authenticate.
    pub authority: Arc<str>,
}

impl AppState {
    pub fn new(
        token: impl Into<String>,
        data_root: PathBuf,
        inbox_root: PathBuf,
        authority: impl Into<String>,
    ) -> Self {
        Self {
            token: Arc::from(token.into()),
            data_root,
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
    response.headers_mut().insert(
        axum::http::header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*; base-uri 'none'; form-action 'self'",
        ),
    );
    response
}

fn server_error(error: std::io::Error, lang: Lang) -> Response {
    eprintln!("[panel] inbox read failed: {error}");
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        format!("{}\n", lang.text("error.readInbox")),
    )
        .into_response()
}

fn page_error(title: &str, message: &str, lang: Lang) -> Response {
    html_response(
        StatusCode::INTERNAL_SERVER_ERROR,
        "page error",
        pages::error_page(title, message, lang),
    )
}

/// The DOM key the htmx error response targets. The form carries the same key
/// the card used, so hand-edited ids and duplicate ids stay addressable. When
/// the form is missing or malformed there is no row to target; the caller
/// falls back to the page-level banner.
fn card_error_target(form: &BTreeMap<String, String>) -> Option<String> {
    form.get("target")
        .filter(|value| box_render::valid_key(value))
        .map(|value| format!("#box-error-{value}"))
}

fn request_lang(headers: &HeaderMap, query: Option<&HashMap<String, String>>) -> Lang {
    let explicit = query
        .and_then(|query| query.get("lang"))
        .map(String::as_str);
    let accept = headers
        .get(ACCEPT_LANGUAGE)
        .and_then(|value| value.to_str().ok());
    Lang::resolve(explicit, accept)
}

fn form_lang(form: &BTreeMap<String, String>, headers: &HeaderMap) -> Lang {
    let explicit = form.get("lang").map(String::as_str);
    let accept = headers
        .get(ACCEPT_LANGUAGE)
        .and_then(|value| value.to_str().ok());
    Lang::resolve(explicit, accept)
}

/// The shell settings, tolerant of a broken settings file: the panel itself
/// must still render so the user can open the settings page and fix it.
fn shell_settings(data_root: &std::path::Path) -> (String, String, u16) {
    match settings::load(data_root, Lang::english()) {
        Ok(view) => (view.webui_style(), view.spv_surface(), view.spv_web_port()),
        Err(_) => ("fluid".to_string(), "tui".to_string(), 3081),
    }
}

fn parse_form(body: &[u8]) -> Result<BTreeMap<String, String>, String> {
    serde_urlencoded::from_bytes::<BTreeMap<String, String>>(body)
        .map_err(|error| format!("invalid urlencoded form: {error}"))
}

fn is_htmx(headers: &HeaderMap) -> bool {
    headers
        .get("hx-request")
        .and_then(|value| value.to_str().ok())
        == Some("true")
}

fn set_hx(response: &mut Response, retarget: Option<&str>, reswap: Option<&str>) {
    if let Some(retarget) = retarget {
        if let Ok(value) = HeaderValue::from_str(retarget) {
            response.headers_mut().insert("hx-retarget", value);
        }
    }
    if let Some(reswap) = reswap {
        if let Ok(value) = HeaderValue::from_str(reswap) {
            response.headers_mut().insert("hx-reswap", value);
        }
    }
}

async fn index(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let lang = request_lang(&headers, Some(&query));
    let (style, _, _) = shell_settings(&state.data_root);
    let section = box_view::Section::parse(query.get("section").map(String::as_str));
    let items = if section == box_view::Section::Inbox {
        match read_items(&state.inbox_root) {
            Ok(items) => items,
            Err(error) => return server_error(error, lang),
        }
    } else {
        // A broken inbox must not take the anomaly/todo sections down with it.
        read_items(&state.inbox_root).unwrap_or_default()
    };
    let filters = filters::Filters::parse(&query, &items);
    let box_filter = box_view::BoxFilter::parse(section, query.get("status").map(String::as_str));
    // The inbox is the panel's primary page and must not wait on the box
    // lock (a writer may hold it for up to ten seconds). Its tab counts are
    // therefore omitted; the anomaly and todo pages load the box themselves.
    let (snapshot, box_error) = if section == box_view::Section::Inbox {
        (None, None)
    } else {
        let data_root = state.data_root.clone();
        match tokio::task::spawn_blocking(move || box_view::load(&data_root)).await {
            Ok(Ok(snapshot)) => (Some(snapshot), None),
            Ok(Err(error)) => {
                eprintln!("[panel] wca-box read failed: {error}");
                (Some(box_view::Snapshot::default()), Some(error))
            }
            Err(error) => {
                let message = format!("wca-box read task failed: {error}");
                eprintln!("[panel] {message}");
                (Some(box_view::Snapshot::default()), Some(message))
            }
        }
    };
    html_response(
        StatusCode::OK,
        "GET /",
        box_render::box_page(
            &items,
            snapshot.as_ref(),
            box_error.as_deref(),
            section,
            &filters,
            box_filter,
            Local::now(),
            lang,
            &style,
        ),
    )
}

async fn box_status(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    RawForm(body): RawForm,
) -> Response {
    let htmx = is_htmx(&headers);
    let form = match parse_form(&body) {
        Ok(form) => form,
        Err(message) => {
            let lang = request_lang(&headers, None);
            if htmx {
                let mut response = html_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "POST /box/{id}/status",
                    box_render::form_error_banner(&message),
                );
                set_hx(&mut response, Some("#box-form-error"), Some("innerHTML"));
                return response;
            }
            return page_error(lang.text("error.badForm"), &message, lang);
        }
    };
    let target = card_error_target(&form);
    let lang = form_lang(&form, &headers);
    let section = match form.get("section").map(String::as_str) {
        Some("anomaly") => box_view::Section::Anomaly,
        Some("todo") => box_view::Section::Todo,
        _ => {
            let message = lang.text("box.statusFailed").to_string();
            if htmx {
                let mut response = html_response(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "POST /box/{id}/status",
                    box_render::form_error_banner(&message),
                );
                set_hx(&mut response, Some("#box-form-error"), Some("innerHTML"));
                return response;
            }
            return html_response(
                StatusCode::UNPROCESSABLE_ENTITY,
                "POST /box/{id}/status",
                pages::error_page(lang.text("box.statusFailed"), &message, lang),
            );
        }
    };
    let status = form.get("status").map(String::as_str).unwrap_or_default();
    let expected = form.get("expected").map(String::as_str).unwrap_or_default();
    let return_to = form
        .get("return_to")
        .and_then(|value| box_view::safe_return(value))
        .map(str::to_string)
        .unwrap_or_else(|| match section {
            box_view::Section::Anomaly => "/?section=anomaly".to_string(),
            box_view::Section::Todo => "/?section=todo".to_string(),
            box_view::Section::Inbox => "/".to_string(),
        });
    let data_root = state.data_root.clone();
    let target_id = id.clone();
    let target_status = status.to_string();
    let target_expected = expected.to_string();
    let result = tokio::task::spawn_blocking(move || {
        box_view::set_status(
            &data_root,
            section,
            &target_id,
            &target_status,
            &target_expected,
        )
    })
    .await;
    let result = match result {
        Ok(result) => result,
        Err(error) => Err(wca_core::mailbox::BoxError::invalid(format!(
            "the box write task failed: {error}"
        ))),
    };
    match result {
        Ok(()) => {
            if htmx {
                // The status is also reflected in the section and filter counts,
                // which live outside this row, so repaint the whole page.
                let mut response = StatusCode::NO_CONTENT.into_response();
                response
                    .headers_mut()
                    .insert("hx-refresh", HeaderValue::from_static("true"));
                response
            } else {
                Redirect::to(&return_to).into_response()
            }
        }
        Err(error) => {
            let status_code = match error.code.as_str() {
                "not_found" => StatusCode::NOT_FOUND,
                "invalid_request" => StatusCode::UNPROCESSABLE_ENTITY,
                "conflict" | "busy" => StatusCode::CONFLICT,
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            };
            if htmx {
                let markup = if target.is_some() {
                    pages::review_error(&error.message)
                } else {
                    box_render::form_error_banner(&error.message)
                };
                let mut response = html_response(status_code, "POST /box/{id}/status", markup);
                set_hx(
                    &mut response,
                    Some(target.as_deref().unwrap_or("#box-form-error")),
                    Some("innerHTML"),
                );
                response
            } else {
                html_response(
                    status_code,
                    "POST /box/{id}/status",
                    pages::error_page(lang.text("box.statusFailed"), &error.message, lang),
                )
            }
        }
    }
}

async fn item_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Response {
    let lang = request_lang(&headers, Some(&query));
    let (style, _, _) = shell_settings(&state.data_root);
    match read_item(&state.inbox_root, &id) {
        Ok(Some(item)) => html_response(
            StatusCode::OK,
            &format!("GET /items/{id}"),
            render::item_page(&item, &state.data_root, lang, &style),
        ),
        Ok(None) => html_response(
            StatusCode::NOT_FOUND,
            &format!("GET /items/{id}"),
            render::not_found_page(lang, &style),
        ),
        Err(error) => server_error(error, lang),
    }
}

async fn item_body(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Response {
    let lang = request_lang(&headers, Some(&query));
    match read_item(&state.inbox_root, &id) {
        Ok(Some(item)) => html_response(
            StatusCode::OK,
            &format!("GET /items/{id}/body"),
            render::item_body(&item, &state.data_root, lang),
        ),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            [(
                CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            )],
            format!("{}\n", lang.text("notFound.letter")),
        )
            .into_response(),
        Err(error) => server_error(error, lang),
    }
}

async fn settings_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let lang = request_lang(&headers, Some(&query));
    let view = match settings::load(&state.data_root, lang) {
        Ok(view) => view,
        Err(error) => return page_error(lang.text("feature.settings.title"), &error, lang),
    };
    let (message, tone) = if query.contains_key("saved") {
        (
            lang.format(
                "settings.saved",
                &[("revision", &view.revision.to_string())],
            ),
            "success",
        )
    } else if view.file_state == "missing" {
        (lang.text("settings.banner.missing").to_string(), "")
    } else {
        (lang.text("settings.status.initial").to_string(), "")
    };
    let style = view.webui_style();
    html_response(
        StatusCode::OK,
        "GET /settings",
        pages::settings_page(&view, &message, tone, lang, &style),
    )
}

async fn settings_save(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawForm(body): RawForm,
) -> Response {
    let htmx = is_htmx(&headers);
    let form = match parse_form(&body) {
        Ok(form) => form,
        Err(message) => {
            let lang = request_lang(&headers, None);
            return page_error(lang.text("feature.settings.title"), &message, lang);
        }
    };
    let lang = form_lang(&form, &headers);
    match settings::save(&state.data_root, &form, lang) {
        Ok(view) => {
            let message = lang.format(
                "settings.saved",
                &[("revision", &view.revision.to_string())],
            );
            let style = view.webui_style();
            if htmx {
                // The style attribute lives on `.wca-page`, outside
                // `#settings-form`; swapping the whole body is the only way
                // htmx can repaint the page as the newly saved style.
                let mut response = html_response(
                    StatusCode::OK,
                    "POST /settings",
                    pages::settings_body(&view, &message, "success", lang, &style),
                );
                set_hx(&mut response, Some("body"), Some("innerHTML"));
                response
            } else {
                Redirect::to(&format!(
                    "/settings?saved=1&lang={}",
                    if lang.is_zh() { "zh" } else { "en" }
                ))
                .into_response()
            }
        }
        Err(error) => {
            let status = match error {
                settings::SaveError::Conflict(_) => StatusCode::CONFLICT,
                settings::SaveError::Invalid(_) => StatusCode::UNPROCESSABLE_ENTITY,
                settings::SaveError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
            };
            let message = error.message(lang);
            let tone = error.tone();
            if htmx {
                // The tone lives on `#settings-status` itself, so a fragment
                // swap could show the text but not its warning/error color.
                // Repaint the page the same way a successful save does.
                match settings::load(&state.data_root, lang) {
                    Ok(view) => {
                        let style = view.webui_style();
                        let mut response = html_response(
                            status,
                            "POST /settings",
                            pages::settings_body(&view, &message, tone, lang, &style),
                        );
                        set_hx(&mut response, Some("body"), Some("innerHTML"));
                        response
                    }
                    Err(load_error) => {
                        page_error(lang.text("feature.settings.title"), &load_error, lang)
                    }
                }
            } else {
                match settings::load(&state.data_root, lang) {
                    Ok(view) => {
                        let style = view.webui_style();
                        html_response(
                            status,
                            "POST /settings",
                            pages::settings_page(&view, &message, tone, lang, &style),
                        )
                    }
                    Err(load_error) => {
                        page_error(lang.text("feature.settings.title"), &load_error, lang)
                    }
                }
            }
        }
    }
}

async fn hooks_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let lang = request_lang(&headers, Some(&query));
    let (style, _, _) = shell_settings(&state.data_root);
    let view = hooks::load(&state.data_root, lang);
    html_response(
        StatusCode::OK,
        "GET /hooks",
        pages::hooks_page(&view, lang, &style),
    )
}

async fn projects_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let lang = request_lang(&headers, Some(&query));
    let (style, surface, port) = shell_settings(&state.data_root);
    let data_root = state.data_root.clone();
    match tokio::task::spawn_blocking(move || projects::load(&data_root, lang, &surface, port))
        .await
    {
        Ok(view) => html_response(
            StatusCode::OK,
            "GET /projects",
            pages::projects_page(&view, lang, &style),
        ),
        Err(error) => page_error(
            lang.text("feature.projects.title"),
            &format!("background task failed: {error}"),
            lang,
        ),
    }
}

async fn dispatches_page(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let lang = request_lang(&headers, Some(&query));
    let (style, _, _) = shell_settings(&state.data_root);
    let data_root = state.data_root.clone();
    let view = match tokio::task::spawn_blocking(move || dispatch::load(&data_root)).await {
        Ok(view) => view,
        Err(error) => {
            let reason = format!("background task failed: {error}");
            eprintln!("[panel] dispatch read failed: {reason}");
            dispatch::DispatchView {
                rows: Vec::new(),
                issue: Some(dispatch::LedgerIssue::Unreadable(reason)),
            }
        }
    };
    html_response(
        StatusCode::OK,
        "GET /dispatches",
        pages::dispatches_page(&view, lang, &style),
    )
}

async fn review_submit(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    RawForm(body): RawForm,
) -> Response {
    let htmx = is_htmx(&headers);
    let form = match parse_form(&body) {
        Ok(form) => form,
        Err(message) => {
            let lang = request_lang(&headers, None);
            return page_error(lang.text("error.badForm"), &message, lang);
        }
    };
    let lang = form_lang(&form, &headers);
    let kind = form.get("kind").map(String::as_str).unwrap_or_default();
    let note = form.get("note").map(String::as_str).unwrap_or_default();
    match review::append(&state.inbox_root, &id, kind, note, lang) {
        Ok(written) => {
            // Both decisions need a durable hand-off: issue delivers the one
            // notice, approve fires `inbox.approved` and forwards. The file
            // name is the idempotency key; a retry overwrites it.
            let decided_kind = if kind.trim() == "approve" {
                "approve"
            } else {
                "issue"
            };
            if let Err(message) = credential::write(
                &state.data_root,
                &written.item,
                written.index,
                decided_kind,
                note.trim(),
                &written.at,
                lang,
            ) {
                return page_error(
                    lang.text("review.queuedFailed"),
                    &lang.format("review.queuedFailedDetail", &[("error", &message)]),
                    lang,
                );
            }
            let item = written.item;
            if htmx {
                let from_card = headers
                    .get("HX-Target")
                    .and_then(|value| value.to_str().ok())
                    .is_some_and(|value| value.starts_with("item-"));
                let markup = if from_card {
                    render::card(&item, lang)
                } else {
                    html! {
                        (render::full_card(&item, &state.data_root, lang))
                        (render::card_oob(&item, lang))
                    }
                };
                html_response(StatusCode::OK, "POST /items/{id}/review", markup)
            } else {
                Redirect::to(&format!(
                    "/items/{id}?lang={}",
                    if lang.is_zh() { "zh" } else { "en" }
                ))
                .into_response()
            }
        }
        Err(error) => {
            let status = match error {
                review::ReviewError::NotFound => StatusCode::NOT_FOUND,
                review::ReviewError::Locked => StatusCode::CONFLICT,
                review::ReviewError::Invalid(_) => StatusCode::UNPROCESSABLE_ENTITY,
                review::ReviewError::Inconsistent(_) | review::ReviewError::Io(_) => {
                    StatusCode::INTERNAL_SERVER_ERROR
                }
            };
            let message = error.message(lang);
            if htmx {
                let mut response = html_response(
                    status,
                    "POST /items/{id}/review",
                    pages::review_error(&message),
                );
                set_hx(
                    &mut response,
                    Some(&format!("#review-error-{id}")),
                    Some("innerHTML"),
                );
                response
            } else {
                html_response(
                    status,
                    "POST /items/{id}/review",
                    pages::error_page(lang.text("review.failed"), &message, lang),
                )
            }
        }
    }
}

fn static_asset(body: &'static str, content_type: HeaderValue) -> Response {
    let mut response = body.into_response();
    response.headers_mut().insert(CONTENT_TYPE, content_type);
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
    response.headers_mut().insert(
        axum::http::header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response.headers_mut().insert(
        axum::http::header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*; base-uri 'none'; form-action 'self'",
        ),
    );
    response
}

async fn panel_css() -> Response {
    static_asset(
        PANEL_CSS,
        HeaderValue::from_static("text/css; charset=utf-8"),
    )
}

async fn panel_js() -> Response {
    static_asset(
        PANEL_JS,
        HeaderValue::from_static("text/javascript; charset=utf-8"),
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

async fn not_found(headers: HeaderMap) -> Response {
    let lang = request_lang(&headers, None);
    html_response(
        StatusCode::NOT_FOUND,
        "fallback",
        render::not_found_page(lang, "fluid"),
    )
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/settings", get(settings_page).post(settings_save))
        .route("/hooks", get(hooks_page))
        .route("/projects", get(projects_page))
        .route("/dispatches", get(dispatches_page))
        .route("/items/{id}", get(item_page))
        .route("/items/{id}/body", get(item_body))
        .route("/items/{id}/review", post(review_submit))
        .route("/box/{id}/status", post(box_status))
        .route("/assets/panel.css", get(panel_css))
        .route("/assets/tokens.css", get(tokens_css))
        .route("/assets/panel.js", get(panel_js))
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
