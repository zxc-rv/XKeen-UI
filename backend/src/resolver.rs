use crate::types::UpdateSession;
use dns_lookup::{AddrInfoHints, getaddrinfo};
use futures_util::future::select_ok;
use nix::libc::{AF_INET, AF_INET6, SOCK_STREAM};
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, RootCertStore};
use std::io::{Error, ErrorKind};
use std::net::SocketAddr;
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_rustls::TlsConnector;

const IPV4_ONLY_DOMAINS: [&str; 2] = ["github.com", "githubusercontent.com"];
const HTTPS_PORT: u16 = 443;
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

static TLS_CONNECTOR: LazyLock<TlsConnector> = LazyLock::new(|| {
    let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    TlsConnector::from(Arc::new(config))
});

#[derive(Debug)]
struct ResolveError {
    host: String,
    reason: Error,
}

impl std::fmt::Display for ResolveError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.host, self.reason)
    }
}

impl std::error::Error for ResolveError {}

pub struct HostResolver {
    pub session: Option<UpdateSession>,
}

async fn lookup(host: String, family: i32) -> std::io::Result<Vec<SocketAddr>> {
    tokio::task::spawn_blocking(move || {
        let hints = AddrInfoHints {
            address: family,
            socktype: SOCK_STREAM,
            ..Default::default()
        };
        getaddrinfo(Some(&host), None, Some(hints))?
            .map(|entry| entry.map(|info| info.sockaddr))
            .collect()
    })
    .await?
}

fn combine_lookup_results(
    ipv4: std::io::Result<Vec<SocketAddr>>, ipv6: std::io::Result<Vec<SocketAddr>>,
) -> std::io::Result<Vec<SocketAddr>> {
    match (ipv4, ipv6) {
        (Err(v4_err), Err(v6_err)) => {
            if v6_err.kind() == ErrorKind::Unsupported || v4_err.to_string() == v6_err.to_string() {
                Err(v4_err)
            } else {
                Err(Error::new(v4_err.kind(), format!("IPv4: {v4_err}; IPv6: {v6_err}")))
            }
        }
        (ipv4, ipv6) => Ok(ipv4.into_iter().chain(ipv6).flatten().collect()),
    }
}

pub(crate) async fn lookup_addresses(host: &str, ipv4_only: bool) -> std::io::Result<Vec<SocketAddr>> {
    let host_v4 = host.to_owned();
    let host_v6 = host.to_owned();
    let (ipv4, ipv6) = tokio::join!(lookup(host_v4, AF_INET), async {
        if ipv4_only {
            Err(Error::from(ErrorKind::Unsupported))
        } else {
            lookup(host_v6, AF_INET6).await
        }
    });
    combine_lookup_results(ipv4, ipv6)
}

async fn probe(host: String, address: SocketAddr) -> std::io::Result<SocketAddr> {
    let server_name = ServerName::try_from(host).map_err(|error| Error::new(ErrorKind::InvalidInput, error))?;
    timeout(PROBE_TIMEOUT, async {
        let stream = TcpStream::connect(SocketAddr::new(address.ip(), HTTPS_PORT)).await?;
        TLS_CONNECTOR.connect(server_name, stream).await?;
        Ok(address)
    })
    .await?
}

impl Resolve for HostResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let session = self.session.clone();
        Box::pin(async move {
            let host = name.as_str().to_owned();
            let ipv4_only = IPV4_ONLY_DOMAINS
                .iter()
                .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")));
            let addresses = lookup_addresses(&host, ipv4_only)
                .await
                .map_err(|reason| ResolveError {
                    host: host.clone(),
                    reason,
                })?;
            if let Some(session) = &session {
                let readable: Vec<String> = addresses.iter().map(|address| address.ip().to_string()).collect();
                session.log("info", format!("Хост {host} разрешен в [{}]", readable.join(", ")));
                session.log("info", format!("Установка соединения с {host}..."));
            }
            if addresses.is_empty() {
                return Ok(Box::new(addresses.into_iter()) as Addrs);
            }
            let probes = addresses.iter().map(|address| Box::pin(probe(host.clone(), *address)));
            let selected = match select_ok(probes).await {
                Ok((address, _)) => vec![address],
                Err(_) => addresses,
            };
            Ok(Box::new(selected.into_iter()) as Addrs)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    fn v4(a: u8, b: u8, c: u8, d: u8) -> SocketAddr {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::new(a, b, c, d)), 0)
    }

    fn v6(ip: &str) -> SocketAddr {
        SocketAddr::new(IpAddr::V6(ip.parse::<Ipv6Addr>().unwrap()), 0)
    }

    #[test]
    fn combine_lookup_results_accepts_partial_ipv4_or_ipv6_success() {
        let ipv4_addr = v4(1, 1, 1, 1);
        let ipv6_addr = v6("2606:4700:4700::1111");

        let only_v4 = combine_lookup_results(
            Ok(vec![ipv4_addr]),
            Err(Error::new(ErrorKind::TimedOut, "aaaa timeout")),
        )
        .unwrap();
        assert_eq!(only_v4, vec![ipv4_addr]);

        let only_v6 =
            combine_lookup_results(Err(Error::new(ErrorKind::TimedOut, "a timeout")), Ok(vec![ipv6_addr])).unwrap();
        assert_eq!(only_v6, vec![ipv6_addr]);

        let both = combine_lookup_results(Ok(vec![ipv4_addr]), Ok(vec![ipv6_addr])).unwrap();
        assert_eq!(both, vec![ipv4_addr, ipv6_addr]);
    }

    #[test]
    fn combine_lookup_results_preserves_root_causes_when_both_fail() {
        let err = combine_lookup_results(
            Err(Error::new(ErrorKind::TimedOut, "v4 timed out")),
            Err(Error::other("v6 nxdomain")),
        )
        .unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("v4 timed out"), "{msg}");
        assert!(msg.contains("v6 nxdomain"), "{msg}");

        let v4_only_err = combine_lookup_results(
            Err(Error::new(ErrorKind::TimedOut, "v4 timed out")),
            Err(Error::from(ErrorKind::Unsupported)),
        )
        .unwrap_err();
        assert_eq!(v4_only_err.to_string(), "v4 timed out");
    }

    #[test]
    fn combine_lookup_results_uses_a_single_reason_when_both_families_fail_identically() {
        let reason = "failed to lookup address information: Name does not resolve";
        let err = combine_lookup_results(
            Err(Error::new(ErrorKind::NotFound, reason)),
            Err(Error::new(ErrorKind::NotFound, reason)),
        )
        .unwrap_err();
        assert_eq!(err.to_string(), reason);
    }

    #[test]
    fn combine_lookup_results_returns_empty_vec_when_no_records() {
        let empty = combine_lookup_results(Ok(vec![]), Ok(vec![])).unwrap();
        assert!(empty.is_empty());
    }
}
