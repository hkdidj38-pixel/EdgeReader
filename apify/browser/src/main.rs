// SPDX-License-Identifier: Elastic-2.0
// Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
//! EdgeReader browser bridge: one bounded navigation per process invocation.
//!
//! Protocol (single JSON line in on stdin, single JSON line out on stdout):
//!   request:  {version,url,timeoutMs,maxResponseBytes,maxSerializedBytes,
//!              maxDomNodes,maxDepth,allowedHosts[]}
//!   success:  {version:1,status:"ok",finalUrl,html,elements}
//!   failure:  {version:1,status:"error",error:{code,message}}  (fixed messages)
//!
//! SECURITY GATE (S5.1 remediation): upstream OxiBrowser applies its SSRF IP
//! filter as a DNS *precheck* only — wreq re-resolves at connect time (their
//! own TOCTOU note in network/client.rs), its blocklist is narrower than
//! EdgeReader's canonical classifier table, and no custom connector hook is
//! exposed. This bridge therefore enforces network policy at its OWN
//! connection boundary: an in-process enforcing proxy (the browser's only
//! configured proxy) that, per connection, resolves the destination exactly
//! once, classifies EVERY address with a port of the shared EdgeReader
//! classifier table, dials a validated IP directly (no second resolution),
//! strips credential headers on plain-http forwards, gates methods to
//! GET/HEAD, and tunnels HTTPS via CONNECT with end-to-end TLS verification
//! against the original hostname. Redirect hops and subresource/JS-fetch
//! requests all traverse this proxy per hop. Fixture hosts (server-supplied
//! allowlist, loopback in tests) bypass the classifier tier by explicit
//! operator configuration; all other hosts get classifier+pinned dialing.
//! JS WebSocket is disabled natively via the vendored S5.2 patch
//! (vendor/oxibrowser-core: `disable_websocket` skips constructor
//! registration and the bridge thread — no JS-level stub is relied upon).
//! Remaining residuals: cookies inside TLS tunnels (fresh per-attempt jar;
//! credential headers are stripped on plain-http proxy forwards), and any
//! future upstream path that bypasses the HTTP client. Arbitrary-URL browser
//! execution therefore remains **disabled by default and NO-GO**
//! until those residuals are closed; fixture mode is for controlled hosts.
//! No shell, no inherited secrets (adapter spawns a minimal env), no external
//! listener (loopback proxy only), no daemon: one request, then exit.

use std::io::{self, Read, Write};
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use oxibrowser_core::Browser;
use oxibrowser_core::config::BrowserConfig;
use oxibrowser_core::error::CoreError;
use oxibrowser_core::js::dom_snapshot::DomSnapshot;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use url::Url;

const HARD_MAX_BYTES: usize = 1024 * 1024;
const HARD_MAX_TIMEOUT_MS: u64 = 30_000;
const HARD_MAX_NODES: usize = 20_000;
const HARD_MAX_DEPTH: usize = 512;
const MAX_REQUEST_LINE: usize = 64 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    version: u32,
    url: String,
    timeout_ms: u64,
    max_response_bytes: usize,
    max_serialized_bytes: usize,
    max_dom_nodes: usize,
    max_depth: usize,
    allowed_hosts: Vec<String>,
    /// Pinned-enforcement mode: proxy classifier tier governs non-allowlisted
    /// hosts with resolve-once/dial-IP. Absent/false keeps fixture-allowlist
    /// pre-navigation refusal (S5 behavior).
    enforce_pinned: Option<bool>,
    /// OX cycle-5 (G5): bounded robots snapshot built by Node from the
    /// shared robots engine. Absent = robots mediation inactive.
    robots_snapshot: Option<RobotsSnapshotIn>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RobotsOriginIn {
    origin: String,
    allow: Vec<String>,
    disallow: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RobotsSnapshotIn {
    v: u32,
    origins: Vec<RobotsOriginIn>,
}

#[derive(Debug, Serialize)]
struct ErrorBody {
    code: &'static str,
    message: &'static str,
}

#[derive(Debug, Serialize)]
struct ErrorResponse {
    version: u32,
    status: &'static str,
    error: ErrorBody,
}

#[derive(Debug, Serialize)]
struct OkResponse {
    version: u32,
    status: &'static str,
    #[serde(rename = "finalUrl")]
    final_url: String,
    html: String,
    elements: usize,
}

fn error_json(code: &'static str, message: &'static str) -> String {
    serde_json::to_string(&ErrorResponse {
        version: 1,
        status: "error",
        error: ErrorBody { code, message },
    })
    .unwrap_or_else(|_| "{\"version\":1,\"status\":\"error\"}".to_string())
}

fn host_of(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default().to_string();
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(&host);
    host.to_ascii_lowercase()
}

fn validate_request(req: &Request) -> Result<Url, String> {
    if req.version != 1 {
        return Err(error_json("PROTOCOL_ERROR", "unsupported protocol version"));
    }
    if req.timeout_ms == 0 || req.timeout_ms > HARD_MAX_TIMEOUT_MS {
        return Err(error_json(
            "RESOURCE_LIMIT_EXCEEDED",
            "timeout out of bounds",
        ));
    }
    if req.max_response_bytes > HARD_MAX_BYTES
        || req.max_serialized_bytes > HARD_MAX_BYTES
        || req.max_dom_nodes > HARD_MAX_NODES
        || req.max_depth > HARD_MAX_DEPTH
    {
        return Err(error_json(
            "RESOURCE_LIMIT_EXCEEDED",
            "requested limits exceed bridge hard caps",
        ));
    }
    let parsed = match Url::parse(&req.url) {
        Ok(u) => u,
        Err(_) => return Err(error_json("INVALID_URL", "invalid URL")),
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(error_json("POLICY_DENIED", "scheme not allowed"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(error_json("POLICY_DENIED", "URL credentials not allowed"));
    }
    let host = host_of(&parsed);
    if host.is_empty() {
        return Err(error_json(
            "POLICY_DENIED",
            "destination host not allowlisted",
        ));
    }
    if req.enforce_pinned != Some(true) {
        let allowed = req
            .allowed_hosts
            .iter()
            .any(|h| h.trim().to_ascii_lowercase() == host);
        if !allowed {
            return Err(error_json(
                "POLICY_DENIED",
                "destination host not allowlisted",
            ));
        }
    }
    if let Some(snap) = &req.robots_snapshot {
        if snap.v != 1 || snap.origins.len() > 8 {
            return Err(error_json("PROTOCOL_ERROR", "malformed robots snapshot"));
        }
        let mut total_rules = 0usize;
        for o in &snap.origins {
            total_rules += o.allow.len() + o.disallow.len();
            let parsed_origin = Url::parse(&o.origin);
            match parsed_origin {
                Ok(u)
                    if (u.scheme() == "http" || u.scheme() == "https")
                        && u.username().is_empty()
                        && u.password().is_none() => {}
                _ => return Err(error_json("PROTOCOL_ERROR", "malformed robots snapshot")),
            }
            if o.allow.len() + o.disallow.len() > 512
                || o.allow.iter().chain(o.disallow.iter()).any(|r| r.len() > 2048)
            {
                return Err(error_json(
                    "RESOURCE_LIMIT_EXCEEDED",
                    "robots snapshot too large",
                ));
            }
        }
        if total_rules > 2048 {
            return Err(error_json(
                "RESOURCE_LIMIT_EXCEEDED",
                "robots snapshot too large",
            ));
        }
    }
    Ok(parsed)
}

// ---------------------------------------------------------------------------
// Shared-classifier mirror (src/core/url-policy.ts IP tables) + enforcing proxy
// ---------------------------------------------------------------------------

fn v4_in(ip: u32, network: &str, bits: u32) -> bool {
    let mut octets = network.split('.');
    let mut base: u32 = 0;
    for _ in 0..4 {
        let o: u32 = octets.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        base = (base << 8) | o;
    }
    let mask: u32 = if bits == 0 {
        0
    } else {
        u32::MAX << (32 - bits)
    };
    (ip & mask) == (base & mask)
}

fn v6_in(ip: u128, network: &str, bits: u32) -> bool {
    let Ok(base) = network.parse::<std::net::Ipv6Addr>() else {
        return false;
    };
    let base = u128::from(base);
    let mask: u128 = if bits == 0 {
        0
    } else {
        u128::MAX << (128 - bits)
    };
    (ip & mask) == (base & mask)
}

/// Mirror of classifyAddress() blocked ranges in src/core/url-policy.ts.
/// Keep in sync: unit tests pin representative addresses from every range.
fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let ip = u32::from(v4);
            const RANGES: &[(&str, u32)] = &[
                ("0.0.0.0", 8),
                ("10.0.0.0", 8),
                ("100.64.0.0", 10),
                ("127.0.0.0", 8),
                ("169.254.0.0", 16),
                ("172.16.0.0", 12),
                ("192.0.0.0", 24),
                ("192.0.2.0", 24),
                ("192.168.0.0", 16),
                ("198.18.0.0", 15),
                ("198.51.100.0", 24),
                ("203.0.113.0", 24),
                ("224.0.0.0", 4),
                ("240.0.0.0", 4),
                ("255.255.255.255", 32),
            ];
            RANGES.iter().any(|(n, b)| v4_in(ip, n, *b))
        }
        IpAddr::V6(v6) => {
            let ip = u128::from(v6);
            const RANGES: &[(&str, u32)] = &[
                ("::1", 128),
                ("::", 128),
                // IPv4-compatible ::/96 (deprecated): never public.
                ("::", 96),
                ("::ffff:0:0", 96),
                ("100::", 64),
                ("2001::", 32),
                ("2001:2::", 48),
                ("2001:db8::", 32),
                ("2002::", 16),
                ("fc00::", 7),
                ("fe80::", 10),
                ("ff00::", 8),
                ("64:ff9b::", 96),
                ("64:ff9b:1::", 48),
            ];
            RANGES.iter().any(|(n, b)| v6_in(ip, n, *b))
        }
    }
}

