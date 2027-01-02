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
//! requests all traverse this proxy per hop. Pinned mode requires an explicit
//! allowlist and validates every address, including allowlisted hosts. Only
//! direct, unpinned test fixtures can use loopback.
//! JS WebSocket is disabled natively via the vendored S5.2 patch
//! (vendor/oxibrowser-core: `disable_websocket` skips constructor
//! registration and the bridge thread — no JS-level stub is relied upon).
//! Remaining residuals: cookies inside TLS tunnels (fresh per-attempt jar;
//! credential headers are stripped on plain-http proxy forwards), and any
//! future upstream path that bypasses the HTTP client. Arbitrary-URL browser
//! execution therefore remains **disabled by default and NO-GO**
//! until those residuals are closed; fixture mode is for controlled hosts.
//! No inherited secrets (adapter supplies a minimal env), no external
//! listener (loopback proxy only), no daemon: one request, then exit.

use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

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
    /// Pinned mode validates all allowlisted destinations at connection time.
    /// An unpinned mode exists for direct, controlled test fixtures.
    enforce_pinned: Option<bool>,
    /// OX cycle-5 (G5): bounded robots snapshot built by Node from the
    /// shared robots engine. Pinned mode requires this snapshot.
    robots_snapshot: Option<RobotsSnapshotIn>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct RobotsOriginIn {
    origin: String,
    allow: Vec<String>,
    disallow: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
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
    // Every tier requires an explicit host. Pinned mode additionally
    // validates every connection, including these hosts.
    if !req
        .allowed_hosts
        .iter()
        .any(|h| h.trim().eq_ignore_ascii_case(&host))
    {
        return Err(error_json(
            "POLICY_DENIED",
            "destination host not allowlisted",
        ));
    }
    // Direct unpinned execution exists only for literal loopback fixtures.
    // Never allow a public host or a DNS name into the unpinned proxy.
    let fixture_host = |h: &str| matches!(h.trim(), "127.0.0.1" | "::1");
    if req.enforce_pinned != Some(true)
        && (!fixture_host(&host) || !req.allowed_hosts.iter().all(|h| fixture_host(h)))
    {
        return Err(error_json(
            "POLICY_DENIED",
            "unpinned execution requires loopback fixtures",
        ));
    }
    if req.enforce_pinned == Some(true) && req.robots_snapshot.is_none() {
        return Err(error_json("POLICY_DENIED", "robots snapshot required"));
    }
    if let Some(snap) = &req.robots_snapshot {
        if serde_json::to_vec(snap).map_or(true, |bytes| bytes.len() > 24 * 1024) {
            return Err(error_json(
                "RESOURCE_LIMIT_EXCEEDED",
                "robots snapshot too large",
            ));
        }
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
                || o.allow
                    .iter()
                    .chain(o.disallow.iter())
                    .any(|r| r.len() > 2048)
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

const HARD_MAX_NETWORK_REQUESTS: usize = 128;
const HARD_MAX_REDIRECTS: usize = 20;
const HARD_MAX_CONCURRENT_REQUESTS: usize = 16;
const HARD_MAX_AGGREGATE_BYTES: usize = 8 * 1024 * 1024;
const FAILURE_NONE: u8 = 0;
const FAILURE_RESOURCE_LIMIT: u8 = 1;
const FAILURE_POLICY_DENIED: u8 = 2;
const FAILURE_DEADLINE: u8 = 3;

/// One immutable attempt deadline and atomic accounting ledger, shared by the
/// bridge request-policy hook and every proxy connection. The TLS proxy counts
/// wire bytes conservatively (TLS framing and request headers included); body
/// readers separately count decompressed bytes.
#[derive(Debug)]
struct AttemptNetworkBudget {
    deadline: Instant,
    max_requests: usize,
    max_redirects: usize,
    max_concurrent: usize,
    max_encoded_bytes: usize,
    max_decoded_bytes: usize,
    requests: AtomicUsize,
    redirects: AtomicUsize,
    concurrent: AtomicUsize,
    encoded_bytes: AtomicUsize,
    decoded_bytes: AtomicUsize,
    failure: AtomicU8,
}

impl AttemptNetworkBudget {
    fn new(timeout: Duration, max_response_bytes: usize) -> Arc<Self> {
        let aggregate = max_response_bytes
            .saturating_mul(8)
            .min(HARD_MAX_AGGREGATE_BYTES);
        Arc::new(Self {
            deadline: Instant::now() + timeout,
            max_requests: HARD_MAX_NETWORK_REQUESTS,
            max_redirects: HARD_MAX_REDIRECTS,
            max_concurrent: HARD_MAX_CONCURRENT_REQUESTS,
            max_encoded_bytes: aggregate,
            max_decoded_bytes: aggregate,
            requests: AtomicUsize::new(0),
            redirects: AtomicUsize::new(0),
            concurrent: AtomicUsize::new(0),
            encoded_bytes: AtomicUsize::new(0),
            decoded_bytes: AtomicUsize::new(0),
            failure: AtomicU8::new(FAILURE_NONE),
        })
    }

    fn fail(&self, reason: u8) {
        let _ =
            self.failure
                .compare_exchange(FAILURE_NONE, reason, Ordering::SeqCst, Ordering::SeqCst);
    }

    fn check_deadline(&self) -> bool {
        if Instant::now() >= self.deadline {
            self.fail(FAILURE_DEADLINE);
            false
        } else {
            true
        }
    }

    fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }

    /// Reserve `amount` from `counter` without ever wrapping. The check uses
    /// subtraction, so `current + amount` cannot overflow.
    fn reserve(counter: &AtomicUsize, max: usize, amount: usize) -> bool {
        let mut current = counter.load(Ordering::SeqCst);
        loop {
            if amount > max.saturating_sub(current) {
                return false;
            }
            let next = current + amount;
            match counter.compare_exchange_weak(current, next, Ordering::SeqCst, Ordering::SeqCst) {
                Ok(_) => return true,
                Err(actual) => current = actual,
            }
        }
    }

    fn begin_request(&self) -> bool {
        if !self.check_deadline() || self.failure.load(Ordering::SeqCst) != FAILURE_NONE {
            return false;
        }
        if !Self::reserve(&self.requests, self.max_requests, 1) {
            self.fail(FAILURE_RESOURCE_LIMIT);
            return false;
        }
        if !Self::reserve(&self.concurrent, self.max_concurrent, 1) {
            self.fail(FAILURE_RESOURCE_LIMIT);
            return false;
        }
        true
    }

    fn begin_redirect(&self) -> bool {
        if !self.check_deadline() || self.failure.load(Ordering::SeqCst) != FAILURE_NONE {
            return false;
        }
        if !Self::reserve(&self.requests, self.max_requests, 1)
            || !Self::reserve(&self.redirects, self.max_redirects, 1)
        {
            self.fail(FAILURE_RESOURCE_LIMIT);
            return false;
        }
        true
    }

    fn request_finished(&self) {
        let _ = self
            .concurrent
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |active| {
                Some(active.saturating_sub(1))
            });
    }

    fn account_encoded(&self, bytes: usize) -> bool {
        if !self.check_deadline() {
            return false;
        }
        if !Self::reserve(&self.encoded_bytes, self.max_encoded_bytes, bytes) {
            self.fail(FAILURE_RESOURCE_LIMIT);
            return false;
        }
        true
    }

    fn account_decoded(&self, bytes: usize) -> bool {
        if !self.check_deadline() {
            return false;
        }
        if !Self::reserve(&self.decoded_bytes, self.max_decoded_bytes, bytes) {
            self.fail(FAILURE_RESOURCE_LIMIT);
            return false;
        }
        true
    }

    fn code(&self) -> Option<&'static str> {
        match self.failure.load(Ordering::SeqCst) {
            FAILURE_RESOURCE_LIMIT => Some("RESOURCE_LIMIT_EXCEEDED"),
            FAILURE_POLICY_DENIED => Some("POLICY_DENIED"),
            FAILURE_DEADLINE => Some("TIMEOUT"),
            _ => None,
        }
    }
}

