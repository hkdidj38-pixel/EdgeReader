# OX cycle-2 scratch notes (experimental, not production)

Base: 035c167029ca7b68c720f5fa8cd02e8cae9a4000 (main after PR #29)
Continuation of PR #30 (research/oxibrowser-runtime-profile): its FINDINGS
referenced strip/LTO candidates and an instrumented split "when attached" —
those attachments are this cycle's deliverables.

## Acceptance rule (from PR30 FINDINGS)
Adopt a profile candidate only on measured latency/size win with identical
outcome distribution and cargo tests green. Otherwise reject with evidence.

## Variants
- baseline: stock [profile.release] opt-level=3 (main Cargo.toml), 59,782,040 B
- stripped: `strip` on a copy of baseline, 47,739,248 B (-20.1%)
- lto: thin LTO + codegen-units=1 + strip=true + panic="abort" (scratch Cargo.toml diff)
- instrumented: baseline + stderr timing marks (proxy_started/browser_new/
  session_new/navigated/snapshot_done/serialized), microseconds

## Serializer micro-opt decision gate
Only pursued if instrumented split shows serialize >=5% of hydrated or
bigdom-snapshot path. Candidate (if pursued): preallocate buf capacity
min(max_bytes,256KiB); avoid tag.clone()+format! on Close by pushing
"</"+tag+">" pieces after length pre-check; avoid per-element attrs Vec
allocation for 0/1-attr fast path. Rejected unless measured.