/// OX cycle-4: centralized request-policy hook (bridge impl), evaluated
/// by oxibrowser-core HttpClient BEFORE wreq dispatch and per redirect
/// hop. Defense-in-depth alongside (never instead of) the enforcing
/// proxy: this hook sees method/scheme/port/literal-IP/credentials for
/// EVERY browser HTTP request (navigation, subresources fetched by the
/// session layer, JS fetch/XHR); the proxy remains the boundary that
/// resolves once, classifies every address, and dials validated IPs.
/// OX cycle-5: minimal RFC 9309 path matcher mirroring the TypeScript
/// engine semantics (src/security/robots.ts `isPathAllowed`):
/// percent-decode the path (Latin-1 char expansion, as TS), patterns are
/// raw; longest matching pattern wins (UTF-16 length), Allow wins ties;
/// empty pattern = no rule; trailing `$` anchors; `*` is a wildcard.
/// Pinned by docs/security/robots-vectors.json generated from the TS engine.
fn robots_percent_decode_chars(input: &str) -> Vec<char> {
    let bytes = input.as_bytes();
    let mut out: Vec<char> = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(s) = std::str::from_utf8(&bytes[i + 1..i + 3])
            && let Ok(v) = u8::from_str_radix(s, 16)
        {
            out.push(v as char);
            i += 3;
        } else {
            out.push(bytes[i] as char);
            i += 1;
        }
    }
    out
}

fn robots_glob_match(pat: &[char], text: &[char], anchored: bool) -> bool {
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_p, mut star_t) = (usize::MAX, 0usize);
    let mut steps = 0usize;
    while ti < text.len() {
        steps += 1;
        if steps > 1_000_000 {
            return false;
        }
        if pi == pat.len() {
            return !anchored;
        }
        if pat[pi] == '*' {
            star_p = pi;
            star_t = ti;
            pi += 1;
        } else if pat[pi] == text[ti] {
            pi += 1;
            ti += 1;
        } else if star_p != usize::MAX {
            pi = star_p + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }
    while pi < pat.len() && pat[pi] == '*' {
        pi += 1;
    }
    pi == pat.len()
}

fn robots_allows(allow: &[String], disallow: &[String], raw_path: &str) -> bool {
    let path = robots_percent_decode_chars(raw_path);
    let mut best: Option<(usize, bool)> = None;
    let consider = |pattern: &str, allowed: bool, best: &mut Option<(usize, bool)>| {
        if pattern.is_empty() {
            return;
        }
        let anchored = pattern.ends_with('$');
        let body: Vec<char> = if anchored {
            pattern[..pattern.len() - 1].chars().collect()
        } else {
            pattern.chars().collect()
        };
        if !robots_glob_match(&body, &path, anchored) {
            return;
        }
        let len = pattern.encode_utf16().count();
        let replace = match *best {
            None => true,
            Some((best_len, _)) => len > best_len || (len == best_len && allowed),
        };
        if replace {
            *best = Some((len, allowed));
        }
    };
    for d in disallow {
        consider(d, false, &mut best);
    }
    for a in allow {
        consider(a, true, &mut best);
    }
    best.map(|(_, allowed)| allowed).unwrap_or(true)
}

fn origin_of(url: &Url) -> String {
    let host = host_of(url);
    let host_disp = if host.contains(':') {
        format!("[{host}]")
    } else {
        host
    };
    match url.port() {
        Some(port) => format!("{}://{}:{port}", url.scheme(), host_disp),
        None => format!("{}://{}", url.scheme(), host_disp),
    }
}

#[derive(Debug)]
struct BridgeRequestPolicy {
    pinned: bool,
    allowed_hosts: Vec<String>,
    robots: Option<RobotsSnapshotIn>,
}

impl oxibrowser_core::network::client::RequestPolicy for BridgeRequestPolicy {
    fn evaluate(&self, method: &str, url: &Url, headers: &[(String, String)]) -> bool {
        let m = method.trim().to_ascii_uppercase();
        if m != "GET" && m != "HEAD" {
            return false;
        }
        if url.scheme() != "http" && url.scheme() != "https" {
            return false;
        }
        if !url.username().is_empty() || url.password().is_some() {
            return false;
        }
        // Credential headers are denied at the policy boundary (the
        // cookie provider is also detached under a policy): page JS
        // must not smuggle Cookie/Authorization through fetch/XHR.
        if headers.iter().any(|(name, _)| {
            let n = name.trim().to_ascii_lowercase();
            n == "cookie" || n == "authorization" || n == "proxy-authorization"
        }) {
            return false;
        }
        let host = host_of(url);
        if host.is_empty() {
            return false;
        }
        let fixture = self.allowed_hosts.iter().any(|h| h == &host);
        if fixture {
            // Operator-allowlisted tier (ephemeral fixture listeners):
            // destination allowed on any port; robots gate below applies.
            return self.robots_allows_url(url);
        }
        if !self.pinned {
            return false;
        }
        // Pinned tier: literal blocked IPs denied here as well as at the
        // proxy; hostnames are resolved+classified by the proxy.
        if let Ok(ip) = host.parse::<IpAddr>()
            && is_blocked_ip(ip)
        {
            return false;
        }
        let port_ok = match url.port() {
            None => true,
            Some(80) | Some(443) => true,
            _ => false,
        };
        port_ok && self.robots_allows_url(url)
    }
}

