//! How a connection reached this computer, for deciding whether it may carry its screen.

use std::net::IpAddr;

use axum::http::HeaderMap;

use crate::network::relay_pages::LOCAL_MARK_HEADER;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// From this computer itself.
    Local,
    /// Over Tailscale, which encrypts from device to device.
    Private,
    /// Straight over a network, where others on it could read along.
    Network,
    /// Through another machine of the network, or a proxy in front of this one, which sees what passes.
    Through,
}

/// Headers a proxy or tunnel in front of this computer adds.
const PROXY_HEADERS: &[&str] = &["forwarded", "x-forwarded-for", "x-real-ip", "cf-connecting-ip", "via"];

impl Route {
    /// `mark` is this process's own secret on connections another machine relayed.
    pub fn of(peer: Option<IpAddr>, headers: &HeaderMap, mark: &str) -> Self {
        let relayed = headers.get(LOCAL_MARK_HEADER).and_then(|value| value.to_str().ok()) == Some(mark);
        if relayed || PROXY_HEADERS.iter().any(|name| headers.contains_key(*name)) {
            return Self::Through;
        }
        match peer.map(|ip| ip.to_canonical()) {
            Some(ip) if ip.is_loopback() => Self::Local,
            Some(ip) if is_tailscale(ip) => Self::Private,
            _ => Self::Network,
        }
    }

    /// Nobody on the way can see the screen.
    pub(super) fn is_closed(self) -> bool {
        matches!(self, Self::Local | Self::Private)
    }
}

fn is_tailscale(ip: IpAddr) -> bool {
    match ip {
        // 100.64.0.0/10
        IpAddr::V4(ip) => ip.octets()[0] == 100 && ip.octets()[1] & 0xc0 == 0x40,
        // fd7a:115c:a1e0::/48
        IpAddr::V6(ip) => ip.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0],
    }
}

#[cfg(test)]
mod tests {
    use axum::http::HeaderValue;

    use super::*;

    #[test]
    fn a_route_is_told_by_its_address_and_what_was_added_on_the_way() {
        let none = HeaderMap::new();
        let of = |ip: &str, headers: &HeaderMap| Route::of(Some(ip.parse().unwrap()), headers, "secret");
        assert_eq!(of("127.0.0.1", &none), Route::Local);
        assert_eq!(of("::ffff:127.0.0.1", &none), Route::Local);
        assert_eq!(of("100.101.2.3", &none), Route::Private);
        assert_eq!(of("fd7a:115c:a1e0::5", &none), Route::Private);
        for open in ["192.168.1.4", "100.128.0.1", "100.63.0.1", "8.8.8.8", "fd00::1"] {
            assert_eq!(of(open, &none), Route::Network, "{open}");
        }
        assert_eq!(Route::of(None, &none, "secret"), Route::Network);

        let mut relayed = HeaderMap::new();
        relayed.insert(LOCAL_MARK_HEADER, HeaderValue::from_static("secret"));
        assert_eq!(of("127.0.0.1", &relayed), Route::Through);
        let mut tunnel = HeaderMap::new();
        tunnel.insert("x-forwarded-for", HeaderValue::from_static("1.2.3.4"));
        assert_eq!(of("127.0.0.1", &tunnel), Route::Through);
        assert!(!Route::Through.is_closed() && !Route::Network.is_closed() && Route::Private.is_closed());
    }
}