#[derive(Debug)]
struct BridgeRequestPolicy {
    pinned: bool,
    allowed_hosts: Vec<String>,
    robots: Option<RobotsSnapshotIn>,
    budget: Arc<AttemptNetworkBudget>,
}

impl BridgeRequestPolicy {
    fn policy_allows(&self, method: &str, url: &Url, headers: &[(String, String)]) -> bool {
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
        if headers.iter().any(|(name, _)| {
            let n = name.trim().to_ascii_lowercase();
            n == "cookie" || n == "authorization" || n == "proxy-authorization"
        }) {
            return false;
        }
        let host = host_of(url);
        if host.is_empty() || !self.allowed_hosts.iter().any(|h| h == &host) {
            return false;
        }
        if self.pinned {
            if let Ok(ip) = host.parse::<IpAddr>()
                && is_blocked_ip(ip)
            {
                return false;
            }
            if !matches!(url.port(), None | Some(80) | Some(443)) {
                return false;
            }
        }
        self.robots_allows_url(url)
    }
}

impl oxibrowser_core::network::client::RequestPolicy for BridgeRequestPolicy {
    fn evaluate(&self, method: &str, url: &Url, headers: &[(String, String)]) -> bool {
        if !self.budget.begin_request() {
            return false;
        }
        if !self.policy_allows(method, url, headers) {
            // The first policy evaluation is the top-level navigation: report
            // its denial to the bridge caller. Later denied subresources are
            // failed individually and must not poison an otherwise valid page.
            if self.budget.requests.load(Ordering::SeqCst) == 1 {
                self.budget.fail(FAILURE_POLICY_DENIED);
            }
            self.budget.request_finished();
            return false;
        }
        true
    }

    fn evaluate_redirect(&self, method: &str, url: &Url, headers: &[(String, String)]) -> bool {
        if !self.budget.begin_redirect() {
            return false;
        }
        if !self.policy_allows(method, url, headers) {
            self.budget.fail(FAILURE_POLICY_DENIED);
            return false;
        }
        true
    }

    fn account_decoded_response_bytes(&self, bytes: usize) -> bool {
        self.budget.account_decoded(bytes)
    }

    fn response_limit_exceeded(&self) {
        self.budget.fail(FAILURE_RESOURCE_LIMIT);
    }

    fn request_finished(&self) {
        self.budget.request_finished();
    }

    fn resource_limit_exceeded(&self) -> bool {
        self.budget.code() == Some("RESOURCE_LIMIT_EXCEEDED")
    }

    fn policy_denied(&self) -> bool {
        self.budget.code() == Some("POLICY_DENIED")
    }
}

impl BridgeRequestPolicy {
    /// G5 gate: with a snapshot installed, every request must match a
    /// snapshotted origin (fail closed on miss) and pass its rules.
    /// Only unpinned direct test fixtures may omit the snapshot.
    fn robots_allows_url(&self, url: &Url) -> bool {
        let Some(snap) = &self.robots else {
            return !self.pinned;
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

const HARD_MAX_PROXY_CONNECTIONS: usize = 256;

#[derive(Clone)]
struct ProxyPolicy {
    allowed_hosts: Vec<String>,
    pinned: bool,
    max_response_bytes: usize,
    /// Destination ports the proxy will dial. Production construction sets
    /// this to [80, 443] (never request-controlled); fixtures may list their
    /// ephemeral listener port explicitly (F7).
    allowed_ports: Vec<u16>,
    /// Independent socket-accept cap; logical HTTP requests are accounted by
    /// the attempt-scoped RequestPolicy and are not inferred from connections.
    max_connections: usize,
    connection_count: Arc<AtomicUsize>,
    budget: Option<Arc<AttemptNetworkBudget>>,
}

/// Resolve once, classify every address (pinned tier), dial the first validated.
type DestinationResolver = Arc<dyn Fn(&str, u16) -> Vec<IpAddr> + Send + Sync>;

/// Resolve once, classify every address (pinned tier), dial the first validated.
/// The optional resolver is a test seam for controlled DNS-answer sequences;
/// production always uses the system resolver via `lookup_host`.
async fn resolve_and_pin_with(
    host: &str,
    port: u16,
    policy: &ProxyPolicy,
    resolver: Option<&DestinationResolver>,
) -> Option<SocketAddr> {
    if host.contains('%') {
        return None;
    }
    let lower = host.to_ascii_lowercase();
    let allowed = policy
        .allowed_hosts
        .iter()
        .any(|h| h.trim().eq_ignore_ascii_case(&lower));
    if !allowed || (policy.pinned && !policy.allowed_ports.contains(&port)) {
        return None;
    }
    let ips: Vec<IpAddr> = if let Ok(ip) = host.parse::<IpAddr>() {
        vec![ip]
    } else if let Some(resolver) = resolver {
        resolver(host, port)
    } else {
        let addrs = tokio::net::lookup_host((host, port)).await.ok()?;
        let mut v: Vec<IpAddr> = addrs.map(|a| a.ip()).collect();
        v.dedup();
        v
    };
    if ips.is_empty() {
        return None;
    }
    if policy.pinned && ips.iter().any(|ip| is_blocked_ip(*ip)) {
        return None;
    }
    ips.first().map(|ip| SocketAddr::new(*ip, port))
}

#[cfg(test)]
async fn resolve_and_pin(host: &str, port: u16, policy: &ProxyPolicy) -> Option<SocketAddr> {
    resolve_and_pin_with(host, port, policy, None).await
}

async fn resolve_proxy_destination_with(
    host: &str,
    port: u16,
    policy: &ProxyPolicy,
    resolver: Option<&DestinationResolver>,
) -> Option<SocketAddr> {
    if let Some(budget) = &policy.budget {
        let remaining = budget.remaining();
        if remaining.is_zero() {
            budget.check_deadline();
            return None;
        }
        tokio::time::timeout(
            remaining,
            resolve_and_pin_with(host, port, policy, resolver),
        )
        .await
        .ok()?
    } else {
        resolve_and_pin_with(host, port, policy, resolver).await
    }
}

fn parse_authority(authority: &str, default_port: u16) -> Option<(String, u16)> {
    let authority = authority.trim();
    if authority.is_empty() {
        return None;
    }
    if let Some(rest) = authority.strip_prefix('[') {
        let end = rest.find(']')?;
        let host = &rest[..end];
        // Bracketed authorities must be a valid IPv6 literal; no nested
        // brackets, empty host, or trailing junk.
        if host.is_empty() || host.parse::<Ipv6Addr>().is_err() {
            return None;
        }
        let tail = &rest[end + 1..];
        let port = if tail.is_empty() {
            default_port
        } else {
            let digits = tail.strip_prefix(':')?;
            if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            digits.parse().ok()?
        };
        return Some((host.to_string(), port));
    }
    if authority.contains('[') || authority.contains(']') {
        return None;
    }
    match authority.rsplit_once(':') {
        Some((host, port)) => {
            // Reject bare IPv6 (multiple colons), missing host, missing port,
            // and non-numeric/junk ports instead of treating the whole
            // authority as a hostname with the default port.
            if host.is_empty()
                || host.contains(':')
                || host.chars().any(|c| c.is_whitespace())
                || port.is_empty()
                || !port.chars().all(|c| c.is_ascii_digit())
            {
                return None;
            }
            Some((host.to_string(), port.parse().ok()?))
        }
        None => {
            if authority.chars().any(|c| c.is_whitespace()) {
                return None;
            }
            Some((authority.to_string(), default_port))
        }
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
    budget: Option<&AttemptNetworkBudget>,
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
                        if up > cap_up {
                            if let Some(budget) = budget {
                                budget.fail(FAILURE_RESOURCE_LIMIT);
                            }
                            break;
                        }
                        if budget.is_some_and(|b| !b.account_encoded(n))
                            || upstream.write_all(&cbuf[..n]).await.is_err()
                        {
                            break;
                        }
                    }
                }
            }
            r = upstream.read(&mut ubuf) => {
                match r {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        down += n;
                        if down > cap_down {
                            if let Some(budget) = budget {
                                budget.fail(FAILURE_RESOURCE_LIMIT);
                            }
                            break;
                        }
                        if budget.is_some_and(|b| !b.account_encoded(n))
                            || client.write_all(&ubuf[..n]).await.is_err()
                        {
                            break;
                        }
                    }
                }
            }
        }
    }
}