impl BridgeRequestPolicy {
    /// G5 gate: with a snapshot installed, every request must match a
    /// snapshotted origin (fail closed on miss) and pass its rules.
    /// Without a snapshot the gate is inactive (legacy/direct callers).
    fn robots_allows_url(&self, url: &Url) -> bool {
        let Some(snap) = &self.robots else {
            return true;
        };
        let origin = origin_of(url);
        let Some(entry) = snap.origins.iter().find(|o| o.origin == origin) else {
            return false;
        };
        let mut path = url.path().to_string();
        if let Some(q) = url.query() {
            path.push('?');
            path.push_str(q);
        }
        robots_allows(&entry.allow, &entry.disallow, &path)
    }
}

const HARD_MAX_PROXY_REQUESTS: usize = 256;

#[derive(Clone)]
struct ProxyPolicy {
    allowed_hosts: Vec<String>,
    pinned: bool,
    max_response_bytes: usize,
    /// Destination ports the proxy will dial. Production construction sets
    /// this to [80, 443] (never request-controlled); fixtures may list their
    /// ephemeral listener port explicitly (F7).
    allowed_ports: Vec<u16>,
    /// OX cycle-4: hard cap on proxy-handled connections per bridge
    /// process (navigation + subresources + JS fetch storms). Excess
    /// connections receive 403 without dialing.
    max_requests: usize,
    request_count: Arc<std::sync::atomic::AtomicUsize>,
}

/// Resolve once, classify every address (pinned tier), dial the first validated.
async fn resolve_and_pin(host: &str, port: u16, policy: &ProxyPolicy) -> Option<SocketAddr> {
    if host.contains('%') {
        return None;
    }
    let lower = host.to_ascii_lowercase();
    let fixture_tier = policy
        .allowed_hosts
        .iter()
        .any(|h| h.trim().to_ascii_lowercase() == lower);
    // Port gate (F7): for non-allowlisted hosts (the pinned tier that can
    // reach arbitrary public IPs) both CONNECT tunnels and plain-http
    // proxying dial only allowlisted ports ([80, 443] in production).
    // Previously any port on a public IP was dialable (CONNECT host:22).
    // Operator-allowlisted fixture hosts are exempt: fixture servers bind
    // ephemeral ports and the allowlist itself is operator-controlled env
    // (gate defaults off; see browser-adapter.ts).
    if !fixture_tier && !policy.allowed_ports.contains(&port) {
        return None;
    }
    let ips: Vec<IpAddr> = if let Ok(ip) = host.parse::<IpAddr>() {
        vec![ip]
    } else {
        let addrs = tokio::net::lookup_host((host, port)).await.ok()?;
        let mut v: Vec<IpAddr> = addrs.map(|a| a.ip()).collect();
        v.dedup();
        v
    };
    if ips.is_empty() {
        return None;
    }
    if fixture_tier {
        return ips.first().map(|ip| SocketAddr::new(*ip, port));
    }
    if !policy.pinned {
        return None;
    }
    if ips.iter().any(|ip| is_blocked_ip(*ip)) {
        return None;
    }
    ips.first().map(|ip| SocketAddr::new(*ip, port))
}

fn parse_authority(authority: &str, default_port: u16) -> Option<(String, u16)> {
    let authority = authority.trim();
    if let Some(rest) = authority.strip_prefix('[') {
        let end = rest.find(']')?;
        let host = &rest[..end];
        let port = rest[end + 1..]
            .strip_prefix(':')
            .and_then(|p| p.parse().ok())
            .unwrap_or(default_port);
        return Some((host.to_string(), port));
    }
    match authority.rsplit_once(':') {
        Some((host, port)) if !host.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => {
            Some((host.to_string(), port.parse().ok()?))
        }
        _ => Some((authority.to_string(), default_port)),
    }
}

fn is_stripped_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "cookie"
            | "authorization"
            | "proxy-authorization"
            | "proxy-connection"
            | "connection"
            | "keep-alive"
            | "te"
            | "trailer"
            | "transfer-encoding"
    )
}

async fn write_forbidden(stream: &mut TcpStream) {
    let _ = stream
        .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        .await;
    let _ = stream.shutdown().await;
}

/// Bidirectional copy with per-direction byte caps; stops at either cap.
async fn tunnel_capped(
    client: &mut TcpStream,
    upstream: &mut TcpStream,
    cap_up: usize,
    cap_down: usize,
) {
    let mut up = 0usize;
    let mut down = 0usize;
    let mut cbuf = vec![0u8; 16384];
    let mut ubuf = vec![0u8; 16384];
    loop {
        tokio::select! {
            r = client.read(&mut cbuf) => {
                match r {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        up += n;
                        if up > cap_up || upstream.write_all(&cbuf[..n]).await.is_err() { break; }
                    }
                }
            }
            r = upstream.read(&mut ubuf) => {
                match r {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        down += n;
                        if down > cap_down || client.write_all(&ubuf[..n]).await.is_err() { break; }
                    }
                }
            }
        }
    }
}

