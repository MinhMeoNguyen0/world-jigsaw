//! Browser origin rules: the shared Java `PublicOrigin` and the chat service's local check.
//!
//! Parsing follows `java.net.URI` for the inputs these rules accept, so a configuration or
//! header the Java service refused is refused here too.

use std::net::Ipv6Addr;

/// The browser's HTTPS origin as seen at the gateway (`WJ_PUBLIC_ORIGIN`). Never derived from
/// proxy headers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublicOrigin {
    authority: String,
    default_port: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct InvalidOrigin;

impl std::fmt::Display for InvalidOrigin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("WJ_PUBLIC_ORIGIN must be a single HTTPS origin")
    }
}

impl std::error::Error for InvalidOrigin {}

/// A `java.net.URI` server-based authority with no user information.
struct Server<'a> {
    host: &'a str,
    /// `None` when absent or empty, as `URI.getPort()` returns -1.
    port: Option<i64>,
}

/// `URI.Parser.parseServer` for an authority with no `@`: IPv6 literal, IPv4 address, or
/// hostname, then an optional `:` and digits. `None` where Java falls back to a registry-based
/// authority, which has no host.
fn server(authority: &str) -> Option<Server<'_>> {
    if authority.contains('@') {
        return None;
    }
    let host_end = if let Some(rest) = authority.strip_prefix('[') {
        let close = rest.find(']')?;
        let literal = &rest[..close];
        if literal.contains('%') || literal.parse::<Ipv6Addr>().is_err() {
            return None;
        }
        close + 2
    } else {
        let end = authority.find(':').unwrap_or(authority.len());
        let host = &authority[..end];
        if !ipv4(host) && !hostname(host) {
            return None;
        }
        end
    };
    let host = &authority[..host_end];
    let rest = &authority[host_end..];
    let port = match rest.strip_prefix(':') {
        None if rest.is_empty() => None,
        None => return None,
        Some("") => None,
        Some(digits) if digits.bytes().all(|b| b.is_ascii_digit()) => {
            // Integer.parseInt: a port past int range makes the authority registry-based.
            Some(digits.parse::<i32>().ok()?.into())
        }
        Some(_) => return None,
    };
    if host.is_empty() {
        return None;
    }
    Some(Server { host, port })
}

/// `URI.Parser.parseIPv4Address`: four decimal octets, each at most 255 (leading zeros allowed).
fn ipv4(host: &str) -> bool {
    let octets: Vec<&str> = host.split('.').collect();
    octets.len() == 4
        && octets.iter().all(|octet| {
            !octet.is_empty()
                && octet.bytes().all(|b| b.is_ascii_digit())
                && octet.parse::<u32>().is_ok_and(|value| value <= 255)
        })
}

/// `URI.Parser.parseHostname`: dot-separated labels of letters, digits and inner hyphens, an
/// optional trailing dot, and a last label that starts with a letter when there are several.
fn hostname(host: &str) -> bool {
    let trimmed = host.strip_suffix('.').unwrap_or(host);
    if trimmed.is_empty() {
        return false;
    }
    let labels: Vec<&str> = trimmed.split('.').collect();
    let valid_label = |label: &str| {
        !label.is_empty()
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            && label.as_bytes()[0].is_ascii_alphanumeric()
            && !label.ends_with('-')
    };
    labels.iter().all(|label| valid_label(label))
        && (labels.len() == 1
            || labels
                .last()
                .is_some_and(|label| label.as_bytes()[0].is_ascii_alphabetic()))
}

impl PublicOrigin {
    /// Reads `WJ_PUBLIC_ORIGIN`; `Ok(None)` when unset.
    pub fn from_env(value: Option<&str>) -> Result<Option<Self>, InvalidOrigin> {
        let Some(value) = value else { return Ok(None) };
        // URI.create: scheme ":" "//" authority, with an empty path and no query or fragment.
        let (scheme, rest) = value.split_once("://").ok_or(InvalidOrigin)?;
        if !scheme.eq_ignore_ascii_case("https") || rest.contains(['/', '?', '#']) {
            return Err(InvalidOrigin);
        }
        let server = server(rest).ok_or(InvalidOrigin)?;
        if server.host.contains('%') {
            return Err(InvalidOrigin);
        }
        let port = match server.port {
            Some(0) => return Err(InvalidOrigin),
            Some(port) if port > 65_535 => return Err(InvalidOrigin),
            port => port,
        };
        // getRawAuthority must equal host plus the parsed port: no leading zeros, no empty port.
        let expected = match port {
            None => server.host.to_owned(),
            Some(port) => format!("{}:{port}", server.host),
        };
        if rest != expected {
            return Err(InvalidOrigin);
        }
        let default_port = matches!(port, None | Some(443));
        let mut authority = server.host.to_ascii_lowercase();
        if !default_port {
            authority.push_str(&format!(":{}", port.unwrap_or(443)));
        }
        Ok(Some(Self {
            authority,
            default_port,
        }))
    }

    pub fn serialized(&self) -> String {
        format!("https://{}", self.authority)
    }

    /// A browser can omit Origin on a same-origin GET, including an SSE subscription.
    pub fn allows(&self, hosts: &[String], origins: &[String], origin_required: bool) -> bool {
        if hosts.len() != 1 {
            return false;
        }
        let host = &hosts[0];
        if !self.authority.eq_ignore_ascii_case(host)
            && !(self.default_port && format!("{}:443", self.authority).eq_ignore_ascii_case(host))
        {
            return false;
        }
        if origins.is_empty() {
            !origin_required
        } else {
            origins.len() == 1 && self.serialized() == origins[0]
        }
    }
}

