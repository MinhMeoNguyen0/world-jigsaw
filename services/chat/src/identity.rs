//! Who is chatting: a local test adapter, the game's session lookup, or offline verification of
//! a game-issued, short-lived Ed25519 assertion.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use base64::alphabet;
use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
use ed25519_dalek::pkcs8::DecodePublicKey;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use http::HeaderMap;
use http::header::{AUTHORIZATION, COOKIE};

use crate::clock::Clock;
use crate::ids::canonical_uuid;
use crate::{json, names, text};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    pub subject: String,
    pub display_name: String,
    /// Epoch seconds; `i64::MAX` never expires.
    pub expires_at: i64,
}

pub type IdentityFuture<'a> = Pin<Box<dyn Future<Output = Option<Identity>> + Send + 'a>>;

pub trait IdentityAdapter: Send + Sync + 'static {
    fn authenticate<'a>(&'a self, headers: &'a HeaderMap) -> IdentityFuture<'a>;
}

impl<F> IdentityAdapter for F
where
    F: Fn(&HeaderMap) -> Option<Identity> + Send + Sync + 'static,
{
    fn authenticate<'a>(&'a self, headers: &'a HeaderMap) -> IdentityFuture<'a> {
        let identity = self(headers);
        Box::pin(async move { identity })
    }
}

/// A header value read as ISO-8859-1: each byte one character.
pub fn latin1(value: &http::HeaderValue) -> String {
    value.as_bytes().iter().map(|&b| char::from(b)).collect()
}

/// The first value of a header, read as ISO-8859-1.
pub fn first(headers: &HeaderMap, name: impl http::header::AsHeaderName) -> Option<String> {
    headers.get(name).map(latin1)
}

/// `Headers.get(name)`: every value, or an empty list.
pub fn all(headers: &HeaderMap, name: impl http::header::AsHeaderName) -> Vec<String> {
    headers.get_all(name).iter().map(latin1).collect()
}

/// Disposable tests only: trusts the caller's `X-Local-Subject` UUID.
pub struct LocalIdentity;

impl IdentityAdapter for LocalIdentity {
    fn authenticate<'a>(&'a self, headers: &'a HeaderMap) -> IdentityFuture<'a> {
        let identity = first(headers, "x-local-subject")
            .filter(|subject| canonical_uuid(subject))
            .map(|subject| Identity {
                display_name: names::for_subject(&subject),
                subject,
                expires_at: i64::MAX,
            });
        Box::pin(async move { identity })
    }
}

/// Resolves the browser's `wj_session` cookie through the game server over loopback.
pub struct SessionIdentity {
    endpoint: http::Uri,
    tls: Option<Arc<rustls::ClientConfig>>,
}

impl SessionIdentity {
    pub fn new(endpoint: http::Uri) -> Self {
        let tls = (endpoint.scheme_str() == Some("https")).then(|| {
            let mut roots = rustls::RootCertStore::empty();
            for cert in rustls_native_certs::load_native_certs().certs {
                let _ = roots.add(cert);
            }
            Arc::new(
                rustls::ClientConfig::builder_with_provider(Arc::new(
                    rustls::crypto::aws_lc_rs::default_provider(),
                ))
                .with_safe_default_protocol_versions()
                .expect("default TLS versions")
                .with_root_certificates(roots)
                .with_no_client_auth(),
            )
        });
        Self { endpoint, tls }
    }