async fn handle_proxy_conn(mut client: TcpStream, policy: Arc<ProxyPolicy>) {
    // OX cycle-4: count every connection (denied ones included) so a
    // request storm is capped regardless of destination policy outcome.
    let n = policy
        .request_count
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1;
    if n > policy.max_requests {
        write_forbidden(&mut client).await;
        return;
    }
    // Read request head (bounded, timed).
    let mut head: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    let read_head = async {
        loop {
            match client.read(&mut chunk).await {
                Ok(0) => break,
                Ok(n) => {
                    head.extend_from_slice(&chunk[..n]);
                    if head.windows(4).any(|w| w == b"\r\n\r\n") || head.len() > 64 * 1024 {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    };
    if tokio::time::timeout(Duration::from_secs(5), read_head)
        .await
        .is_err()
        || head.is_empty()
    {
        return;
    }
    let head_text = String::from_utf8_lossy(&head).into_owned();
    let mut lines = head_text.lines();
    let first = lines.next().unwrap_or_default().to_string();
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or_default().to_ascii_uppercase();
    let target = parts.next().unwrap_or_default().to_string();
    let header_lines: Vec<String> = lines.map(|l| l.to_string()).collect();
    // Bytes already read beyond the head belong to the request body stream.
    let head_end = head
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .map(|i| i + 4)
        .unwrap_or(head.len());
    let rest: Vec<u8> = head.iter().skip(head_end).cloned().collect();

    if method == "CONNECT" {
        let Some((host, port)) = parse_authority(&target, 443) else {
            write_forbidden(&mut client).await;
            return;
        };
        let Some(addr) = resolve_and_pin(&host, port, &policy).await else {
            write_forbidden(&mut client).await;
            return;
        };
        let upstream =
            tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(addr)).await;
        let mut upstream = match upstream {
            Ok(Ok(s)) => s,
            _ => {
                write_forbidden(&mut client).await;
                return;
            }
        };
        if client
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await
            .is_err()
        {
            return;
        }
        if !rest.is_empty() {
            let _ = upstream.write_all(&rest).await;
        }
        tunnel_capped(
            &mut client,
            &mut upstream,
            1024 * 1024,
            policy
                .max_response_bytes
                .saturating_mul(2)
                .saturating_add(64 * 1024),
        )
        .await;
        return;
    }

    // Plain-http absolute-form (or origin-form with Host): GET/HEAD only.
    if method != "GET" && method != "HEAD" {
        write_forbidden(&mut client).await;
        return;
    }
    let url = if target.starts_with("http://") || target.starts_with("https://") {
        match Url::parse(&target) {
            Ok(u) => u,
            Err(_) => {
                write_forbidden(&mut client).await;
                return;
            }
        }
    } else {
        let host_hdr = header_lines.iter().find_map(|l| {
            let (n, v) = l.split_once(':')?;
            if n.trim().eq_ignore_ascii_case("host") {
                Some(v.trim().to_string())
            } else {
                None
            }
        });
        let Some(host_hdr) = host_hdr else {
            write_forbidden(&mut client).await;
            return;
        };
        match Url::parse(&format!("http://{}{}", host_hdr, target)) {
            Ok(u) => u,
            Err(_) => {
                write_forbidden(&mut client).await;
                return;
            }
        }
    };
    if url.scheme() != "http" {
        // https must arrive via CONNECT; anything else is denied here.
        write_forbidden(&mut client).await;
        return;
    }
    let host = host_of(&url);
    let port = url.port().unwrap_or(80);
    let Some(addr) = resolve_and_pin(&host, port, &policy).await else {
        write_forbidden(&mut client).await;
        return;
    };
    let mut upstream =
        match tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(addr)).await {
            Ok(Ok(s)) => s,
            _ => {
                write_forbidden(&mut client).await;
                return;
            }
        };
    let path = if url.path().is_empty() {
        "/"
    } else {
        url.path()
    };
    let query = url.query().map(|q| format!("?{}", q)).unwrap_or_default();
    let mut req_head = format!("{} {}{} HTTP/1.1\r\n", method, path, query);
    let mut has_host = false;
    for line in &header_lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, _)) = line.split_once(':') else {
            continue;
        };
        let name = name.trim();
        if is_stripped_header(name) {
            continue;
        }
        if name.eq_ignore_ascii_case("host") {
            has_host = true;
        }
        req_head.push_str(line);
        req_head.push_str("\r\n");
    }
    if !has_host {
        req_head.push_str(&format!("Host: {}\r\n", host));
    }
    req_head.push_str("Connection: close\r\n\r\n");
    if upstream.write_all(req_head.as_bytes()).await.is_err() {
        return;
    }
    if !rest.is_empty() {
        let _ = upstream.write_all(&rest).await;
    }
    tunnel_capped(
        &mut client,
        &mut upstream,
        256 * 1024,
        policy.max_response_bytes.saturating_add(64 * 1024),
    )
    .await;
}

async fn start_proxy(policy: ProxyPolicy) -> Option<u16> {
    let listener = TcpListener::bind("127.0.0.1:0").await.ok()?;
    let port = listener.local_addr().ok()?.port();
    let policy = Arc::new(policy);
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let p = policy.clone();
            tokio::spawn(async move {
                handle_proxy_conn(stream, p).await;
            });
        }
    });
    Some(port)
}

const VOID_ELEMENTS: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source",
    "track", "wbr",
];

fn escaped_text_len(s: &str) -> usize {
    let mut extra = 0;
    for c in s.chars() {
        match c {
            '&' => extra += 4,
            '<' | '>' => extra += 3,
            _ => {}
        }
    }
    s.len() + extra
}

fn escaped_attr_len(s: &str) -> usize {
    let mut extra = 0;
    for c in s.chars() {
        match c {
            '&' => extra += 4,
            '"' => extra += 5,
            '<' | '>' => extra += 3,
            _ => {}
        }
    }
    s.len() + extra
}

fn escape_into(s: &str, out: &mut String, attr: bool) {
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' if attr => out.push_str("&quot;"),
            _ => out.push(c),
        }
    }
}

enum Action {
    Enter(u32, usize),
    Close(String),
}

/// Bounded serializer mirroring upstream `dom_serializer` semantics exactly
/// (sorted attrs, void elements, same escaping, document emits children),
/// but checking byte/node/depth budgets *before* appending each segment, so
/// output construction is stopped at the ceiling instead of truncated after
/// an unbounded serialization.
fn serialize_bounded(
    snapshot: &DomSnapshot,
    max_bytes: usize,
    max_nodes: usize,
    max_depth: usize,
) -> Result<(String, usize), &'static str> {
    let mut buf = String::new();
    let mut elements = 0usize;
    let mut stack: Vec<Action> = vec![Action::Enter(snapshot.root_id, 0)];
    while let Some(action) = stack.pop() {
        match action {
            Action::Close(tag) => {
                let seg = format!("</{}>", tag);
                if buf.len() + seg.len() > max_bytes {
                    return Err("RESOURCE_LIMIT_EXCEEDED");
                }
                buf.push_str(&seg);
            }
            Action::Enter(id, depth) => {
                if depth > max_depth {
                    return Err("RESOURCE_LIMIT_EXCEEDED");
                }
                elements += 1;
                if elements > max_nodes {
                    return Err("RESOURCE_LIMIT_EXCEEDED");
                }
                let Some(node) = snapshot.nodes.get(&id) else {
                    continue;
                };
                match node.node_type {
                    1 => {
                        // Compute the open-tag length before allocating it.
                        let mut attrs: Vec<(&String, &String)> = node.attributes.iter().collect();
                        attrs.sort_by(|a, b| a.0.cmp(b.0));
                        let mut open_len = 1 + node.tag.len() + 1;
                        for (name, value) in &attrs {
                            open_len += 1 + name.len();
                            if !value.is_empty() {
                                open_len += 3 + escaped_attr_len(value);
                            }
                        }
                        if buf.len() + open_len > max_bytes {
                            return Err("RESOURCE_LIMIT_EXCEEDED");
                        }
                        buf.push('<');
                        buf.push_str(&node.tag);
                        for (name, value) in &attrs {
                            buf.push(' ');
                            buf.push_str(name);
                            if !value.is_empty() {
                                buf.push_str("=\"");
                                escape_into(value, &mut buf, true);
                                buf.push('"');
                            }
                        }
                        buf.push('>');
                        if VOID_ELEMENTS.contains(&node.tag.as_str()) {
                            // no children, no close tag (upstream semantics)
                        } else {
                            stack.push(Action::Close(node.tag.clone()));
                            for &child in node.children.iter().rev() {
                                stack.push(Action::Enter(child, depth + 1));
                            }
                        }
                    }
                    3 => {
                        if buf.len() + escaped_text_len(&node.text_content) > max_bytes {
                            return Err("RESOURCE_LIMIT_EXCEEDED");
                        }
                        escape_into(&node.text_content, &mut buf, false);
                    }
                    8 => {
                        let need = 7 + node.text_content.len();
                        if buf.len() + need > max_bytes {
                            return Err("RESOURCE_LIMIT_EXCEEDED");
                        }
                        buf.push_str("<!--");
                        buf.push_str(&node.text_content);
                        buf.push_str("-->");
                    }
                    _ => {
                        for &child in node.children.iter().rev() {
                            stack.push(Action::Enter(child, depth + 1));
                        }
                    }
                }
            }
        }
    }
    Ok((buf, elements))
}

fn map_core_error(err: &CoreError) -> &'static str {
    match err {
        CoreError::ConnectionTimeout(_) | CoreError::JsTimeout(_) => "TIMEOUT",
        CoreError::JsRuntimeLimit(_) => "RESOURCE_LIMIT_EXCEEDED",
        _ => "NAVIGATION_FAILED",
    }
}