/// Direct HTTP requests from chat or a health probe. The caller also verifies the peer.
pub fn direct_loopback(hosts: &[String], origins: &[String], local_port: u16) -> bool {
    origins.is_empty()
        && hosts.len() == 1
        && (hosts[0] == format!("127.0.0.1:{local_port}")
            || (local_port == 80 && hosts[0] == "127.0.0.1"))
}

/// Without a public origin, accept only an explicit loopback Host and, when present, a plain
/// `http://localhost` or `http://127.0.0.1` Origin. Rejects DNS rebinding.
pub fn local_request(host: Option<&str>, origin: Option<&str>) -> bool {
    let Some(host) = host else { return false };
    if !local_host(host) {
        return false;
    }
    let Some(origin) = origin else { return true };
    // URI.create(origin): scheme "http" exactly, host as written, no user information, empty
    // path, and no query or fragment (an empty `?` or `#` still counts as present).
    let Some(rest) = origin.strip_prefix("http://") else {
        return false;
    };
    if rest.contains(['/', '?', '#']) {
        return false;
    }
    matches!(server(rest), Some(server) if server.host == "localhost" || server.host == "127.0.0.1")
}

/// `(?i)(localhost|127\.0\.0\.1)(:[0-9]{1,5})?`
fn local_host(host: &str) -> bool {
    let (name, port) = match host.split_once(':') {
        Some((name, port)) => (name, Some(port)),
        None => (host, None),
    };
    (name.eq_ignore_ascii_case("localhost") || name == "127.0.0.1")
        && port.is_none_or(|port| {
            (1..=5).contains(&port.len()) && port.bytes().all(|b| b.is_ascii_digit())
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn origin(value: &str) -> Option<PublicOrigin> {
        PublicOrigin::from_env(Some(value)).unwrap_or(None)
    }

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|v| (*v).to_owned()).collect()
    }

    #[test]
    fn public_origin_parses_like_java_uri() {
        assert_eq!(PublicOrigin::from_env(None), Ok(None));
        assert_eq!(
            origin("https://Play.Example.com").unwrap().serialized(),
            "https://play.example.com"
        );
        assert_eq!(
            origin("HTTPS://play.example.com:443").unwrap().serialized(),
            "https://play.example.com"
        );
        assert_eq!(
            origin("https://play.example.com:8443")
                .unwrap()
                .serialized(),
            "https://play.example.com:8443"
        );
        assert_eq!(
            origin("https://127.0.0.1:8443").unwrap().serialized(),
            "https://127.0.0.1:8443"
        );
        for invalid in [
            "http://play.example.com",
            "https://play.example.com/",
            "https://play.example.com?",
            "https://play.example.com#",
            "https://user@play.example.com",
            "https://play.example.com:",
            "https://play.example.com:0",
            "https://play.example.com:65536",
            "https://play.example.com:0443",
            "https://play_example.com",
            "https://-play.example.com",
            "https://play.example.123",
            "https://[::1%25lo]",
            "https://",
            "play.example.com",
        ] {
            assert!(
                PublicOrigin::from_env(Some(invalid)).is_err(),
                "{invalid} should be refused"
            );
        }
    }

    #[test]
    fn public_origin_allows_exact_host_and_origin() {
        let public = origin("https://play.example.com").unwrap();
        let host = strings(&["play.example.com"]);
        assert!(public.allows(&host, &[], false));
        assert!(!public.allows(&host, &[], true));
        assert!(public.allows(&strings(&["PLAY.example.com:443"]), &[], false));
        assert!(public.allows(&host, &strings(&["https://play.example.com"]), true));
        assert!(!public.allows(&host, &strings(&["https://evil.example"]), true));
        assert!(!public.allows(&strings(&["play.example.com", "x"]), &[], false));
        assert!(direct_loopback(&strings(&["127.0.0.1:8081"]), &[], 8081));
        assert!(!direct_loopback(&strings(&["localhost:8081"]), &[], 8081));
        assert!(direct_loopback(&strings(&["127.0.0.1"]), &[], 80));
    }

    #[test]
    fn local_requests_require_loopback_host_and_origin() {
        assert!(local_request(Some("127.0.0.1"), None));
        assert!(local_request(Some("LOCALHOST:5173"), None));
        assert!(!local_request(Some("localhost:123456"), None));
        assert!(!local_request(Some("example.com"), None));
        assert!(!local_request(None, None));
        assert!(local_request(
            Some("localhost"),
            Some("http://localhost:5173")
        ));
        assert!(local_request(Some("localhost"), Some("http://127.0.0.1")));
        assert!(local_request(Some("localhost"), Some("http://localhost:")));
        assert!(local_request(
            Some("localhost"),
            Some("http://localhost:99999")
        ));
        assert!(!local_request(Some("localhost"), Some("https://localhost")));
        assert!(!local_request(Some("localhost"), Some("http://LOCALHOST")));
        assert!(!local_request(Some("localhost"), Some("http://localhost/")));
        assert!(!local_request(Some("localhost"), Some("http://localhost?")));
        assert!(!local_request(
            Some("localhost"),
            Some("http://a@localhost")
        ));
        assert!(!local_request(
            Some("localhost"),
            Some("http://localhost:x")
        ));
        assert!(!local_request(
            Some("localhost"),
            Some("http://localhost:9999999999")
        ));
        assert!(!local_request(
            Some("localhost"),
            Some("http://evil.example")
        ));
        assert!(!local_request(Some("localhost"), Some("null")));
    }
}
