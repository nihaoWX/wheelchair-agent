//! The panel's local-only authentication and CSRF boundary.
//!
//! It mirrors the dsh webui link flow: a token query parameter sets an
//! `HttpOnly` cookie, the cookie is bound to the exact `host:port` authority,
//! and every unsafe method must carry `x-wca-request: 1`.

use axum::extract::{Request, State};
use axum::http::header::{COOKIE, LOCATION, SET_COOKIE};
use axum::http::{HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use sha2::{Digest, Sha256};

use crate::AppState;

pub const COOKIE_MAX_AGE: u64 = 30 * 24 * 60 * 60;
pub const CSRF_HEADER: &str = "x-wca-request";
const UNAUTHORIZED: &str = "reopen the URL printed by `wheelchair-agent-panel --print-url`\n";

/// Browsers scope cookies to the host and ignore the port, so the port in the
/// cookie name keeps two local panels from overwriting each other's session.
pub fn cookie_name(authority: &str) -> String {
    let port: String = authority
        .rsplit(':')
        .next()
        .unwrap_or("")
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .collect();
    if port.is_empty() {
        "wca_panel".to_string()
    } else {
        format!("wca_panel_{port}")
    }
}

/// The cookie is a keyed digest, not the bearer token itself: leaking the
/// cookie does not leak the token, and changing the port invalidates cookies
/// from an older panel instance.
pub fn cookie_value(token: &str, authority: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    hasher.update(b"\n");
    hasher.update(authority.as_bytes());
    hex::encode(hasher.finalize())
}

/// Constant-time comparison for equal-length secrets. The length check is
/// immediate, which is fine because the token length is public.
pub fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

fn token_from_query(uri: &axum::http::Uri) -> Option<String> {
    uri.query()?.split('&').find_map(|pair| {
        let (name, value) = pair.split_once('=')?;
        (name == "token").then(|| value.to_string())
    })
}

fn has_valid_cookie(headers: &axum::http::HeaderMap, state: &AppState) -> bool {
    let Some(cookie_header) = headers.get(COOKIE).and_then(|value| value.to_str().ok()) else {
        return false;
    };
    let expected = cookie_value(&state.token, &state.authority);
    let name = cookie_name(&state.authority);
    cookie_header.split(';').any(|pair| {
        let pair = pair.trim();
        match pair.split_once('=') {
            Some((cookie, value)) if cookie.trim() == name => {
                constant_time_eq(value.trim().as_bytes(), expected.as_bytes())
            }
            _ => false,
        }
    })
}

fn redirect_with_cookie(uri: &axum::http::Uri, state: &AppState) -> Response {
    let location = match uri.query() {
        Some(query) => {
            let kept: Vec<&str> = query
                .split('&')
                .filter(|pair| !pair.starts_with("token="))
                .collect();
            if kept.is_empty() {
                uri.path().to_string()
            } else {
                format!("{}?{}", uri.path(), kept.join("&"))
            }
        }
        None => uri.path().to_string(),
    };
    let cookie = format!(
        "{}={}; Path=/; HttpOnly; SameSite=Lax; Max-Age={COOKIE_MAX_AGE}",
        cookie_name(&state.authority),
        cookie_value(&state.token, &state.authority)
    );
    let mut response = StatusCode::SEE_OTHER.into_response();
    response.headers_mut().insert(
        LOCATION,
        HeaderValue::from_str(&location).unwrap_or_else(|_| HeaderValue::from_static("/")),
    );
    if let Ok(value) = HeaderValue::from_str(&cookie) {
        response.headers_mut().insert(SET_COOKIE, value);
    }
    response
}

/// Every request needs the cookie (or a valid `?token=` that sets it).
pub async fn auth(State(state): State<AppState>, request: Request, next: Next) -> Response {
    if has_valid_cookie(request.headers(), &state) {
        return next.run(request).await;
    }
    if let Some(token) = token_from_query(request.uri()) {
        if constant_time_eq(token.as_bytes(), state.token.as_bytes()) {
            return redirect_with_cookie(request.uri(), &state);
        }
    }
    let mut response = (StatusCode::UNAUTHORIZED, UNAUTHORIZED).into_response();
    response.headers_mut().insert(
        axum::http::header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
}

/// Only GET/HEAD/OPTIONS are read-only; every other method must prove it is
/// the panel's own htmx/fetch call. The skeleton exposes no writes, so this is
/// a guard for the endpoints added in later steps.
pub async fn csrf(request: Request, next: Next) -> Response {
    let safe = matches!(
        *request.method(),
        Method::GET | Method::HEAD | Method::OPTIONS
    );
    if !safe {
        let ok = request
            .headers()
            .get(CSRF_HEADER)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.trim() == "1");
        if !ok {
            return (StatusCode::FORBIDDEN, "missing x-wca-request: 1\n").into_response();
        }
    }
    next.run(request).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cookie_is_bound_to_token_and_authority() {
        let a = cookie_value("token-a", "127.0.0.1:3086");
        let b = cookie_value("token-a", "127.0.0.1:3087");
        let c = cookie_value("token-b", "127.0.0.1:3086");
        assert_ne!(a, b);
        assert_ne!(a, c);
        assert_eq!(a, cookie_value("token-a", "127.0.0.1:3086"));
        assert_eq!(a.len(), 64);
        assert_ne!(cookie_name("127.0.0.1:3086"), cookie_name("127.0.0.1:3087"));
    }

    #[test]
    fn constant_time_eq_works() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
    }
}