async fn run(req: Request) -> String {
    let parsed = match validate_request(&req) {
        Ok(u) => u,
        Err(e) => return e,
    };
    let timeout = Duration::from_millis(req.timeout_ms);
    let pinned = req.enforce_pinned == Some(true);

    let proxy_port = start_proxy(ProxyPolicy {
        allowed_hosts: req
            .allowed_hosts
            .iter()
            .map(|h| h.trim().to_ascii_lowercase())
            .collect(),
        pinned,
        max_response_bytes: req.max_response_bytes,
        // Production port policy (F7): web ports only for pinned-tier
        // destinations, fixed here — never derived from the request.
        // Operator-allowlisted fixture hosts are exempt inside
        // resolve_and_pin (ephemeral fixture listeners).
        allowed_ports: vec![80, 443],
        max_requests: HARD_MAX_PROXY_REQUESTS,
        request_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
    })
    .await;
    let Some(proxy_port) = proxy_port else {
        return error_json("INTERNAL", "browser bridge failed");
    };

    // Fixture tier (default): upstream precheck disabled (it would block
    // loopback fixture hosts); the proxy allowlist tier is the boundary.
    // Pinned tier: upstream precheck stays on as a second layer behind the
    // proxy's resolve-once/classify/dial-IP enforcement.
    let config = BrowserConfig {
        // S5.2 vendored patch: no WebSocket constructor, no bridge thread.
        disable_websocket: true,
        defer_window_globals: true,
        enable_ssrf_filter: pinned,
        accept_invalid_certs: false,
        proxy: Some(format!("http://127.0.0.1:{}", proxy_port)),
        http_username: None,
        http_password: None,
        cookie_file: None,
        enable_rendering: false,
        // OX cycle-4: mediate every HttpClient dispatch (incl. redirect
        // hops) before TLS; cookie provider is detached under a policy.
        request_policy: Some(Arc::new(BridgeRequestPolicy {
            pinned,
            allowed_hosts: req
                .allowed_hosts
                .iter()
                .map(|h| h.trim().to_ascii_lowercase())
                .collect(),
            robots: req.robots_snapshot.clone(),
        })),
        max_sessions: 1,
        default_timeout: timeout,
        navigation_timeout_ms: req.timeout_ms,
        nav_script_timeout_ms: req.timeout_ms,
        js_timeout_ms: req.timeout_ms,
        nav_script_max_loop_iterations: 2_000_000,
        js_max_loop_iterations: 2_000_000,
        max_response_body_bytes: req.max_response_bytes,
        // OX cycle-3 candidate: enforce the already-quoted request budgets
        // at DOM construction time inside oxibrowser-core (vendored
        // RenderDocument counters), not only at serialization. Text/attr
        // budgets derive from the serialized-output cap (retained DOM
        // text/attrs can never legitimately exceed servable output).
        dom_max_nodes: req.max_dom_nodes,
        dom_max_depth: req.max_depth,
        dom_max_text_bytes: req.max_serialized_bytes,
        dom_max_attr_bytes: req.max_serialized_bytes,
        ..Default::default()
    };

    let work = async {
        let browser = Browser::new(config)
            .await
            .map_err(|_| "NAVIGATION_FAILED")?;
        let session = browser
            .new_session()
            .await
            .map_err(|_| "NAVIGATION_FAILED")?;
        let result: Result<String, &'static str> = async {
            let mut guard = session.write().await;
            guard
                .navigate(parsed.as_str())
                .await
                .map_err(|e| map_core_error(&e))?;
            let final_url = guard
                .current_url()
                .map(|u| u.as_str().to_string())
                .unwrap_or_else(|| parsed.as_str().to_string());
            let final_parsed = Url::parse(&final_url).map_err(|_| "NAVIGATION_FAILED")?;
            let final_host = host_of(&final_parsed);
            if pinned {
                // Defense-in-depth post-check (the proxy is the boundary):
                // non-allowlisted final hosts must classify public.
                let allowlisted = req
                    .allowed_hosts
                    .iter()
                    .any(|h| h.trim().to_ascii_lowercase() == final_host);
                if !allowlisted {
                    match final_host.parse::<IpAddr>() {
                        Ok(ip) => {
                            if is_blocked_ip(ip) {
                                return Err("POLICY_DENIED");
                            }
                        }
                        Err(_) => {
                            let resolved =
                                tokio::net::lookup_host((final_host.as_str(), 443)).await;
                            match resolved {
                                Ok(addrs) => {
                                    if addrs.map(|a| a.ip()).any(is_blocked_ip) {
                                        return Err("POLICY_DENIED");
                                    }
                                }
                                Err(_) => return Err("POLICY_DENIED"),
                            }
                        }
                    }
                }
            } else {
                let allowed = req
                    .allowed_hosts
                    .iter()
                    .any(|h| h.trim().to_ascii_lowercase() == final_host);
                if !allowed {
                    return Err("POLICY_DENIED");
                }
            }
            let snapshot = guard
                .dom_snapshot()
                .await
                .map_err(|e| match map_core_error(&e) {
                    "TIMEOUT" => "TIMEOUT",
                    "RESOURCE_LIMIT_EXCEEDED" => "RESOURCE_LIMIT_EXCEEDED",
                    _ => "SERIALIZE_FAILED",
                })?
                .ok_or("SERIALIZE_FAILED")?;
            let (html, elements) = serialize_bounded(
                &snapshot,
                req.max_serialized_bytes,
                req.max_dom_nodes,
                req.max_depth,
            )?;
            let _ = guard.close().await;
            let line = serde_json::to_string(&OkResponse {
                version: 1,
                status: "ok",
                final_url,
                html,
                elements,
            })
            .map_err(|_| "SERIALIZE_FAILED")?;
            Ok(line)
        }
        .await;
        result
    };

    match tokio::time::timeout(timeout, work).await {
        Ok(Ok(line)) => line,
        Ok(Err(code)) => error_json(
            code,
            match code {
                "POLICY_DENIED" => "destination not allowlisted",
                "RESOURCE_LIMIT_EXCEEDED" => "resource limit exceeded",
                "SERIALIZE_FAILED" => "DOM serialization failed",
                _ => "browser navigation failed",
            },
        ),
        Err(_) => error_json("TIMEOUT", "browser execution timed out"),
    }
}

/// OX cycle-5 (G6): hard-ish data-segment ceiling for the bridge
/// process. Linux RLIMIT_DATA bounds heap/mmap data growth; exceeding
/// allocations abort the process (adapter maps empty stdout to
/// INTERNAL; the Node service is unaffected). Best-effort setrlimit —
/// failure is ignored (container cgroup + adapter RSS monitor remain).
/// 512 MiB measured: normal fixtures (≤111 MiB RSS) and a 200 MB
/// transient-string fixture unaffected (256/384 MiB broke that fixture:
/// baseline DATA usage incl. thread stacks leaves <200 MiB headroom).
/// Gradual heap growth is stopped earlier by the adapter RSS monitor
/// (192 MiB) with a structured error; this ceiling only backstops
/// spike allocations between monitor polls. Not a container guarantee.
const BRIDGE_DATA_LIMIT_BYTES: u64 = 512 * 1024 * 1024;

