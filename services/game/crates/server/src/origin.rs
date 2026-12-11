//! Browser origin rules (ports of `GameRequestOrigin.java` and the shared `PublicOrigin`).

use std::net::{IpAddr, Ipv4Addr, SocketAddr};

use axum::http::HeaderMap;

/// The browser's HTTPS origin as seen at the gateway (`WJ_PUBLIC_ORIGIN`).
#[derive(Debug, Clone)]
pub struct PublicOrigin {
    authority: String,
    default_port: bool,
}

impl PublicOrigin {
    pub fn from_env(value: Option<String>) -> anyhow::Result<Option<Self>> {
        let Some(value) = value else { return Ok(None) };
        let invalid = || anyhow::anyhow!("WJ_PUBLIC_ORIGIN must be a single HTTPS origin");
        let rest = value.strip_prefix("https://").or_else(|| {
            value
                .get(..8)
                .filter(|p| p.eq_ignore_ascii_case("https://"))
                .map(|_| &value[8..])
        });
        let authority = rest.ok_or_else(invalid)?;
        if authority.is_empty() || authority.contains(['/', '?', '#', '@', '%']) {
            return Err(invalid());
        }
        let (host, port) = match authority.rsplit_once(':') {
            Some((h, p)) if !h.contains(']') || h.ends_with(']') => {
                let port: u32 = p.parse().map_err(|_| invalid())?;
                if port == 0 || port > 65_535 {
                    return Err(invalid());
                }
                (h, Some(port))
            }
            _ => (authority, None),
        };
        if host.is_empty() {
            return Err(invalid());
        }
        let default_port = matches!(port, None | Some(443));
        let authority = format!(
            "{}{}",
            host.to_ascii_lowercase(),
            if default_port {
                String::new()
            } else {
                format!(":{}", port.unwrap_or(443))
            }
        );
        Ok(Some(Self {
            authority,
            default_port,
        }))
    }

    pub fn serialized(&self) -> String {
        format!("https://{}", self.authority)
    }

    /// A browser can omit Origin on a same-origin GET.
    fn allows(&self, hosts: &[String], origins: &[String], origin_required: bool) -> bool {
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

/// What the origin rules need to know about one request.
pub struct RequestView<'a> {
    pub headers: &'a HeaderMap,
    pub peer: SocketAddr,
    pub local_port: u16,
    pub secure: bool,
}

fn values(headers: &HeaderMap, name: &str) -> Vec<String> {
    headers
        .get_all(name)
        .iter()
        .filter_map(|v| v.to_str().ok().map(str::to_owned))
        .collect()
}

impl RequestView<'_> {
    fn scheme(&self) -> &'static str {
        if self.secure { "https" } else { "http" }
    }

    /// Servlet `getServerName`/`getServerPort` from the Host header.
    fn server(&self) -> (String, u16) {
        let host = values(self.headers, "host")
            .into_iter()
            .next()
            .unwrap_or_default();
        let default = if self.secure { 443 } else { 80 };
        match host.rsplit_once(':') {
            Some((name, port))
                if !name.is_empty()
                    && port.chars().all(|c| c.is_ascii_digit())
                    && !port.is_empty() =>
            {
                (name.to_owned(), port.parse().unwrap_or(default))
            }
            _ => (host, default),
        }
    }

    fn loopback_peer(&self) -> bool {
        match self.peer.ip() {
            IpAddr::V4(ip) => ip == Ipv4Addr::LOCALHOST,
            IpAddr::V6(ip) => ip.to_ipv4_mapped() == Some(Ipv4Addr::LOCALHOST),
        }
    }

    fn local_same_origin(&self) -> bool {
        let (host, port) = self.server();
        if host != "127.0.0.1" && !host.eq_ignore_ascii_case("localhost") {
            return false;
        }
        let origins = values(self.headers, "origin");
        let Some(value) = origins.first() else {
            return false;
        };
        if value.len() > 512 {
            return false;
        }
        let Some((scheme, rest)) = value.split_once("://") else {
            return false;
        };
        if rest.contains(['/', '?', '#', '@']) {
            return false;
        }
        let (origin_host, origin_port) = match rest.rsplit_once(':') {
            Some((h, p)) => match p.parse::<u16>() {
                Ok(p) => (h, p),
                Err(_) => return false,
            },
            None => (rest, if scheme == "https" { 443 } else { 80 }),
        };
        scheme == self.scheme()
            && !origin_host.is_empty()
            && origin_host.eq_ignore_ascii_case(&host)
            && origin_port == port
    }
}

#[derive(Clone)]
pub struct OriginPolicy {
    pub public: Option<PublicOrigin>,
}

impl OriginPolicy {
    /// `GameRequestOrigin.allowsBrowser`.
    pub fn allows_browser(&self, request: &RequestView, origin_required: bool) -> bool {
        match &self.public {
            None => !origin_required || request.local_same_origin(),
            Some(public) => {
                request.loopback_peer()
                    && public.allows(
                        &values(request.headers, "host"),
                        &values(request.headers, "origin"),
                        origin_required,
                    )
            }
        }
    }

    /// `GameRequestOrigin.allowsIdentityLookup`: the chat service, over loopback.
    pub fn allows_identity_lookup(&self, request: &RequestView) -> bool {
        if self.public.is_some() {
            let hosts = values(request.headers, "host");
            return request.loopback_peer()
                && values(request.headers, "origin").is_empty()
                && hosts.len() == 1
                && (hosts[0] == format!("127.0.0.1:{}", request.local_port)
                    || (request.local_port == 80 && hosts[0] == "127.0.0.1"));
        }
        let (host, _) = request.server();
        (host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost"))
            && (request.headers.get("origin").is_none() || request.local_same_origin())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(headers: &[(&str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (k, v) in headers {
            map.append(
                axum::http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
                v.parse().unwrap(),
            );
        }
        map
    }

    #[test]
    fn local_same_origin_rules() {
        let policy = OriginPolicy { public: None };
        let peer: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        let ok = view(&[
            ("host", "127.0.0.1:8088"),
            ("origin", "http://127.0.0.1:8088"),
        ]);
        let bad = view(&[("host", "127.0.0.1:8088"), ("origin", "http://evil.test")]);
        let req = |h| RequestView {
            headers: h,
            peer,
            local_port: 8080,
            secure: false,
        };
        assert!(policy.allows_browser(&req(&ok), true));
        assert!(!policy.allows_browser(&req(&bad), true));
        assert!(policy.allows_browser(&req(&bad), false));
    }

    #[test]
    fn public_origin_rules() {
        let public = PublicOrigin::from_env(Some("https://Example.com".into())).unwrap();
        let policy = OriginPolicy { public };
        let peer: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        let ok = view(&[("host", "example.com"), ("origin", "https://example.com")]);
        let req = RequestView {
            headers: &ok,
            peer,
            local_port: 8080,
            secure: false,
        };
        assert!(policy.allows_browser(&req, true));
        assert!(PublicOrigin::from_env(Some("http://example.com".into())).is_err());
    }
}