    fn token(headers: &HeaderMap) -> Option<String> {
        let mut token = None;
        for header in all(headers, COOKIE) {
            for part in header.split(';') {
                let value = part.trim_matches(|ch: char| ch <= ' ');
                if let Some(found) = value.strip_prefix("wj_session=") {
                    if token.is_some() {
                        return None;
                    }
                    token = Some(found.to_owned());
                }
            }
        }
        token.filter(|token| {
            token.len() == 43
                && token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
    }

    async fn lookup(&self, token: &str) -> Option<Identity> {
        let body = tokio::time::timeout(Duration::from_secs(3), self.fetch(token))
            .await
            .ok()??;
        let text = String::from_utf8_lossy(&body);
        let value = json::parse_lenient(&text).unwrap_or(serde_json::Value::Null);
        let subject = json::as_text(value.get("subject"));
        let name = json::as_text(value.get("displayName"));
        let expires = json::as_long(value.get("expiresAt"));
        if !canonical_uuid(&subject)
            || text::utf16_len(&name) > 128
            || text::normalize(&name).as_deref() != Some(name.as_str())
            || expires <= crate::clock::epoch_seconds()
        {
            return None;
        }
        Some(Identity {
            subject,
            display_name: name,
            expires_at: expires,
        })
    }

    async fn fetch(&self, token: &str) -> Option<bytes::Bytes> {
        use http_body_util::{BodyExt, Empty};
        use hyper_util::rt::TokioIo;

        let host = self.endpoint.host()?;
        let port = self.endpoint.port_u16()?;
        let tcp = tokio::time::timeout(
            Duration::from_secs(2),
            tokio::net::TcpStream::connect((host, port)),
        )
        .await
        .ok()?
        .ok()?;
        let request = http::Request::get(self.endpoint.path())
            .header(http::header::HOST, format!("{host}:{port}"))
            .header(COOKIE, format!("wj_session={token}"))
            .body(Empty::<bytes::Bytes>::new())
            .ok()?;
        let response = match &self.tls {
            None => {
                let (mut sender, connection) =
                    hyper::client::conn::http1::handshake(TokioIo::new(tcp))
                        .await
                        .ok()?;
                tokio::spawn(connection);
                sender.send_request(request).await.ok()?
            }
            Some(config) => {
                let name = rustls::pki_types::ServerName::try_from(host.to_owned()).ok()?;
                let stream = tokio_rustls::TlsConnector::from(config.clone())
                    .connect(name, tcp)
                    .await
                    .ok()?;
                let (mut sender, connection) =
                    hyper::client::conn::http1::handshake(TokioIo::new(stream))
                        .await
                        .ok()?;
                tokio::spawn(connection);
                sender.send_request(request).await.ok()?
            }
        };
        if response.status() != http::StatusCode::OK {
            return None;
        }
        Some(response.into_body().collect().await.ok()?.to_bytes())
    }
}

impl IdentityAdapter for SessionIdentity {
    fn authenticate<'a>(&'a self, headers: &'a HeaderMap) -> IdentityFuture<'a> {
        let token = Self::token(headers);
        Box::pin(async move { self.lookup(&token?).await })
    }
}

const AUDIENCE: &str = "world-jigsaw-chat";

/// URL-safe and basic Base64 decoders: padding optional but checked when present, and unused
/// trailing bits ignored.
fn decoder(alphabet: &alphabet::Alphabet) -> GeneralPurpose {
    GeneralPurpose::new(
        alphabet,
        GeneralPurposeConfig::new()
            .with_decode_padding_mode(DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    )
}

/// Verifies a game-issued `Authorization: Bearer` assertion offline.
pub struct AssertionIdentity {
    key: VerifyingKey,
    key_id: String,
    issuer: String,
    clock: Clock,
}

impl AssertionIdentity {
    pub fn new(key: VerifyingKey, key_id: String, issuer: String, clock: Clock) -> Self {
        Self {
            key,
            key_id,
            issuer,
            clock,
        }
    }

    /// `CHAT_ASSERTION_PUBLIC_KEY`: base64 X.509 SubjectPublicKeyInfo DER.
    pub fn public_key(encoded: &str) -> anyhow::Result<VerifyingKey> {
        let der = decoder(&alphabet::STANDARD).decode(encoded)?;
        VerifyingKey::from_public_key_der(&der)
            .map_err(|e| anyhow::anyhow!("invalid Ed25519 public key: {e}"))
    }

    fn verify(&self, headers: &HeaderMap) -> Option<Identity> {
        let values = all(headers, AUTHORIZATION);
        if values.len() != 1 {
            return None;
        }
        let token = values[0].strip_prefix("Bearer ")?;
        if text::utf16_len(token) > 2048 {
            return None;
        }
        let parts: Vec<&str> = token.split('.').collect();
        if parts.len() != 3 {
            return None;
        }
        let url = decoder(&alphabet::URL_SAFE);
        let header = json::parse_strict(&String::from_utf8(url.decode(parts[0]).ok()?).ok()?)?;
        let claims = json::parse_strict(&String::from_utf8(url.decode(parts[1]).ok()?).ok()?)?;
        let header = header.as_object()?;
        let claims_object = claims.as_object()?;
        if header.len() != 3
            || claims_object.len() != 8
            || !json::is_int(claims.get("schemaVersion"))
            || json::as_long(claims.get("schemaVersion")) != 1
            || json::as_text(header.get("alg")) != "EdDSA"
            || json::as_text(header.get("typ")) != "JWT"
            || json::as_text(header.get("kid")) != self.key_id
            || header.contains_key("crit")
        {
            return None;
        }
        let signature = Signature::from_slice(&url.decode(parts[2]).ok()?).ok()?;
        // Cofactorless verification with a canonical S.
        self.key
            .verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &signature)
            .ok()?;
        let text_claim = |name: &str| json::text_value(claims.get(name));
        if text_claim("iss") != Some(self.issuer.as_str())
            || text_claim("aud") != Some(AUDIENCE)
            || !text_claim("sub").is_some_and(canonical_uuid)
            || !text_claim("jti").is_some_and(canonical_uuid)
        {
            return None;
        }
        let issued = json::long_integer(claims.get("iat"))?;
        let expires = json::long_integer(claims.get("exp"))?;
        let now = self.clock.epoch_seconds();
        let display_name = text_claim("displayName");
        if issued > now
            || issued < now.wrapping_sub(300)
            || expires <= now
            || expires <= issued
            || expires.wrapping_sub(issued) > 300
            || claims_object.contains_key("nbf")
            || display_name.is_none()
        {
            return None;
        }
        let display_name = display_name?;
        if text::utf16_len(display_name) > 128
            || text::normalize(display_name).as_deref() != Some(display_name)
        {
            return None;
        }
        Some(Identity {
            subject: text_claim("sub")?.to_owned(),
            display_name: display_name.to_owned(),
            expires_at: expires,
        })
    }
}

impl IdentityAdapter for AssertionIdentity {
    fn authenticate<'a>(&'a self, headers: &'a HeaderMap) -> IdentityFuture<'a> {
        let identity = self.verify(headers);
        Box::pin(async move { identity })
    }
}

/// Characters that count as blank: ASCII whitespace, the U+001C..U+001F separators and the
/// Unicode space, line and paragraph separators except the no-break spaces.
fn is_blank_char(ch: char) -> bool {
    matches!(
        ch,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | '\u{1C}'..='\u{1F}' | ' ' | '\u{1680}'
            | '\u{2000}'..='\u{2006}' | '\u{2008}'..='\u{200A}' | '\u{2028}' | '\u{2029}'
            | '\u{205F}' | '\u{3000}'
    )
}

/// The identity adapter selected by the environment.
pub fn from_env(
    env: &dyn Fn(&str) -> Option<String>,
    scheme: &str,
) -> anyhow::Result<Arc<dyn IdentityAdapter>> {
    let mode = env("CHAT_IDENTITY_MODE").unwrap_or_else(|| "session".to_owned());
    match mode.as_str() {
        "session" => {
            let port = env("GAME_PORT").unwrap_or_else(|| "8080".to_owned());
            let valid = (1..=5).contains(&port.len())
                && port.bytes().all(|b| b.is_ascii_digit())
                && port.parse::<u32>().is_ok_and(|p| (1..=65_535).contains(&p));
            if !valid {
                anyhow::bail!("Invalid GAME_PORT");
            }
            let endpoint: http::Uri =
                format!("{scheme}://127.0.0.1:{port}/api/v1/session/identity").parse()?;
            Ok(Arc::new(SessionIdentity::new(endpoint)))
        }
        "local" => Ok(Arc::new(LocalIdentity)),
        "assertion" => {
            let required = |key: &str| -> anyhow::Result<String> {
                match env(key) {
                    Some(value)
                        if !value.chars().all(is_blank_char) && text::utf16_len(&value) <= 256 =>
                    {
                        Ok(value)
                    }
                    _ => anyhow::bail!("Missing or invalid {key}"),
                }
            };
            let key = AssertionIdentity::public_key(&required("CHAT_ASSERTION_PUBLIC_KEY")?)?;
            Ok(Arc::new(AssertionIdentity::new(
                key,
                required("CHAT_ASSERTION_KEY_ID")?,
                required("CHAT_ASSERTION_ISSUER")?,
                Clock::system(),
            )))
        }
        _ => anyhow::bail!("Invalid CHAT_IDENTITY_MODE"),
    }
}