#[cfg(unix)]
fn apply_data_limit(bytes: u64) {
    #[repr(C)]
    struct Rlimit {
        cur: u64,
        max: u64,
    }
    unsafe extern "C" {
        fn setrlimit(resource: i32, rl: *const Rlimit) -> i32;
    }
    const RLIMIT_DATA: i32 = 2; // Linux asm-generic RLIMIT_DATA
    let rl = Rlimit { cur: bytes, max: bytes };
    unsafe {
        setrlimit(RLIMIT_DATA, &rl);
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    #[cfg(unix)]
    apply_data_limit(BRIDGE_DATA_LIMIT_BYTES);
    let stdin = io::stdin();
    let mut limited = stdin.lock().take((MAX_REQUEST_LINE + 1) as u64);
    let mut buf = Vec::new();
    let _ = limited.read_to_end(&mut buf);
    let line = String::from_utf8_lossy(&buf).trim().to_string();
    let response = match serde_json::from_str::<Request>(&line) {
        Ok(req) => run(req).await,
        Err(_) => error_json("PROTOCOL_ERROR", "malformed bridge request"),
    };
    let mut out = io::stdout().lock();
    let _ = writeln!(out, "{}", response);
    let _ = out.flush();
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxibrowser_core::js::dom_snapshot::DomNode;
    use std::collections::HashMap;

    fn elem(id: u32, tag: &str, attrs: Vec<(&str, &str)>, children: Vec<u32>) -> DomNode {
        DomNode {
            id,
            tag: tag.to_string(),
            attributes: attrs
                .into_iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            text_content: String::new(),
            children,
            parent: None,
            node_type: 1,
        }
    }

    fn text(id: u32, content: &str) -> DomNode {
        DomNode {
            id,
            tag: String::new(),
            attributes: HashMap::new(),
            text_content: content.to_string(),
            children: vec![],
            parent: None,
            node_type: 3,
        }
    }

    fn snapshot(nodes: Vec<DomNode>, root: u32) -> DomSnapshot {
        let mut s = DomSnapshot::empty();
        s.nodes = nodes.into_iter().map(|n| (n.id, n)).collect();
        s.root_id = root;
        s
    }

    #[test]
    fn serializes_sorted_attrs_and_escapes() {
        let snap = snapshot(
            vec![
                elem(1, "div", vec![("id", "x\"1"), ("class", "a&b")], vec![2]),
                text(2, "a<b>&c"),
            ],
            1,
        );
        let (html, _) = serialize_bounded(&snap, 1024, 100, 16).unwrap();
        assert_eq!(
            html,
            r#"<div class="a&amp;b" id="x&quot;1">a&lt;b&gt;&amp;c</div>"#
        );
    }

    #[test]
    fn enforces_byte_budget_before_allocating() {
        let snap = snapshot(
            vec![elem(1, "p", vec![], vec![2]), text(2, &"x".repeat(5000))],
            1,
        );
        assert_eq!(
            serialize_bounded(&snap, 1024, 100, 16),
            Err("RESOURCE_LIMIT_EXCEEDED")
        );
    }

    #[test]
    fn enforces_node_and_depth_budgets() {
        let snap = snapshot(
            vec![
                elem(1, "div", vec![], vec![2]),
                elem(2, "div", vec![], vec![3]),
                text(3, "x"),
            ],
            1,
        );
        assert_eq!(
            serialize_bounded(&snap, 1024, 100, 1),
            Err("RESOURCE_LIMIT_EXCEEDED")
        );
        assert_eq!(
            serialize_bounded(&snap, 1024, 2, 16),
            Err("RESOURCE_LIMIT_EXCEEDED")
        );
        assert!(serialize_bounded(&snap, 1024, 100, 16).is_ok());
    }

    #[test]
    fn void_elements_match_upstream_semantics() {
        let snap = snapshot(
            vec![
                elem(1, "input", vec![("disabled", "")], vec![2]),
                text(2, "ignored"),
            ],
            1,
        );
        let (html, _) = serialize_bounded(&snap, 1024, 100, 16).unwrap();
        assert_eq!(html, "<input disabled>");
    }

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn classifier_matches_shared_table() {
        for blocked in [
            "0.0.0.1",
            "10.0.0.1",
            "100.64.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "172.16.0.5",
            "192.0.0.1",
            "192.0.2.1",
            "192.168.1.1",
            "198.18.0.1",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "::1",
            "::",
            "::ffff:127.0.0.1",
            "100::1",
            "2001::1",
            "2001:2::1",
            "2001:db8::1",
            "2002:7f00:1::",
            "fc00::1",
            "fd00::1",
            "fe80::1",
            "ff02::1",
            "64:ff9b::a9fe:a9fe",
            "64:ff9b:1::1",
        ] {
            assert!(is_blocked_ip(ip(blocked)), "expected blocked: {blocked}");
        }
        for allowed in [
            "8.8.8.8",
            "93.184.216.34",
            "1.1.1.1",
            "2001:4860:4860::8888",
            "2606:4700:4700::1111",
        ] {
            assert!(!is_blocked_ip(ip(allowed)), "expected allowed: {allowed}");
        }
    }

    #[tokio::test]
    async fn proxy_denies_loopback_in_pinned_tier_without_dialing() {
        // Origin server that must never be contacted in pinned tier.
        let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_port = origin.local_addr().unwrap().port();
        let hits = Arc::new(std::sync::atomic::AtomicU32::new(0));
        let hits_clone = hits.clone();
        let origin_task = tokio::spawn(async move {
            loop {
                match origin.accept().await {
                    Ok(_) => hits_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst),
                    Err(_) => break,
                };
            }
        });
        let policy = ProxyPolicy {
            allowed_hosts: vec![],
            pinned: true,
            max_response_bytes: 1024 * 1024,
            allowed_ports: vec![origin_port],
            max_requests: 256,
            request_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        };
        let port = start_proxy(policy).await.unwrap();
        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client
            .write_all(
                format!(
                    "CONNECT 127.0.0.1:{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n",
                    origin_port, origin_port
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut resp = [0u8; 64];
        let n = tokio::time::timeout(Duration::from_secs(3), client.read(&mut resp))
            .await
            .unwrap()
            .unwrap();
        let text = String::from_utf8_lossy(&resp[..n]).into_owned();
        assert!(text.contains("403"), "expected 403, got: {text}");
        origin_task.abort();
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn proxy_allows_allowlisted_loopback_and_tunnels() {
        let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_port = origin.local_addr().unwrap().port();
        let server_task = tokio::spawn(async move {
            let (mut s, _) = origin.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let n = s.read(&mut buf).await.unwrap_or(0);
            let _ = s.write_all(&buf[..n.min(4)]).await;
            s
        });
        let policy = ProxyPolicy {
            allowed_hosts: vec!["127.0.0.1".to_string()],
            pinned: false,
            max_response_bytes: 1024 * 1024,
            allowed_ports: vec![origin_port],
            max_requests: 256,
            request_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        };
        let port = start_proxy(policy).await.unwrap();
        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client
            .write_all(
                format!(
                    "CONNECT 127.0.0.1:{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n",
                    origin_port, origin_port
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut resp = vec![0u8; 128];
        let n = tokio::time::timeout(Duration::from_secs(3), client.read(&mut resp))
            .await
            .unwrap()
            .unwrap();
        let text = String::from_utf8_lossy(&resp[..n]).into_owned();
        assert!(text.contains("200"), "expected 200 tunnel, got: {text}");
        client.write_all(b"PING").await.unwrap();
        let mut echo = [0u8; 4];
        tokio::time::timeout(Duration::from_secs(3), client.read_exact(&mut echo))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&echo, b"PING");
        server_task.abort();
    }

    // F7 (isolated): the port gate itself refuses non-allowlisted ports for
    // pinned-tier (public) destinations before any dialing; 443 passes the
    // gate and classification then admits the public address.
    #[tokio::test]
    async fn port_gate_refuses_non_web_ports_for_pinned_hosts() {
        let policy = ProxyPolicy {
            allowed_hosts: vec![],
            pinned: true,
            max_response_bytes: 1024 * 1024,
            allowed_ports: vec![80, 443],
            max_requests: 256,
            request_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        };
        assert!(resolve_and_pin("93.184.216.34", 22, &policy).await.is_none());
        assert!(resolve_and_pin("93.184.216.34", 8443, &policy).await.is_none());
        assert_eq!(
            resolve_and_pin("93.184.216.34", 443, &policy).await,
            Some("93.184.216.34:443".parse().unwrap())
        );
        // Operator-allowlisted fixture hosts keep any-port access (ephemeral
        // fixture listeners); this is the tier the TS fixture suite uses.
        let fixture = ProxyPolicy {
            allowed_hosts: vec!["127.0.0.1".to_string()],
            pinned: false,
            max_response_bytes: 1024 * 1024,
            allowed_ports: vec![443],
            max_requests: 256,
            request_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        };
        assert!(resolve_and_pin("127.0.0.1", 54321, &fixture).await.is_some());
    }

    // F7: the proxy must refuse to dial non-allowlisted ports (production:
    // [80, 443]) in the pinned tier — for CONNECT tunnels and plain-http
    // requests alike — and must never contact the origin.
    #[tokio::test]
    async fn proxy_denies_non_allowlisted_ports_without_dialing() {
        let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_port = origin.local_addr().unwrap().port();
        let hits = Arc::new(std::sync::atomic::AtomicU32::new(0));
        let hits_clone = hits.clone();
        let origin_task = tokio::spawn(async move {
            loop {
                match origin.accept().await {
                    Ok(_) => hits_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst),
                    Err(_) => break,
                };
            }
        });
        let policy = ProxyPolicy {
            allowed_hosts: vec![],
            pinned: true,
            max_response_bytes: 1024 * 1024,
            allowed_ports: vec![443],
            max_requests: 256,
            request_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        };
        let port = start_proxy(policy).await.unwrap();

        // CONNECT to the ephemeral origin port: denied (port gate).
        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client
            .write_all(
                format!(
                    "CONNECT 127.0.0.1:{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n",
                    origin_port, origin_port
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut resp = [0u8; 64];
        let n = tokio::time::timeout(Duration::from_secs(3), client.read(&mut resp))
            .await
            .unwrap()
            .unwrap();
        let text = String::from_utf8_lossy(&resp[..n]).into_owned();
        assert!(text.contains("403"), "expected 403 for CONNECT port, got: {text}");

        // Plain-http GET via the proxy to the same non-allowlisted port: denied.
        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client
            .write_all(
                format!(
                    "GET http://127.0.0.1:{}/ HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n",
                    origin_port, origin_port
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut resp = [0u8; 64];
        let n = tokio::time::timeout(Duration::from_secs(3), client.read(&mut resp))
            .await
            .unwrap()
            .unwrap();
        let text = String::from_utf8_lossy(&resp[..n]).into_owned();
        assert!(text.contains("403"), "expected 403 for http port, got: {text}");

        origin_task.abort();
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[test]
    fn classifier_matches_shared_vectors() {
        // Canonical matrix shared with the TypeScript classifier
        // (docs/security/ip-classification-vectors.json; S5.2 drift guard).
        #[derive(serde::Deserialize)]
        struct VectorFile {
            cases: Vec<VectorCase>,
        }
        #[derive(serde::Deserialize)]
        struct VectorCase {
            ip: String,
            blocked: bool,
        }
        let raw = include_str!("../../../docs/security/ip-classification-vectors.json");
        let parsed: VectorFile = serde_json::from_str(raw).expect("vectors JSON parses");
        assert!(parsed.cases.len() > 80, "vector matrix too small");
        for case in &parsed.cases {
            let addr: IpAddr = case
                .ip
                .parse()
                .unwrap_or_else(|_| panic!("bad vector ip {}", case.ip));
            assert_eq!(
                is_blocked_ip(addr),
                case.blocked,
                "classification mismatch for {}",
                case.ip
            );
        }
    }

    #[test]
    fn document_node_emits_children_only() {
        let mut doc = text(1, "");
        doc.node_type = 9;
        doc.children = vec![2];
        let snap = snapshot(
            vec![doc, elem(2, "body", vec![], vec![3]), text(3, "hi")],
            1,
        );
        let (html, _) = serialize_bounded(&snap, 1024, 100, 16).unwrap();
        assert_eq!(html, "<body>hi</body>");
    }

    // OX cycle-3: DOM construction budget - bigdomClass fixture must fail
    // fast with RESOURCE_LIMIT_EXCEEDED under a small node cap, and a
    // hydrated fixture under generous caps must still succeed.
    async fn serve_once<F>(make_body: F) -> u16
    where
        F: Fn() -> String + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let make_body = Arc::new(make_body);
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else {
                    break;
                };
                let make_body = make_body.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = s.read(&mut buf).await;
                    let body = make_body();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = s.write_all(resp.as_bytes()).await;
                });
            }
        });
        port
    }

    #[tokio::test]
    async fn dom_budget_stops_bigdom_construction() {
        let port = serve_once(|| {
            "<html><body><main><p>shell</p><script>for(let i=0;i<30000;i++){const d=document.createElement('div');d.textContent='x'+i;document.body.appendChild(d);}</script></main></body></html>".to_string()
        })
        .await;
        let req: Request = serde_json::from_value(serde_json::json!({
            "version": 1,
            "url": format!("http://127.0.0.1:{port}/bigdom"),
            "timeoutMs": 10000,
            "maxResponseBytes": 1048576,
            "maxSerializedBytes": 1048576,
            "maxDomNodes": 2000,
            "maxDepth": 512,
            "allowedHosts": ["127.0.0.1"]
        }))
        .unwrap();
        let started = std::time::Instant::now();
        let out = run(req).await;
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["status"], "error", "out: {out}");
        assert_eq!(parsed["error"]["code"], "RESOURCE_LIMIT_EXCEEDED", "out: {out}");
        // Construction stopped at the 2k cap: far below the unbounded
        // ~2.4s/197MiB bigdom profile (host-dependent; 5s is a sanity bound).
        assert!(started.elapsed() < Duration::from_secs(5), "took {:?}", started.elapsed());
    }

    #[tokio::test]
    async fn dom_budget_allows_hydrated_under_caps() {
        let port = serve_once(|| {
            "<html><body><main><p>shell</p><script>document.addEventListener('DOMContentLoaded',()=>{const a=document.createElement('article');a.textContent='Hydrated marker';document.querySelector('main').appendChild(a);});</script></main></body></html>".to_string()
        })
        .await;
        let req: Request = serde_json::from_value(serde_json::json!({
            "version": 1,
            "url": format!("http://127.0.0.1:{port}/hydrated"),
            "timeoutMs": 10000,
            "maxResponseBytes": 1048576,
            "maxSerializedBytes": 1048576,
            "maxDomNodes": 20000,
            "maxDepth": 512,
            "allowedHosts": ["127.0.0.1"]
        }))
        .unwrap();
        let out = run(req).await;
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["status"], "ok", "out: {out}");
        assert!(parsed["html"].as_str().unwrap().contains("Hydrated marker"), "out: {out}");
    }

    #[test]
    fn request_policy_truth_table() {
        use oxibrowser_core::network::client::RequestPolicy as _;
        let pinned = BridgeRequestPolicy { pinned: true, allowed_hosts: vec![], robots: None };
        let fixture = BridgeRequestPolicy {
            pinned: false,
            allowed_hosts: vec!["127.0.0.1".to_string()],
            robots: None,
        };
        let u = |s: &str| Url::parse(s).unwrap();
        assert!(pinned.evaluate("GET", &u("https://example.com/page"), &[]));
        assert!(pinned.evaluate("head", &u("http://example.com/"), &[]));
        assert!(!pinned.evaluate("POST", &u("https://example.com/"), &[]));
        assert!(!pinned.evaluate("DELETE", &u("https://example.com/"), &[]));
        assert!(!pinned.evaluate("GET", &u("https://example.com:8443/"), &[]));
        assert!(!pinned.evaluate("GET", &u("http://127.0.0.1/"), &[]));
        assert!(!pinned.evaluate("GET", &u("http://[::1]/"), &[]));
        assert!(pinned.evaluate("GET", &u("http://8.8.8.8/"), &[]));
        assert!(!pinned.evaluate("GET", &u("https://user:pass@example.com/"), &[]));
        assert!(!pinned.evaluate("GET", &u("ws://example.com/"), &[]));
        assert!(!pinned.evaluate("GET", &u("file:///etc/passwd"), &[]));
        assert!(fixture.evaluate("GET", &u("http://127.0.0.1:54321/page"), &[]));
        assert!(!fixture.evaluate("GET", &u("http://example.com/"), &[]));
        assert!(!fixture.evaluate("POST", &u("http://127.0.0.1:54321/"), &[]));
        assert!(!pinned.evaluate("GET", &u("https://example.com/"), &[("Cookie".into(), "a=b".into())]));
        assert!(!pinned.evaluate("GET", &u("https://example.com/"), &[("authorization".into(), "Bearer x".into())]));
        assert!(pinned.evaluate("GET", &u("https://example.com/"), &[("X-Custom".into(), "v".into())]));
    }

    #[tokio::test]
    async fn proxy_request_cap_denies_beyond_limit() {
        let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_port = origin.local_addr().unwrap().port();
        let server_task = tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = origin.accept().await else { break };
                tokio::spawn(async move {
                    let mut buf = [0u8; 64];
                    let _ = s.read(&mut buf).await;
                    let _ = s.write_all(b"OK").await;
                });
            }
        });
        let policy = ProxyPolicy {
            allowed_hosts: vec!["127.0.0.1".to_string()],
            pinned: false,
            max_response_bytes: 1024 * 1024,
            allowed_ports: vec![origin_port],
            max_requests: 2,
            request_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        };
        let port = start_proxy(policy).await.unwrap();
        let mut codes = Vec::new();
        for _ in 0..3 {
            let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            client
                .write_all(format!("CONNECT 127.0.0.1:{origin_port} HTTP/1.1\r\nHost: 127.0.0.1:{origin_port}\r\n\r\n").as_bytes())
                .await
                .unwrap();
            let mut resp = [0u8; 64];
            let n = tokio::time::timeout(Duration::from_secs(3), client.read(&mut resp))
                .await
                .unwrap()
                .unwrap();
            codes.push(String::from_utf8_lossy(&resp[..n]).into_owned());
        }
        assert!(codes[0].contains("200"), "first: {}", codes[0]);
        assert!(codes[1].contains("200"), "second: {}", codes[1]);
        assert!(codes[2].contains("403"), "third must be capped: {}", codes[2]);
        server_task.abort();
    }

    #[test]
    fn robots_matcher_matches_ts_vectors() {
        // Vectors generated from the TypeScript engine (isPathAllowed)
        // by a throwaway vitest in the TS candidate tree — do not edit
        // expectations by hand; regenerate from TS if semantics change.
        #[derive(serde::Deserialize)]
        struct VectorFile {
            cases: Vec<VectorCase>,
        }
        #[derive(serde::Deserialize)]
        struct VectorCase {
            allow: Vec<String>,
            disallow: Vec<String>,
            path: String,
            allowed: bool,
        }
        let raw = include_str!("../../../docs/security/robots-vectors.json");
        let parsed: VectorFile = serde_json::from_str(raw).expect("vectors JSON parses");
        assert!(parsed.cases.len() >= 20, "vector matrix too small");
        for case in &parsed.cases {
            assert_eq!(
                robots_allows(&case.allow, &case.disallow, &case.path),
                case.allowed,
                "robots mismatch: allow={:?} disallow={:?} path={}",
                case.allow,
                case.disallow,
                case.path
            );
        }
    }

    #[test]
    fn robots_snapshot_gate_denies_miss_and_disallowed() {
        use oxibrowser_core::network::client::RequestPolicy as _;
        let snap: RobotsSnapshotIn = serde_json::from_value(serde_json::json!({
            "v": 1,
            "origins": [
                {"origin": "http://127.0.0.1:4321", "allow": [], "disallow": ["/private"]},
                {"origin": "http://8.8.8.8", "allow": [], "disallow": []}
            ]
        }))
        .unwrap();
        let policy = BridgeRequestPolicy {
            pinned: false,
            allowed_hosts: vec!["127.0.0.1".to_string()],
            robots: Some(snap),
        };
        let u = |s: &str| Url::parse(s).unwrap();
        assert!(policy.evaluate("GET", &u("http://127.0.0.1:4321/public"), &[]));
        assert!(!policy.evaluate("GET", &u("http://127.0.0.1:4321/private/x"), &[]));
        // Snapshot miss (unknown origin) fails closed.
        assert!(!policy.evaluate("GET", &u("http://127.0.0.1:9999/public"), &[]));
    }

    #[tokio::test]
    async fn robots_snapshot_blocks_js_fetch_to_disallowed_path() {
        use std::sync::{Arc as StdArc, Mutex as StdMutex};
        let hits: StdArc<StdMutex<std::collections::HashMap<String, u32>>> =
            StdArc::new(StdMutex::new(std::collections::HashMap::new()));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits_srv = hits.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else { break };
                let hits_c = hits_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let path = text
                        .split_whitespace()
                        .nth(1)
                        .unwrap_or("/")
                        .to_string();
                    *hits_c.lock().unwrap().entry(path.clone()).or_default() += 1;
                    let body = if path.starts_with("/private") {
                        "SECRET-ROBOTS-DENIED".to_string()
                    } else {
                        "<html><body><main><p>shell</p><script>fetch('/private/secret').catch(()=>{});const a=document.createElement('article');a.textContent='Public hydrated text';document.querySelector('main').appendChild(a);</script></main></body></html>".to_string()
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = s.write_all(resp.as_bytes()).await;
                });
            }
        });
        let req: Request = serde_json::from_value(serde_json::json!({
            "version": 1,
            "url": format!("http://127.0.0.1:{port}/page"),
            "timeoutMs": 10000,
            "maxResponseBytes": 1048576,
            "maxSerializedBytes": 1048576,
            "maxDomNodes": 20000,
            "maxDepth": 512,
            "allowedHosts": ["127.0.0.1"],
            "robotsSnapshot": {
                "v": 1,
                "origins": [
                    {"origin": format!("http://127.0.0.1:{port}"), "allow": [], "disallow": ["/private"]}
                ]
            }
        }))
        .unwrap();
        let out = run(req).await;
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["status"], "ok", "out: {out}");
        let html = parsed["html"].as_str().unwrap();
        assert!(html.contains("Public hydrated text"), "html: {html}");
        assert!(!html.contains("SECRET-ROBOTS-DENIED"), "html: {html}");
        let hits_map = hits.lock().unwrap();
        assert_eq!(hits_map.get("/private/secret").copied().unwrap_or(0), 0, "hits: {hits_map:?}");
    }
}
