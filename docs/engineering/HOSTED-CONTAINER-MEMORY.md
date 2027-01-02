# Hosted-container isolation: memory measurement and recommendation

Status: **experimental**. This profile is selected only by
`EDGEREADER_BROWSER_ISOLATION=hosted-container` and is never selected
automatically. It is not equivalent to strict cgroup containment.

## Profile characteristics

- No per-attempt memory isolation: there is no `memory.max`, `pids.max` or
  `cgroup.kill`. The outer Actor container memory limit is the only hard
  boundary.
- The bridge runs in a detached process group with the same
  no-new-privileges, capability and file-descriptor hardening as strict mode.
- Teardown is bounded and confirmed before the slot is released; a cleanup
  that cannot be confirmed disables further attempts in that process.
- Startup requires an outer memory limit of at least 512 MiB and passes a
  launcher rehearsal.

## Outer limit detection

The outer limit is detected read-only from the container's cgroup by walking
`/proc/self/mountinfo` to resolve the actual cgroup mount (v2 or the v1
memory controller) and then walking the ancestor cgroups, taking the smallest
finite limit. When detection cannot see a limit, the operator declares it with
`EDGEREADER_BROWSER_HOSTED_MEMORY_LIMIT_MIB`. A declaration is an operator
assertion, never a kernel-verified limit; startup telemetry reports it as
`declared`. When both exist, the smaller value applies.

## Best-effort RSS/VmHWM monitor

`EDGEREADER_BROWSER_RSS_MONITOR_MIB` is optional and best-effort. It samples
the process group every 50 ms and bounds gradual growth to a few percent above
the threshold. It cannot bound a burst allocation. A browser that exhausts
memory is handled by the container's kernel OOM killer, which may terminate
the Node service or the entire Actor.

## Measured recommendation

- Measured recommendation: **512 MiB** Actor memory with the monitor at
  128 MiB.
- **256 MiB is not recommended** for this profile.
- Sizing basis: the measured recommendation in
  `docs/engineering/EVIDENCE.md` and `BOUNDARIES.md`; the measured hybrid
  bridge peak RSS was 72.9-73.1 MiB per attempt with a simultaneous peak of
  140.4-141.1 MiB across attempts, but the hosted profile has no per-attempt
  boundary, so the container limit must absorb worst-case excursions.

## Process-group limitation

A process group does not confine descendants that call `setsid()` or otherwise
leave the group. Only strict cgroup containment reaches them. Descendants that
leave the group are not observed by the RSS monitor.

## Source

- `apify/src/browser-hosted.ts` (detection, monitor, probe)
- `apify/src/hybrid-entry.ts` (`MIN_HOSTED_CONTAINER_MEMORY_MIB = 512`)
- `BOUNDARIES.md` (experimental hosted-container isolation section)
- `docs/engineering/EVIDENCE.md` (hybrid benchmark evidence)