// SPDX-License-Identifier: Elastic-2.0
// Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
//! EdgeReader hosted-container probe fixture (test-only; never shipped in an
//! Actor image). A real Rust ELF that speaks the one-shot bridge protocol so
//! the Node adapter can be exercised against a native executable under the
//! hardened launcher. It reports the restrictions it inherited
//! (no-new-privileges, capability masks, RLIMIT_NOFILE, environment, process
//! group) and can run controlled memory workloads selected through the
//! request URL path:
//!
//! - `/report` responds immediately with the report
//! - `/alloc/<MiB>/<holdMs>` touches `<MiB>` MiB, holds them for `<holdMs>` and responds
//! - `/alloc/<MiB>/<holdMs>/hang` touches and never responds (the adapter kills it)
//! - `/alloc/<MiB>/<holdMs>/html/<KiB>` holds, then responds with `<KiB>` KiB of page text
//! - `/alloc/<MiB>/<holdMs>/ramp/<ms>` touches progressively over `<ms>` instead of at once
//! - `/child/<seconds>` spawns `sleep <seconds>` sharing stdio and responds
//!
//! The request is read as a single JSON line from stdin. Only the `url` and
//! `timeoutMs` members are inspected, with a minimal scanner that is
//! sufficient for the adapter's compact `JSON.stringify` output.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::thread;
use std::time::{Duration, Instant};

fn read_path(name: &str) -> String {
    std::fs::read_to_string(name).unwrap_or_default()
}

fn status_field(status: &str, name: &str) -> String {
    status
        .lines()
        .find(|line| line.starts_with(name))
        .map(|line| {
            line[name.len()..]
                .trim_start_matches(':')
                .trim()
                .to_string()
        })
        .unwrap_or_default()
}

fn json_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn json_string(request: &str, key: &str) -> Option<String> {
    let pattern = format!("\"{key}\"");
    let start = request.find(&pattern)? + pattern.len();
    let rest = request[start..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let mut out = String::new();
    let mut chars = rest.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => return Some(out),
            '\\' => {
                if let Some(escaped) = chars.next() {
                    out.push(escaped);
                }
            }
            _ => out.push(c),
        }
    }
    None
}

