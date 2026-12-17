"""Enforce the image scan. Exceptions require an exact match and expiry."""
import datetime
import json
import sys

profile, report_path = sys.argv[1:]
with open("security/vulnerability-exceptions.json", encoding="utf-8") as f:
    exceptions = json.load(f)
with open(report_path, encoding="utf-8") as f:
    report = json.load(f)

approved = set()
for item in exceptions:
    required = ("profile", "id", "package", "version", "reason", "reference", "expires")
    if not all(isinstance(item.get(k), str) and item[k].strip() for k in required):
        raise SystemExit("Invalid vulnerability exception")
    if datetime.date.fromisoformat(item["expires"]) < datetime.date.today():
        raise SystemExit("Expired vulnerability exception: " + item["id"])
    approved.add(tuple(item[k] for k in ("profile", "id", "package", "version")))

if not isinstance(report.get("Results"), list):
    raise SystemExit("Missing image scan results")

blocked = []
for result in report["Results"]:
    for vuln in result.get("Vulnerabilities") or []:
        if vuln.get("Severity") not in ("HIGH", "CRITICAL"):
            continue
        key = (profile, vuln["VulnerabilityID"], vuln["PkgName"], vuln.get("InstalledVersion", ""))
        accepted = key in approved
        print(json.dumps({"profile": profile, "id": key[1], "package": key[2], "version": key[3],
                          "severity": vuln["Severity"], "fixed": vuln.get("FixedVersion", ""),
                          "exception": accepted}, ensure_ascii=True))
        if not accepted:
            blocked.append(key)
if blocked:
    raise SystemExit(f"{len(blocked)} unaccepted HIGH/CRITICAL vulnerabilities")
print("No unaccepted HIGH/CRITICAL vulnerabilities")
