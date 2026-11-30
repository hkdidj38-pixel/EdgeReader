/**
 * Responsibility: node:dns resolve4/resolve6 precheck; validate all answers; fail closed on mixed/empty sets; per-hop audit log (never bodies).
 */

// DNS pre-filter and audit signal only — not connection pinning.

import { resolve4, resolve6 } from "node:dns";
import { classifyAddress } from "../core/url-policy";

export interface Resolver {
  resolve4: (hostname: string, cb: (err: Error | null, addresses: string[]) => void) => void;
  resolve6: (hostname: string, cb: (err: Error | null, addresses: string[]) => void) => void;
}

export interface SsrfDecision {
  decision: "allow" | "deny";
  reason: string;
  resolved: string[];
}

export interface AuditLog {
  hostname: string;
  answers: string[];
  hop: number;
  outcome: string;
}

export function ssrfCheck(
  hostname: string,
  resolver: Resolver = { resolve4, resolve6 } as Resolver,
  hop = 0,
  timeoutMs = 5000,
  audit: (log: AuditLog) => void = (l) => console.log(JSON.stringify(l)),
): Promise<SsrfDecision> {
  return new Promise((resolve) => {
    const answers: string[] = [];
    let errored = false;
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      done({ decision: "deny", reason: "TIMEOUT", resolved: [] }, "deny");
    }, timeoutMs);
    const done = (decision: SsrfDecision, outcome: string) => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      audit({ hostname, answers, hop, outcome });
      resolve(decision);
    };
    resolver.resolve4(hostname, (err, addrs4) => {
      if (err) {
        errored = true;
      }
      const a4 = err ? [] : (addrs4 ?? []);
      resolver.resolve6(hostname, (err2, addrs6) => {
        if (err2 && a4.length === 0) errored = true;
        const a6 = err2 ? [] : (addrs6 ?? []);
        const all = [...a4, ...a6];
        if (errored && all.length === 0) {
          done({ decision: "deny", reason: "DNS_ERROR", resolved: [] }, "deny");
          return;
        }
        if (all.length === 0) {
          done({ decision: "deny", reason: "EMPTY_ANSWERS", resolved: [] }, "deny");
          return;
        }
        const classifications = all.map(classifyAddress);
        const hasBlocked = classifications.some((c) => c === "blocked");
        const hasPublic = classifications.some((c) => c === "public");
        if (hasBlocked && hasPublic) {
          done({ decision: "deny", reason: "MIXED_ANSWERS", resolved: all }, "deny");
          return;
        }
        if (hasBlocked) {
          done({ decision: "deny", reason: "PRIVATE_ADDRESS", resolved: all }, "deny");
          return;
        }
        done({ decision: "allow", reason: "OK", resolved: all }, "allow");
      });
    });
  });
}