async fn handle_proxy_conn(
    mut client: TcpStream,
    policy: Arc<ProxyPolicy>,
    resolver: Option<DestinationResolver>,
) {
    if policy.budget.as_ref().is_some_and(|b| !b.check_deadline()) {
        return;
    }
    // Count every accepted connection (including denied ones) as a secondary
    // socket-level defense; logical requests have their own shared ledger.
    let n = policy
        .connection_count
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1;
    if n > policy.max_connections {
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
    let header_timeout = policy
        .budget
        .as_ref()
        .map(|b| b.remaining().min(Duration::from_secs(5)))
        .unwrap_or(Duration::from_secs(5));
    if header_timeout.is_zero()
        || tokio::time::timeout(header_timeout, read_head)
            .await
            .is_err()
        || head.is_empty()
    {
        return;
    }
    if policy
        .budget
        .as_ref()
        .is_some_and(|b| !b.account_encoded(head.len()))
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
        let Some(addr) =
            resolve_proxy_destination_with(&host, port, &policy, resolver.as_ref()).await
        else {
            write_forbidden(&mut client).await;
            return;
        };
        let connect_timeout = policy
            .budget
            .as_ref()
            .map(|b| b.remaining().min(Duration::from_secs(10)))
            .unwrap_or(Duration::from_secs(10));
        let upstream = tokio::time::timeout(connect_timeout, TcpStream::connect(addr)).await;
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
            policy.budget.as_deref(),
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
    let Some(addr) = resolve_proxy_destination_with(&host, port, &policy, resolver.as_ref()).await
    else {
        write_forbidden(&mut client).await;
        return;
    };
    let connect_timeout = policy
        .budget
        .as_ref()
        .map(|b| b.remaining().min(Duration::from_secs(10)))
        .unwrap_or(Duration::from_secs(10));
    let mut upstream = match tokio::time::timeout(connect_timeout, TcpStream::connect(addr)).await {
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
    if policy
        .budget
        .as_ref()
        .is_some_and(|b| !b.account_encoded(req_head.len()))
    {
        return;
    }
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
        policy.budget.as_deref(),
    )
    .await;
}

struct ProxyServer {
    port: u16,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl ProxyServer {
    async fn shutdown(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
            let _ = task.await;
        }
    }
}

impl Drop for ProxyServer {
    fn drop(&mut self) {
        if let Some(task) = &self.task {
            task.abort();
        }
    }
}

async fn start_proxy_with(
    policy: ProxyPolicy,
    resolver: Option<DestinationResolver>,
) -> Option<ProxyServer> {
    let listener = TcpListener::bind("127.0.0.1:0").await.ok()?;
    let port = listener.local_addr().ok()?.port();
    let policy = Arc::new(policy);
    let task = tokio::spawn(async move {
        let mut connections = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                accepted = listener.accept() => match accepted {
                    Ok((stream, _)) => {
                        let p = policy.clone();
                        let r = resolver.clone();
                        connections.spawn(async move { handle_proxy_conn(stream, p, r).await; });
                    }
                    Err(_) => break,
                },
                Some(_) = connections.join_next(), if !connections.is_empty() => {}
            }
        }
        // Dropping the JoinSet aborts every accepted connection handler.
    });
    Some(ProxyServer {
        port,
        task: Some(task),
    })
}

async fn start_proxy(policy: ProxyPolicy) -> Option<ProxyServer> {
    start_proxy_with(policy, None).await
}

const VOID_ELEMENTS: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source",
    "track", "wbr",
];

fn escaped_text_len(s: &str) -> usize {
    let mut extra = 0usize;
    for c in s.chars() {
        match c {
            '&' => extra = extra.saturating_add(4),
            '<' | '>' => extra = extra.saturating_add(3),
            _ => {}
        }
    }
    s.len().saturating_add(extra)
}