fn json_number(request: &str, key: &str) -> Option<u64> {
    let pattern = format!("\"{key}\"");
    let start = request.find(&pattern)? + pattern.len();
    let rest = request[start..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

/// Inherited restrictions, as seen by this process.
fn report() -> BTreeMap<String, String> {
    let status = read_path("/proc/self/status");
    let limits = read_path("/proc/self/limits");
    let stat = read_path("/proc/self/stat");
    let environ = read_path("/proc/self/environ");
    let mut fields = BTreeMap::new();
    for name in [
        "CapInh",
        "CapPrm",
        "CapEff",
        "CapAmb",
        "CapBnd",
        "NoNewPrivs",
        "Seccomp",
        "VmHWM",
        "VmRSS",
    ] {
        fields.insert(name.to_lowercase().to_string(), status_field(&status, name));
    }
    let nofile = limits
        .lines()
        .find(|line| line.starts_with("Max open files"))
        .map(|line| {
            let soft: String = line["Max open files".len()..]
                .trim_start()
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            let hard_start = line["Max open files".len()..].trim_start()[soft.len()..].trim_start();
            let hard: String = hard_start
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            format!("{soft}/{hard}")
        })
        .unwrap_or_default();
    fields.insert("nofile".to_string(), nofile);
    // /proc/<pid>/stat: pid (comm) state ppid pgrp session ...
    let after_comm = stat.rsplit_once(')').map(|(_, rest)| rest).unwrap_or(" ");
    let values: Vec<&str> = after_comm.split_whitespace().collect();
    fields.insert("pid".to_string(), std::process::id().to_string());
    fields.insert(
        "ppid".to_string(),
        values.get(1).unwrap_or(&"?").to_string(),
    );
    fields.insert(
        "pgid".to_string(),
        values.get(2).unwrap_or(&"?").to_string(),
    );
    let mut env_keys: Vec<&str> = environ
        .split('\0')
        .filter(|entry| !entry.is_empty())
        .map(|entry| entry.split('=').next().unwrap_or(""))
        .collect();
    env_keys.sort_unstable();
    let env_keys: Vec<String> = env_keys
        .iter()
        .map(|k| format!("\"{}\"", json_escape(k)))
        .collect();
    fields.insert("envkeys".to_string(), format!("[{}]", env_keys.join(",")));
    fields.insert("uid".to_string(), format!("{}/{}", uid(), gid()));
    fields
}

fn uid() -> u32 {
    // std exposes no getuid; read the effective ids from /proc/self/status.
    status_field(&read_path("/proc/self/status"), "Uid")
        .split_whitespace()
        .nth(1)
        .and_then(|v| v.parse().ok())
        .unwrap_or(u32::MAX)
}

fn gid() -> u32 {
    status_field(&read_path("/proc/self/status"), "Gid")
        .split_whitespace()
        .nth(1)
        .and_then(|v| v.parse().ok())
        .unwrap_or(u32::MAX)
}

/// Emit one bridge response line. `payload_kib` > 0 adds that much page text
/// before the report so the Node side parses a realistic live-DOM payload.
fn respond(
    status: &str,
    url: &str,
    report_json: Option<&str>,
    code: Option<&str>,
    payload_kib: u64,
) {
    let mut out = String::from("{\"version\":1,\"status\":\"");
    out.push_str(status);
    out.push('"');
    match (report_json, code) {
        (Some(json), _) => {
            out.push_str(",\"finalUrl\":\"");
            out.push_str(&json_escape(url));
            out.push_str("\",\"html\":\"<html><body><main>");
            if payload_kib > 0 {
                let paragraph = "<p>Hydrated marker text injected by script at runtime with enough words to fill a line. </p>";
                let repeats = (payload_kib * 1024 / paragraph.len() as u64).max(1);
                out.push_str(&paragraph.repeat(repeats as usize));
            }
            out.push_str("</main><pre id=\\\"report\\\">");
            out.push_str(&json_escape(json));
            out.push_str("</pre></body></html>\",\"elements\":1");
        }
        (None, Some(code)) => {
            out.push_str(",\"error\":{\"code\":\"");
            out.push_str(code);
            out.push_str("\"}");
        }
        (None, None) => {}
    }
    out.push_str("}\n");
    let stdout = std::io::stdout();
    let mut lock = stdout.lock();
    let _ = lock.write_all(out.as_bytes());
    let _ = lock.flush();
}

/// Touch every page so the allocation is resident (zero pages are not).
/// `ramp_ms` > 0 spreads the touches over that duration (gradual growth);
/// 0 touches everything as fast as possible (burst allocation).
fn touch(mib: u64, ramp_ms: u64) -> Vec<u8> {
    let mut block = vec![0u8; (mib as usize) * 1024 * 1024];
    let chunk_pages = 64usize; // 256 KiB per step
    let steps = (block.len() / 4096).div_ceil(chunk_pages);
    let step_sleep = if ramp_ms == 0 || steps == 0 {
        Duration::ZERO
    } else {
        Duration::from_micros(ramp_ms * 1000 / steps as u64)
    };
    for (index, page) in block.chunks_mut(4096).enumerate() {
        page[0] = 1;
        if ramp_ms > 0 && index % chunk_pages == chunk_pages - 1 {
            thread::sleep(step_sleep);
        }
    }
    block
}

fn hold(milliseconds: u64, deadline: Instant) -> bool {
    let until = Instant::now() + Duration::from_millis(milliseconds);
    while Instant::now() < until {
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(20));
    }
    true
}

/// Keys whose values are JSON numbers; everything else is a string. Hex
/// capability masks are strings even when they contain only digits.
const NUMERIC_KEYS: [&str; 8] = [
    "nonewprivs",
    "seccomp",
    "pid",
    "ppid",
    "pgid",
    "allocatedmib",
    "childpid",
    "rampms",
];

fn json_object(fields: &BTreeMap<String, String>) -> String {
    let members: Vec<String> = fields
        .iter()
        .map(|(key, value)| {
            if NUMERIC_KEYS.contains(&key.as_str()) {
                format!("\"{}\":{}", json_escape(key), value)
            } else {
                format!("\"{}\":\"{}\"", json_escape(key), json_escape(value))
            }
        })
        .collect();
    format!("{{{}}}", members.join(","))
}

fn main() {
    let mut request = String::new();
    let _ = std::io::stdin().read_to_string(&mut request);
    let url = json_string(&request, "url").unwrap_or_default();
    let timeout_ms = json_number(&request, "timeoutMs").unwrap_or(15_000);
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.saturating_add(2_000));
    let path = url
        .splitn(4, '/')
        .nth(3)
        .map(|rest| rest.split(['?', '#']).next().unwrap_or(""))
        .unwrap_or("");
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let mut fields = report();
    match segments.first().copied().unwrap_or("") {
        "report" => {
            let json = json_object(&fields);
            respond("ok", &url, Some(&json), None, 0);
        }
        "alloc" => {
            let mib: u64 = segments.get(1).and_then(|v| v.parse().ok()).unwrap_or(0);
            let hold_ms: u64 = segments.get(2).and_then(|v| v.parse().ok()).unwrap_or(0);
            let hang = segments.get(3).copied() == Some("hang");
            let payload_kib: u64 = if segments.get(3).copied() == Some("html") {
                segments.get(4).and_then(|v| v.parse().ok()).unwrap_or(0)
            } else {
                0
            };
            let ramp_ms: u64 = if segments.get(3).copied() == Some("ramp") {
                segments.get(4).and_then(|v| v.parse().ok()).unwrap_or(0)
            } else {
                0
            };
            if mib == 0 || mib > 4096 || payload_kib > 1024 {
                respond("error", &url, None, Some("RESOURCE_LIMIT_EXCEEDED"), 0);
                return;
            }
            let held = touch(mib, ramp_ms);
            let status = read_path("/proc/self/status");
            fields.insert("allocatedmib".to_string(), mib.to_string());
            fields.insert("rampms".to_string(), ramp_ms.to_string());
            fields.insert("vmhwm".to_string(), status_field(&status, "VmHWM"));
            fields.insert("vmrss".to_string(), status_field(&status, "VmRSS"));
            if hang {
                while Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(20));
                }
                return;
            }
            if !hold(hold_ms, deadline) {
                respond("error", &url, None, Some("TIMEOUT"), 0);
                return;
            }
            let json = json_object(&fields);
            drop(held);
            respond("ok", &url, Some(&json), None, payload_kib);
        }
        "child" => {
            let seconds: u64 = segments.get(1).and_then(|v| v.parse().ok()).unwrap_or(1);
            // Default stdio inheritance keeps the adapter's pipes open in the child.
            match std::process::Command::new("sleep")
                .arg(seconds.to_string())
                .spawn()
            {
                Ok(child) => {
                    fields.insert("childpid".to_string(), child.id().to_string());
                }
                Err(_) => {
                    fields.insert("childpid".to_string(), "0".to_string());
                }
            }
            let json = json_object(&fields);
            respond("ok", &url, Some(&json), None, 0);
        }
        _ => respond("error", &url, None, Some("NAVIGATION_FAILED"), 0),
    }
}
