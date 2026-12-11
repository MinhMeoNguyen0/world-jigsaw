//! Anonymous persistent identities (port of `LocalSessions.java`).

use axum::http::HeaderMap;
use base64::Engine;
use chrono::{DateTime, Duration};
use sha2::{Digest, Sha256};

use crate::error::Result;
use crate::names;
use crate::store::{Session, Store};
use crate::util::Clock;

pub const COOKIE: &str = "wj_session";
const LIFETIME_DAYS: i64 = 30;

fn hash(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

fn well_formed(token: &str) -> bool {
    token.len() == 43
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// The `wj_session` cookie value; `None` when absent or sent more than once.
pub fn cookie(headers: &HeaderMap) -> Option<String> {
    let mut token = None;
    for header in headers.get_all("cookie") {
        let Ok(text) = header.to_str() else { continue };
        for part in text.split(';') {
            let Some((name, value)) = part.trim().split_once('=') else {
                continue;
            };
            if name.trim() == COOKIE {
                if token.is_some() {
                    return None;
                }
                token = Some(value.trim().trim_matches('"').to_owned());
            }
        }
    }
    token
}

pub async fn lookup(store: &Store, clock: &Clock, token: Option<&str>) -> Result<Option<Session>> {
    match token {
        Some(t) if well_formed(t) => store.session(&hash(t), clock.now()).await,
        _ => Ok(None),
    }
}

/// Returns the existing session, or creates one together with its new secret.
pub async fn get_or_create(
    store: &Store,
    clock: &Clock,
    token: Option<&str>,
) -> Result<(Session, Option<String>)> {
    if let Some(existing) = lookup(store, clock, token).await? {
        return Ok((existing, None));
    }
    let mut bytes = [0u8; 32];
    rand::fill(&mut bytes);
    let secret = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
    let subject = uuid::Uuid::new_v4().to_string();
    let expires = clock.now() + Duration::days(LIFETIME_DAYS);
    let expires_at = DateTime::from_timestamp_micros(expires.timestamp_micros()).unwrap_or(expires);
    let display_name = public_name(store, &subject).await?;
    let session = Session {
        display_name,
        subject,
        expires_at,
    };
    store.create_session(&hash(&secret), &session).await?;
    Ok((session, Some(secret)))
}

/// The subject's stable public name, claimed on first use. A taken base name gets a numeric
/// suffix (" 2", " 3", …), as the Java server did.
pub(crate) async fn public_name(store: &Store, subject: &str) -> Result<String> {
    if let Some(existing) = store.public_name(subject).await? {
        return Ok(existing);
    }
    let base = names::for_subject(subject);
    let mut candidate = base.clone();
    let mut suffix = 2;
    while !store.claim_public_name(subject, &candidate).await? {
        candidate = format!("{base} {suffix}");
        suffix += 1;
    }
    Ok(candidate)
}

/// `Set-Cookie` for a new session secret (Spring `ResponseCookie` format).
pub fn set_cookie(secret: &str, secure: bool, clock: &Clock) -> String {
    let max_age = LIFETIME_DAYS * 24 * 3600;
    let expires = (clock.now() + Duration::seconds(max_age)).format("%a, %d %b %Y %H:%M:%S GMT");
    format!(
        "{COOKIE}={secret}; Path=/; Max-Age={max_age}; Expires={expires};{} HttpOnly; SameSite=Strict",
        if secure { " Secure;" } else { "" }
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duplicate_cookie_is_rejected() {
        let mut headers = HeaderMap::new();
        headers.append("cookie", "a=1; wj_session=abc".parse().unwrap());
        assert_eq!(cookie(&headers).as_deref(), Some("abc"));
        headers.append("cookie", "wj_session=def".parse().unwrap());
        assert_eq!(cookie(&headers), None);
    }
}