fn escaped_attr_len(s: &str) -> usize {
    let mut extra = 0usize;
    for c in s.chars() {
        match c {
            '&' => extra = extra.saturating_add(4),
            '"' => extra = extra.saturating_add(5),
            '<' | '>' => extra = extra.saturating_add(3),
            _ => {}
        }
    }
    s.len().saturating_add(extra)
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
fn fits_in_budget(current: usize, need: usize, max: usize) -> bool {
    current.checked_add(need).is_some_and(|total| total <= max)
}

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
                if !fits_in_budget(buf.len(), seg.len(), max_bytes) {
                    return Err("RESOURCE_LIMIT_EXCEEDED");
                }
                buf.push_str(&seg);
            }
            Action::Enter(id, depth) => {
                if depth > max_depth {
                    return Err("RESOURCE_LIMIT_EXCEEDED");
                }
                elements = elements.checked_add(1).ok_or("RESOURCE_LIMIT_EXCEEDED")?;
                if elements > max_nodes {
                    return Err("RESOURCE_LIMIT_EXCEEDED");
                }
                // A dangling node reference means the snapshot is incomplete.
                // Never serve a partially serialized DOM as success.
                let Some(node) = snapshot.nodes.get(&id) else {
                    return Err("SERIALIZE_FAILED");
                };
                let child_depth = depth.checked_add(1).ok_or("RESOURCE_LIMIT_EXCEEDED")?;
                match node.node_type {
                    1 => {
                        // Compute the open-tag length before allocating it.
                        let mut attrs: Vec<(&String, &String)> = node.attributes.iter().collect();
                        attrs.sort_by(|a, b| a.0.cmp(b.0));
                        let mut open_len = 1usize
                            .checked_add(node.tag.len())
                            .and_then(|n| n.checked_add(1))
                            .ok_or("RESOURCE_LIMIT_EXCEEDED")?;
                        for (name, value) in &attrs {
                            open_len = open_len
                                .checked_add(1 + name.len())
                                .ok_or("RESOURCE_LIMIT_EXCEEDED")?;
                            if !value.is_empty() {
                                open_len = open_len
                                    .checked_add(3)
                                    .and_then(|n| n.checked_add(escaped_attr_len(value)))
                                    .ok_or("RESOURCE_LIMIT_EXCEEDED")?;
                            }
                        }
                        if !fits_in_budget(buf.len(), open_len, max_bytes) {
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
                                stack.push(Action::Enter(child, child_depth));
                            }
                        }
                    }
                    3 => {
                        if !fits_in_budget(
                            buf.len(),
                            escaped_text_len(&node.text_content),
                            max_bytes,
                        ) {
                            return Err("RESOURCE_LIMIT_EXCEEDED");
                        }
                        escape_into(&node.text_content, &mut buf, false);
                    }
                    8 => {
                        let need = 7usize
                            .checked_add(node.text_content.len())
                            .ok_or("RESOURCE_LIMIT_EXCEEDED")?;
                        if !fits_in_budget(buf.len(), need, max_bytes) {
                            return Err("RESOURCE_LIMIT_EXCEEDED");
                        }
                        buf.push_str("<!--");
                        buf.push_str(&node.text_content);
                        buf.push_str("-->");
                    }
                    _ => {
                        for &child in node.children.iter().rev() {
                            stack.push(Action::Enter(child, child_depth));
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
        CoreError::JsRuntimeLimit(_) | CoreError::ResourceLimitExceeded(_) => {
            "RESOURCE_LIMIT_EXCEEDED"
        }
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

    let budget = AttemptNetworkBudget::new(timeout, req.max_response_bytes);
    let proxy = start_proxy(ProxyPolicy {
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
        max_connections: HARD_MAX_PROXY_CONNECTIONS,
        connection_count: Arc::new(AtomicUsize::new(0)),
        budget: Some(budget.clone()),
    })
    .await;
    let Some(mut proxy) = proxy else {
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
        proxy: Some(format!("http://127.0.0.1:{}", proxy.port)),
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
            budget: budget.clone(),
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

    let deadline = tokio::time::Instant::from_std(budget.deadline);
    let work = async {
        let browser = Browser::new(config)
            .await
            .map_err(|_| budget.code().unwrap_or("NAVIGATION_FAILED"))?;
        let session = browser
            .new_session()
            .await
            .map_err(|_| budget.code().unwrap_or("NAVIGATION_FAILED"))?;
        let mut guard = session.write().await;
        let result: Result<String, &'static str> = async {
            guard
                .navigate(parsed.as_str())
                .await
                .map_err(|e| budget.code().unwrap_or_else(|| map_core_error(&e)))?;
            // Observe asynchronous JS work before deciding success. Pump the JS
            // event loop so promise continuations and fetch/XHR responses run;
            // otherwise a chained fetch stops silently when in-flight reaches 0
            // (nondeterministic 126-vs-128 completion). Only call it quiet when
            // the JS queue and the network ledger are both idle.
            let mut quiet_since = None;
            loop {
                let pending = guard
                    .pump_pending()
                    .await
                    .map_err(|e| budget.code().unwrap_or_else(|| map_core_error(&e)))?;
                if let Some(code) = budget.code() {
                    return Err(code);
                }
                if pending == 0 && guard.in_flight_requests() == 0 {
                    let since = quiet_since.get_or_insert_with(tokio::time::Instant::now);
                    if since.elapsed() >= Duration::from_millis(250) {
                        break;
                    }
                } else {
                    quiet_since = None;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            if let Some(code) = budget.code() {
                return Err(code);
            }
            let final_url = guard
                .current_url()
                .map(|u| u.as_str().to_string())
                .unwrap_or_else(|| parsed.as_str().to_string());
            let final_parsed = Url::parse(&final_url).map_err(|_| "NAVIGATION_FAILED")?;
            let final_host = host_of(&final_parsed);
            if !req
                .allowed_hosts
                .iter()
                .any(|h| h.trim().eq_ignore_ascii_case(&final_host))
            {
                return Err("POLICY_DENIED");
            }
            let snapshot = guard
                .dom_snapshot()
                .await
                .map_err(|e| {
                    budget.code().unwrap_or_else(|| match map_core_error(&e) {
                        "TIMEOUT" => "TIMEOUT",
                        "RESOURCE_LIMIT_EXCEEDED" => "RESOURCE_LIMIT_EXCEEDED",
                        _ => "SERIALIZE_FAILED",
                    })
                })?
                .ok_or("SERIALIZE_FAILED")?;
            if let Some(code) = budget.code() {
                return Err(code);
            }
            let (html, elements) = serialize_bounded(
                &snapshot,
                req.max_serialized_bytes,
                req.max_dom_nodes,
                req.max_depth,
            )?;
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
        let close_result = guard.close().await;
        if result.is_ok() && close_result.is_err() {
            Err("NAVIGATION_FAILED")
        } else {
            result
        }
    };

    let outcome = match tokio::time::timeout_at(deadline, work).await {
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
        Err(_) => {
            budget.fail(FAILURE_DEADLINE);
            error_json("TIMEOUT", "browser execution timed out")
        }
    };
    proxy.shutdown().await;
    outcome
}

// OX cycle-5 (G6) heap-isolation note (measured, decision recorded):
// an in-process RLIMIT_DATA ceiling was evaluated and REJECTED — Boa's
// `"A".repeat(200_000_000)` requests a single 4.8 GB virtual allocation
// that overcommit tolerates at low RSS; any ceiling below ~5 GiB turns
// that into an abort, while gradual heap growth is already stopped
// earlier by the Node adapter RSS monitor (192 MiB VmHWM, structured
// RESOURCE_LIMIT_EXCEEDED) and, in containers, the cgroup limit.
// Boa 0.22 RuntimeLimits exposes no heap limit (loop/stack/recursion/
// backtrace only), so heap isolation is: deadline + RSS monitor +
// container cgroup. See cycle-5 findings.

// ---------------------------------------------------------------------------
// Phase B: process hardening (capability verification, no-new-privileges) for
// the bridge. Inline FFI declarations avoid adding crate dependencies
// (Cargo.lock is locked; --locked builds fail on new dependencies). These
// run at the very start of main(), before any request is read or any socket
// is opened. If any hardening step fails, the bridge exits immediately
// (fail closed).
//
// Seccomp BPF filtering is intentionally NOT implemented here: constructing
// a correct sock_fprog by hand requires runtime verification that is only
// possible in CI with a Rust toolchain. The Node launcher already enforces
// no-new-privileges via setpriv --nnp. Seccomp is tracked as a CI-only
// requirement in docs/security/CONTAINMENT-MATRIX.md.
// ---------------------------------------------------------------------------
#[cfg(target_os = "linux")]
mod containment {
    //! Linux process-hardening primitives for the browser bridge.

    use std::fs;
    use std::io;
    use std::os::raw::{c_int, c_ulong};

    // --- prctl constants (Linux kernel uapi/linux/prctl.h) ---
    const PR_SET_NO_NEW_PRIVS: c_int = 38;

    const REQUIRED_ZERO_CAP_FIELDS: &[&str] = &["CapInh", "CapPrm", "CapEff", "CapAmb", "CapBnd"];

    unsafe extern "C" {
        fn prctl(
            option: c_int,
            arg2: c_ulong,
            arg3: c_ulong,
            arg4: c_ulong,
            arg5: c_ulong,
        ) -> c_int;
    }

    pub(crate) fn parse_hex_cap_mask(raw: &str) -> Result<u64, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("invalid hexadecimal capability mask '{trimmed}'"));
        }
        u64::from_str_radix(trimmed, 16)
            .map_err(|e| format!("failed to parse capability mask '{trimmed}': {e}"))
    }

    fn status_field<'a>(status: &'a str, name: &str) -> Option<&'a str> {
        let prefix = format!("{name}:");
        status
            .lines()
            .find_map(|line| line.strip_prefix(&prefix).map(str::trim))
    }

    pub(crate) fn verify_proc_status_hardening(status: &str) -> Result<(), String> {
        let nnp = status_field(status, "NoNewPrivs")
            .ok_or_else(|| "missing NoNewPrivs in /proc/self/status".to_string())?;
        if nnp != "1" {
            return Err(format!("NoNewPrivs is '{nnp}'; expected '1'"));
        }

        for &field in REQUIRED_ZERO_CAP_FIELDS {
            let raw = status_field(status, field)
                .ok_or_else(|| format!("missing {field} in /proc/self/status"))?;
            let mask = parse_hex_cap_mask(raw)
                .map_err(|e| format!("{field} in /proc/self/status: {e}"))?;
            if mask != 0 {
                return Err(format!(
                    "{field} is 0x{mask:016x}; bridge must not have capabilities"
                ));
            }
        }
        Ok(())
    }

    /// Apply process hardening: re-assert no-new-privileges and verify that
    /// all Linux capability sets (inheritable, permitted, effective, ambient,
    /// and bounding) are empty.
    /// Capability restrictions are established at the launcher or container
    /// runtime boundary via `setpriv --bounding-set=-all --nnp --` (or
    /// `--cap-drop=ALL`) before execve. This bridge process verifies every
    /// capability set is empty; if any capability is present, hardening fails
    /// and the bridge exits (fail closed).
    pub fn apply_hardening() -> Result<(), String> {
        // 1. Re-assert no_new_privileges (defense in depth; already set by
        //    the Node launcher via setpriv --nnp). Read the state from
        //    /proc/self/status so the only unsafe FFI call is the setter.
        let status_before = fs::read_to_string("/proc/self/status")
            .map_err(|e| format!("failed to read /proc/self/status: {e}"))?;
        let nnp = status_field(&status_before, "NoNewPrivs")
            .ok_or_else(|| "missing NoNewPrivs in /proc/self/status".to_string())?;
        if nnp != "1" {
            if nnp != "0" {
                return Err(format!("invalid NoNewPrivs value '{nnp}'"));
            }
            // SAFETY: prctl is a variadic Linux syscall wrapper. PR_SET_NO_NEW_PRIVS
            // takes one unsigned long argument (1) and ignores the remaining three
            // variadic arguments. The call only sets an irreversible per-process flag
            // that restricts privilege gains; it reads and writes no memory. The
            // return value is checked and errno is read immediately on failure.
            // nosemgrep -- intentional FFI: SAFETY invariants documented above.
            let r = unsafe { prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) };
            if r < 0 {
                let err = io::Error::last_os_error();
                return Err(format!(
                    "prctl(PR_SET_NO_NEW_PRIVS) failed: {err} (errno={:?})",
                    err.raw_os_error()
                ));
            }
        }

        // 2. Verify NoNewPrivs and all five capability masks via /proc/self/status.
        //    CapBnd is the kernel's authoritative bounding-set bitmask, so it
        //    covers capabilities up to the running kernel's cap_last_cap.
        let status = fs::read_to_string("/proc/self/status")
            .map_err(|e| format!("failed to read /proc/self/status: {e}"))?;
        verify_proc_status_hardening(&status)?;
        Ok(())
    }
}

