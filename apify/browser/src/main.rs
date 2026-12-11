//! EdgeReader browser bridge: one bounded navigation per process invocation.
//!
//! Protocol (single JSON line in on stdin, single JSON line out on stdout):
//!   request:  {version,url,timeoutMs,maxResponseBytes,maxSerializedBytes,
//!              maxDomNodes,maxDepth,allowedHosts[]}
//!   success:  {version:1,status:"ok",finalUrl,html,elements}
//!   failure:  {version:1,status:"error",error:{code,message}}  (fixed messages)
//!
//! SECURITY GATE (S5 feasibility finding): upstream OxiBrowser applies its
//! SSRF IP filter as a DNS *precheck* only — wreq re-resolves at connect time
//! (their own TOCTOU note in network/client.rs), its blocklist is narrower
//! than EdgeReader's canonical classifier table, and no custom connector /
//! pinning hook is exposed. Connection-time destination enforcement therefore
//! cannot be established on this engine. This bridge is consequently
//! FIXTURE-ONLY: it refuses every destination whose host is not in the
//! server-supplied `allowedHosts` allowlist (empty by default in production
//! configuration), rejects non-http(s) schemes and URL credentials, disables
//! proxies/HTTP auth/invalid-cert acceptance, and re-checks the final URL
//! host after redirects. The upstream SSRF filter is disabled only because
//! it would block loopback fixture hosts outright; the allowlist above is
//! the boundary, and it must never be populated with arbitrary hosts.
//! No shell, no inherited secrets (the adapter spawns us with a minimal env),
//! no network listener, no daemon: one request, then the process exits.

use std::io::{self, Read, Write};
use std::time::Duration;

use oxibrowser_core::Browser;
use oxibrowser_core::config::BrowserConfig;
use oxibrowser_core::js::dom_snapshot::DomSnapshot;
use serde::{Deserialize, Serialize};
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
    let allowed = req
        .allowed_hosts
        .iter()
        .any(|h| h.trim().to_ascii_lowercase() == host);
    if host.is_empty() || !allowed {
        return Err(error_json(
            "POLICY_DENIED",
            "destination host not allowlisted",
        ));
    }
    Ok(parsed)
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

async fn run(req: Request) -> String {
    let parsed = match validate_request(&req) {
        Ok(u) => u,
        Err(e) => return e,
    };
    let timeout = Duration::from_millis(req.timeout_ms);

    // Fixture-only boundary (see module docs): upstream filter is precheck-only
    // and blocks loopback fixture hosts; the allowlist in validate_request is
    // the enforcing boundary here. Never enable this for arbitrary hosts.
    let config = BrowserConfig {
        enable_ssrf_filter: false,
        accept_invalid_certs: false,
        proxy: None,
        http_username: None,
        http_password: None,
        cookie_file: None,
        enable_rendering: false,
        max_sessions: 1,
        default_timeout: timeout,
        navigation_timeout_ms: req.timeout_ms,
        nav_script_timeout_ms: req.timeout_ms,
        js_timeout_ms: req.timeout_ms,
        max_response_body_bytes: req.max_response_bytes,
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
                .map_err(|_| "NAVIGATION_FAILED")?;
            let final_url = guard
                .current_url()
                .map(|u| u.as_str().to_string())
                .unwrap_or_else(|| parsed.as_str().to_string());
            let final_parsed = Url::parse(&final_url).map_err(|_| "NAVIGATION_FAILED")?;
            let final_host = host_of(&final_parsed);
            let allowed = req
                .allowed_hosts
                .iter()
                .any(|h| h.trim().to_ascii_lowercase() == final_host);
            if !allowed {
                return Err("POLICY_DENIED");
            }
            let snapshot = guard
                .dom_snapshot()
                .await
                .map_err(|_| "SERIALIZE_FAILED")?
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

#[tokio::main(flavor = "current_thread")]
async fn main() {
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
}