#[cfg(not(target_os = "linux"))]
mod containment {
    pub fn apply_hardening() -> Result<(), String> {
        Ok(()) // Non-Linux: no-op
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    // Phase B: apply process hardening before reading any request.
    // If hardening fails, exit immediately — fail closed.
    containment::apply_hardening().unwrap_or_else(|e| {
        eprintln!("bridge hardening failed: {e}");
        std::process::exit(1);
    });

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
    use std::sync::atomic::AtomicU32;

    #[test]
    fn attempt_budget_counts_initial_requests_redirects_and_retries() {
        let mut budget = AttemptNetworkBudget::new(Duration::from_secs(5), 1024);
        let inner = Arc::get_mut(&mut budget).unwrap();
        inner.max_requests = 3;
        inner.max_redirects = 1;
        assert!(budget.begin_request());
        budget.request_finished();
        assert!(budget.begin_redirect());
        assert!(!budget.begin_redirect());
        assert_eq!(budget.code(), Some("RESOURCE_LIMIT_EXCEEDED"));
    }

    #[test]
    fn attempt_budget_caps_concurrency_and_releases_slots() {
        let mut budget = AttemptNetworkBudget::new(Duration::from_secs(5), 1024);
        Arc::get_mut(&mut budget).unwrap().max_concurrent = 2;
        assert!(budget.begin_request());
        assert!(budget.begin_request());
        budget.request_finished();
        assert!(
            budget.begin_request(),
            "released in-flight slot is reusable"
        );
        assert!(!budget.begin_request());
        budget.request_finished();
        budget.request_finished();
        assert!(
            !budget.begin_request(),
            "failed attempt rejects new dispatches"
        );
    }

    #[test]
    fn attempt_budget_caps_encoded_and_decoded_bytes_independently() {
        let mut budget = AttemptNetworkBudget::new(Duration::from_secs(5), 1024);
        let inner = Arc::get_mut(&mut budget).unwrap();
        inner.max_encoded_bytes = 10;
        inner.max_decoded_bytes = 8;
        assert!(budget.account_encoded(10));
        assert!(!budget.account_encoded(1));
        assert_eq!(budget.code(), Some("RESOURCE_LIMIT_EXCEEDED"));
        assert!(
            !budget.begin_request(),
            "failed attempt must reject new dispatches"
        );
        assert!(
            !budget.begin_redirect(),
            "failed attempt must reject redirect dispatches"
        );

        let mut decoded = AttemptNetworkBudget::new(Duration::from_secs(5), 1024);
        Arc::get_mut(&mut decoded).unwrap().max_decoded_bytes = 8;
        assert!(decoded.account_decoded(8));
        assert!(!decoded.account_decoded(1));
        assert!(
            !decoded.begin_request(),
            "failed attempt must reject new dispatches"
        );
        assert!(
            !decoded.begin_redirect(),
            "failed attempt must reject redirect dispatches"
        );
    }

    #[test]
    fn attempt_budget_deadline_is_absolute_and_fail_closed() {
        let budget = AttemptNetworkBudget::new(Duration::ZERO, 1024);
        assert!(!budget.begin_request());
        assert_eq!(budget.code(), Some("TIMEOUT"));
    }

    #[test]
    fn parse_authority_rejects_malformed_ipv6_and_port_forms() {
        assert_eq!(
            parse_authority("[::1]:8443", 443),
            Some(("::1".to_string(), 8443))
        );
        assert_eq!(
            parse_authority("[::1]", 443),
            Some(("::1".to_string(), 443))
        );
        assert_eq!(
            parse_authority("[2001:db8::1]:443", 443),
            Some(("2001:db8::1".to_string(), 443))
        );
        assert_eq!(
            parse_authority("example.com:8080", 443),
            Some(("example.com".to_string(), 8080))
        );
        assert_eq!(
            parse_authority("example.com", 443),
            Some(("example.com".to_string(), 443))
        );
        for bad in [
            "",
            "[]",
            "[]:443",
            "[::1",
            "[::1]junk",
            "[::1]:",
            "[::1]:abc",
            "[::1]:80x",
            "[::1]:99999",
            "[[::1]]",
            "[not-ipv6]:443",
            "2001:db8::1",
            "::1",
            "example.com:abc",
            ":443",
            "example.com:",
            "[::1]]:443",
            "[::1]:443:extra",
        ] {
            assert_eq!(
                parse_authority(bad, 443),
                None,
                "expected malformed authority rejected: {bad:?}"
            );
        }
    }

    #[test]
    fn unpinned_requests_are_limited_to_literal_loopback_fixtures() {
        for (url, hosts) in [
            ("https://example.com/", vec!["example.com"]),
            ("http://127.0.0.1/", vec!["127.0.0.1", "example.com"]),
            ("http://localhost/", vec!["localhost"]),
        ] {
            let req: Request = serde_json::from_value(serde_json::json!({
                "version": 1, "url": url, "timeoutMs": 1000,
                "maxResponseBytes": 1024, "maxSerializedBytes": 1024,
                "maxDomNodes": 100, "maxDepth": 10, "allowedHosts": hosts
            }))
            .unwrap();
            let response: serde_json::Value =
                serde_json::from_str(&validate_request(&req).unwrap_err()).unwrap();
            assert_eq!(response["error"]["code"], "POLICY_DENIED");
        }
    }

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

    #[test]
    fn dangling_snapshot_node_is_not_reported_as_success() {
        let snap = snapshot(vec![elem(1, "div", vec![], vec![2, 999])], 1);
        assert_eq!(
            serialize_bounded(&snap, 1024, 100, 16),
            Err("SERIALIZE_FAILED")
        );
    }

    #[test]
    fn attempt_budget_rejects_counters_at_usize_max_without_wrapping() {
        let mut budget = AttemptNetworkBudget::new(Duration::from_secs(5), 1024);
        {
            let inner = Arc::get_mut(&mut budget).unwrap();
            inner.max_requests = usize::MAX;
            inner.requests = AtomicUsize::new(usize::MAX);
        }
        assert!(!budget.begin_request());
        assert_eq!(budget.code(), Some("RESOURCE_LIMIT_EXCEEDED"));
        assert_eq!(
            Arc::get_mut(&mut budget)
                .unwrap()
                .requests
                .load(Ordering::SeqCst),
            usize::MAX
        );

        let mut concurrent = AttemptNetworkBudget::new(Duration::from_secs(5), 1024);
        {
            let inner = Arc::get_mut(&mut concurrent).unwrap();
            inner.max_requests = usize::MAX;
            inner.max_concurrent = usize::MAX;
            inner.concurrent = AtomicUsize::new(usize::MAX);
        }
        assert!(!concurrent.begin_request());
        assert_eq!(
            Arc::get_mut(&mut concurrent)
                .unwrap()
                .concurrent
                .load(Ordering::SeqCst),
            usize::MAX
        );
    }

    #[tokio::test]
    async fn chained_fetch_work_completes_deterministically_before_snapshot() {
        use std::sync::atomic::AtomicUsize as StdAtomicUsize;
        let hits = Arc::new(StdAtomicUsize::new(0));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits_srv = hits.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else {
                    break;
                };
                let hits_c = hits_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let path = text.split_whitespace().nth(1).unwrap_or("/").to_string();
                    let body = if path.starts_with("/n?") {
                        hits_c.fetch_add(1, Ordering::SeqCst);
                        "ok".to_string()
                    } else {
                        // 120 sequential fetch retries: more drain passes than
                        // the old fixed 200-pass settle cap.
                        "<html><body><main><p>chain</p><script>\
                         let i=0;const next=()=>{if(i>=120){const p=document.createElement('p');p.id='done';p.textContent='CHAIN-DONE';document.body.appendChild(p);return;}i++;fetch('/n?'+i).then(r=>r.text()).then(next).catch(next);};next();\
                         </script></main></body></html>".to_string()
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
            "timeoutMs": 15000,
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
        assert!(parsed["html"].as_str().unwrap().contains("CHAIN-DONE"));
        assert_eq!(hits.load(Ordering::SeqCst), 120);
    }

    #[tokio::test]
    async fn dom_budget_exceeded_is_not_served_as_partial_success() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let Ok((mut s, _)) = listener.accept().await else {
                return;
            };
            let mut buf = [0u8; 4096];
            let _ = s.read(&mut buf).await;
            let body = format!("<html><body>{}</body></html>", "<div>x</div>".repeat(60));
            let resp = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = s.write_all(resp.as_bytes()).await;
        });
        let req: Request = serde_json::from_value(serde_json::json!({
            "version": 1,
            "url": format!("http://127.0.0.1:{port}/page"),
            "timeoutMs": 5000,
            "maxResponseBytes": 1048576,
            "maxSerializedBytes": 1048576,
            "maxDomNodes": 10,
            "maxDepth": 512,
            "allowedHosts": ["127.0.0.1"]
        }))
        .unwrap();
        let out = run(req).await;
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["status"], "error", "out: {out}");
        assert_eq!(parsed["error"]["code"], "RESOURCE_LIMIT_EXCEEDED");
    }

    #[tokio::test]
    async fn deadline_bounded_settling_does_not_serve_partial_output() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let Ok((mut s, _)) = listener.accept().await else {
                return;
            };
            let mut buf = [0u8; 4096];
            let _ = s.read(&mut buf).await;
            let body = "<html><body><main><p>PARTIAL-SENTINEL</p><script>setInterval(()=>{}, 5);</script></main></body></html>";
            let resp = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = s.write_all(resp.as_bytes()).await;
        });
        let req: Request = serde_json::from_value(serde_json::json!({
            "version": 1,
            "url": format!("http://127.0.0.1:{port}/page"),
            "timeoutMs": 1000,
            "maxResponseBytes": 1048576,
            "maxSerializedBytes": 1048576,
            "maxDomNodes": 20000,
            "maxDepth": 512,
            "allowedHosts": ["127.0.0.1"]
        }))
        .unwrap();
        let start = Instant::now();
        let out = run(req).await;
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "settling exceeded the deadline bound: {:?}",
            start.elapsed()
        );
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["status"], "error", "out: {out}");
        assert_eq!(parsed["error"]["code"], "TIMEOUT");
        assert!(
            !out.contains("PARTIAL-SENTINEL"),
            "partial DOM must not be returned: {out}"
        );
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
            while origin.accept().await.is_ok() {
                hits_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        });
        let policy = ProxyPolicy {
            allowed_hosts: vec!["127.0.0.1".to_string()],
            pinned: true,
            max_response_bytes: 1024 * 1024,
            allowed_ports: vec![origin_port],
            max_connections: 256,
            connection_count: Arc::new(AtomicUsize::new(0)),
            budget: None,
        };
        let proxy_server = start_proxy(policy).await.unwrap();
        let port = proxy_server.port;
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

    // Gate 2 (K-01): the proxy resolves exactly once per connection and
    // classifies every answer. A DNS change between connections (rebinding)
    // must be rejected on the new connection; mixed public/private answers
    // must not be partially dialed. The resolver seam feeds controlled answer
    // sequences; production passes None and uses lookup_host.
    #[tokio::test]
    async fn resolver_sequence_blocks_rebound_private_answer() {
        let policy = ProxyPolicy {
            allowed_hosts: vec!["rebind.test".to_string()],
            pinned: true,
            max_response_bytes: 1024 * 1024,
            allowed_ports: vec![443],
            max_connections: 256,
            connection_count: Arc::new(AtomicUsize::new(0)),
            budget: None,
        };
        let calls = Arc::new(AtomicUsize::new(0));
        let resolver: DestinationResolver = Arc::new({
            let calls = calls.clone();
            move |_host: &str, _port: u16| match calls
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            {
                0 => vec![ip("8.8.8.8")],
                1 => vec![ip("127.0.0.1")],
                _ => vec![ip("8.8.8.8"), ip("127.0.0.1")],
            }
        });
        assert_eq!(
            resolve_and_pin_with("rebind.test", 443, &policy, Some(&resolver)).await,
            Some("8.8.8.8:443".parse().unwrap())
        );
        assert!(
            resolve_and_pin_with("rebind.test", 443, &policy, Some(&resolver))
                .await
                .is_none(),
            "private answer after public answer must be blocked"
        );
        assert!(
            resolve_and_pin_with("rebind.test", 443, &policy, Some(&resolver))
                .await
                .is_none(),
            "mixed public/private answer must be blocked as a whole"
        );
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 3);
    }

    // Gate 2 (K-01): end-to-end rebinding through the real proxy handler.
    // The first connection observes a public answer; the next connection to
    // the same hostname observes loopback and must be refused before dialing
    // the loopback origin. The public dial is intentionally not awaited; it
    // cannot produce a loopback hit, and the proxy server teardown aborts it.
    #[tokio::test]
    async fn proxy_rebind_second_connection_is_blocked_without_dialing() {
        let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_port = origin.local_addr().unwrap().port();
        let hits = Arc::new(AtomicU32::new(0));
        let hits_clone = hits.clone();
        let origin_task = tokio::spawn(async move {
            while origin.accept().await.is_ok() {
                hits_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        });

        let first_resolved = Arc::new(tokio::sync::Notify::new());
        let notify_for_resolver = first_resolved.clone();
        let calls = Arc::new(AtomicUsize::new(0));
        let resolver: DestinationResolver = Arc::new({
            move |_host: &str, _port: u16| {
                let n = calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if n == 0 {
                    notify_for_resolver.notify_one();
                    vec![ip("8.8.8.8")]
                } else {
                    vec![ip("127.0.0.1")]
                }
            }
        });

        let policy = ProxyPolicy {
            allowed_hosts: vec!["rebind.test".to_string()],
            pinned: true,
            max_response_bytes: 1024 * 1024,
            allowed_ports: vec![origin_port],
            max_connections: 256,
            connection_count: Arc::new(AtomicUsize::new(0)),
            budget: None,
        };
        let proxy_server = start_proxy_with(policy, Some(resolver)).await.unwrap();
        let port = proxy_server.port;

        let first_wait = first_resolved.notified();
        let mut first = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        first
            .write_all(
                format!(
                    "CONNECT rebind.test:{origin_port} HTTP/1.1\r\nHost: rebind.test:{origin_port}\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), first_wait)
            .await
            .expect("first resolution");

        // Same hostname, new connection: DNS now returns loopback. The proxy
        // must classify the new answer and refuse before dialing the origin.
        let mut second = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        second
            .write_all(
                format!(
                    "CONNECT rebind.test:{origin_port} HTTP/1.1\r\nHost: rebind.test:{origin_port}\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut resp = [0u8; 64];
        let n = tokio::time::timeout(Duration::from_secs(3), second.read(&mut resp))
            .await
            .expect("second response")
            .unwrap();
        let text = String::from_utf8_lossy(&resp[..n]).into_owned();
        assert!(text.contains("403"), "expected rebind denial, got: {text}");
        assert_eq!(
            hits.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "loopback origin must not be dialed after DNS rebind"
        );

        drop(first);
        drop(second);
        origin_task.abort();
    }

    // Gate 2 (K-01): the plain-HTTP absolute-form path uses the same
    // resolve-once/classify/dial-IP seam as CONNECT, so a rebinding answer on
    // a new proxy connection is denied without dialing the loopback origin.
    #[tokio::test]
    async fn proxy_plain_http_rebind_second_request_is_blocked_without_dialing() {
        let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_port = origin.local_addr().unwrap().port();
        let hits = Arc::new(AtomicU32::new(0));
        let hits_clone = hits.clone();
        let origin_task = tokio::spawn(async move {
            while origin.accept().await.is_ok() {
                hits_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        });

        let first_resolved = Arc::new(tokio::sync::Notify::new());
        let notify_for_resolver = first_resolved.clone();
        let calls = Arc::new(AtomicUsize::new(0));
        let resolver: DestinationResolver = Arc::new({
            move |_host: &str, _port: u16| {
                let n = calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if n == 0 {
                    notify_for_resolver.notify_one();
                    vec![ip("8.8.8.8")]
                } else {
                    vec![ip("127.0.0.1")]
                }
            }
        });

        let policy = ProxyPolicy {
            allowed_hosts: vec!["plain.test".to_string()],
            pinned: true,
            max_response_bytes: 1024 * 1024,
            allowed_ports: vec![origin_port],
            max_connections: 256,
            connection_count: Arc::new(AtomicUsize::new(0)),
            budget: None,
        };
        let proxy_server = start_proxy_with(policy, Some(resolver)).await.unwrap();
        let port = proxy_server.port;

        let first_wait = first_resolved.notified();
        let mut first = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        first
            .write_all(
                format!(
                    "GET http://plain.test:{origin_port}/ HTTP/1.1\r\nHost: plain.test:{origin_port}\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), first_wait)
            .await
            .expect("first resolution");

        let mut second = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        second
            .write_all(
                format!(
                    "GET http://plain.test:{origin_port}/ HTTP/1.1\r\nHost: plain.test:{origin_port}\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut resp = [0u8; 64];
        let n = tokio::time::timeout(Duration::from_secs(3), second.read(&mut resp))
            .await
            .expect("second response")
            .unwrap();
        let text = String::from_utf8_lossy(&resp[..n]).into_owned();
        assert!(
            text.contains("403"),
            "expected plain-HTTP rebind denial, got: {text}"
        );
        assert_eq!(
            hits.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "loopback origin must not be dialed after DNS rebind"
        );

        drop(first);
        drop(second);
        origin_task.abort();
    }

    async fn counting_origin() -> (u16, Arc<AtomicU32>, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicU32::new(0));
        let hits_clone = hits.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else {
                    break;
                };
                let hits = hits_clone.clone();
                std::mem::drop(tokio::spawn(async move {
                    hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let mut buf = [0u8; 1024];
                    let _ = s.read(&mut buf).await;
                    let _ = s
                        .write_all(
                            b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
                        )
                        .await;
                }));
            }
        });
        (port, hits, task)
    }

    async fn get_through_proxy(proxy_port: u16, host: &str, target_port: u16) -> String {
        let mut client = TcpStream::connect(("127.0.0.1", proxy_port)).await.unwrap();
        client
            .write_all(
                format!(
                    "GET http://{host}:{target_port}/ HTTP/1.1\r\nHost: {host}:{target_port}\r\n\r\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let mut resp = Vec::new();
        let mut buf = [0u8; 1024];
        loop {
            match tokio::time::timeout(Duration::from_secs(3), client.read(&mut buf)).await {
                Ok(Ok(0)) => break,
                Ok(Ok(n)) => {
                    resp.extend_from_slice(&buf[..n]);
                    if resp.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                Ok(Err(_)) | Err(_) => break,
            }
        }
        String::from_utf8_lossy(&resp).into_owned()
    }

    // Gate 2 (K-01): the proxy opens a separate upstream connection per
    // destination; a plain request to b.test must not reuse a.test's socket.
    #[tokio::test]
    async fn proxy_plain_http_uses_separate_upstreams_per_destination() {
        let (port_a, hits_a, task_a) = counting_origin().await;
        let (port_b, hits_b, task_b) = counting_origin().await;
        let resolver: DestinationResolver =
            Arc::new(move |_host: &str, _port: u16| vec![ip("127.0.0.1")]);
        let policy = ProxyPolicy {
            allowed_hosts: vec!["a.test".to_string(), "b.test".to_string()],
            pinned: false,
            max_response_bytes: 1024 * 1024,
            allowed_ports: vec![port_a, port_b],
            max_connections: 256,
            connection_count: Arc::new(AtomicUsize::new(0)),
            budget: None,
        };
        let proxy_server = start_proxy_with(policy, Some(resolver)).await.unwrap();
        let port = proxy_server.port;

        let a = get_through_proxy(port, "a.test", port_a).await;
        let b = get_through_proxy(port, "b.test", port_b).await;
        assert!(a.contains("200"), "a: {a}");
        assert!(b.contains("200"), "b: {b}");
        assert_eq!(
            hits_a.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "a upstream reused or misrouted: {a}"
        );
        assert_eq!(
            hits_b.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "b upstream reused or misrouted: {b}"
        );

        task_a.abort();
        task_b.abort();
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
            max_connections: 256,
            connection_count: Arc::new(AtomicUsize::new(0)),
            budget: None,
        };
        let proxy_server = start_proxy(policy).await.unwrap();
        let port = proxy_server.port;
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
            allowed_hosts: vec!["93.184.216.34".to_string()],
            pinned: true,
            max_response_bytes: 1024 * 1024,
            allowed_ports: vec![80, 443],
            max_connections: 256,
            connection_count: Arc::new(AtomicUsize::new(0)),
            budget: None,
        };
        assert!(
            resolve_and_pin("93.184.216.34", 22, &policy)
                .await
                .is_none()
        );
        assert!(
            resolve_and_pin("93.184.216.34", 8443, &policy)
                .await
                .is_none()
        );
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
            max_connections: 256,
            connection_count: Arc::new(AtomicUsize::new(0)),
            budget: None,
        };
        assert!(
            resolve_and_pin("127.0.0.1", 54321, &fixture)
                .await
                .is_some()
        );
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
            while origin.accept().await.is_ok() {
                hits_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        });
        let policy = ProxyPolicy {
            allowed_hosts: vec![],
            pinned: true,
            max_response_bytes: 1024 * 1024,
            allowed_ports: vec![443],
            max_connections: 256,
            connection_count: Arc::new(AtomicUsize::new(0)),
            budget: None,
        };
        let proxy_server = start_proxy(policy).await.unwrap();
        let port = proxy_server.port;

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
        assert!(
            text.contains("403"),
            "expected 403 for CONNECT port, got: {text}"
        );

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
        assert!(
            text.contains("403"),
            "expected 403 for http port, got: {text}"
        );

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
        assert_eq!(
            parsed["error"]["code"], "RESOURCE_LIMIT_EXCEEDED",
            "out: {out}"
        );
        // Construction stopped at the 2k cap: far below the unbounded
        // ~2.4s/197MiB bigdom profile (host-dependent; 5s is a sanity bound).
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "took {:?}",
            started.elapsed()
        );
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
        assert!(
            parsed["html"].as_str().unwrap().contains("Hydrated marker"),
            "out: {out}"
        );
    }

    #[test]
    fn request_policy_truth_table() {
        use oxibrowser_core::network::client::RequestPolicy as _;
        let pinned = BridgeRequestPolicy {
            pinned: true,
            allowed_hosts: vec![
                "example.com".into(),
                "8.8.8.8".into(),
                "127.0.0.1".into(),
                "::1".into(),
            ],
            robots: Some(
                serde_json::from_value(serde_json::json!({
                    "v": 1, "origins": [
                        {"origin":"https://example.com","allow":[],"disallow":[]},
                        {"origin":"http://example.com","allow":[],"disallow":[]},
                        {"origin":"http://8.8.8.8","allow":[],"disallow":[]}
                    ]
                }))
                .unwrap(),
            ),
            budget: AttemptNetworkBudget::new(Duration::from_secs(5), 1024),
        };
        let fixture = BridgeRequestPolicy {
            pinned: false,
            allowed_hosts: vec!["127.0.0.1".to_string()],
            robots: None,
            budget: AttemptNetworkBudget::new(Duration::from_secs(5), 1024),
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
        assert!(!pinned.evaluate("GET", &u("https://unknown.example/"), &[]));
        assert!(!pinned.evaluate("GET", &u("https://user:pass@example.com/"), &[]));
        assert!(!pinned.evaluate("GET", &u("ws://example.com/"), &[]));
        assert!(!pinned.evaluate("GET", &u("file:///etc/passwd"), &[]));
        assert!(fixture.evaluate("GET", &u("http://127.0.0.1:54321/page"), &[]));
        assert!(!fixture.evaluate("GET", &u("http://example.com/"), &[]));
        assert!(!fixture.evaluate("POST", &u("http://127.0.0.1:54321/"), &[]));
        assert!(!pinned.evaluate(
            "GET",
            &u("https://example.com/"),
            &[("Cookie".into(), "a=b".into())]
        ));
        assert!(!pinned.evaluate(
            "GET",
            &u("https://example.com/"),
            &[("authorization".into(), "Bearer x".into())]
        ));
        assert!(pinned.evaluate(
            "GET",
            &u("https://example.com/"),
            &[("X-Custom".into(), "v".into())]
        ));
    }

    #[tokio::test]
    async fn proxy_request_cap_denies_beyond_limit() {
        let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_port = origin.local_addr().unwrap().port();
        let server_task = tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = origin.accept().await else {
                    break;
                };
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
            max_connections: 2,
            connection_count: Arc::new(AtomicUsize::new(0)),
            budget: None,
        };
        let proxy_server = start_proxy(policy).await.unwrap();
        let port = proxy_server.port;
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
        assert!(
            codes[2].contains("403"),
            "third must be capped: {}",
            codes[2]
        );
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
            budget: AttemptNetworkBudget::new(Duration::from_secs(5), 1024),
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
                let Ok((mut s, _)) = listener.accept().await else {
                    break;
                };
                let hits_c = hits_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let path = text.split_whitespace().nth(1).unwrap_or("/").to_string();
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
        assert_eq!(
            hits_map.get("/private/secret").copied().unwrap_or(0),
            0,
            "hits: {hits_map:?}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn parses_hex_cap_masks_and_rejects_invalid_values() {
        assert_eq!(containment::parse_hex_cap_mask("0000000000000000"), Ok(0));
        assert_eq!(containment::parse_hex_cap_mask("0"), Ok(0));
        assert_eq!(
            containment::parse_hex_cap_mask("00000000a80425fb"),
            Ok(0x0000_0000_a804_25fb)
        );
        assert!(containment::parse_hex_cap_mask("").is_err());
        assert!(containment::parse_hex_cap_mask("0x0").is_err());
        assert!(containment::parse_hex_cap_mask("not-hex").is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn verifies_all_five_capability_sets_and_no_new_privs() {
        let hardened = "\
NoNewPrivs:\t1
CapInh:\t0000000000000000
CapPrm:\t0000000000000000
CapEff:\t0000000000000000
CapAmb:\t0000000000000000
CapBnd:\t0000000000000000
";
        assert_eq!(containment::verify_proc_status_hardening(hardened), Ok(()));

        for field in ["CapInh", "CapPrm", "CapEff", "CapAmb", "CapBnd"] {
            let dirty = hardened.replace(
                &format!("{field}:\t0000000000000000"),
                &format!("{field}:\t0000000000000001"),
            );
            let err = containment::verify_proc_status_hardening(&dirty).unwrap_err();
            assert!(err.contains(field), "expected {field} in error: {err}");
        }

        let no_nnp = hardened.replace("NoNewPrivs:\t1", "NoNewPrivs:\t0");
        assert!(containment::verify_proc_status_hardening(&no_nnp).is_err());

        let missing = hardened.replace("CapAmb:\t0000000000000000\n", "");
        assert!(containment::verify_proc_status_hardening(&missing).is_err());
    }
}
