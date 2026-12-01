"""Read-only Jira source for the brief (ticket_sources entry with `type: jira`).

One HTTPS GET per run: tickets assigned to me that aren't Done, plus the current status of every open ticket in my
local notes, so a ticket resolved in Jira stops showing even when its note still says in-review. The login is a
Keychain item (account = email, password = API token) read on each run and never written anywhere.
"""

import base64
import json
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import procs  # noqa: E402

KEY = re.compile(r"^[A-Z][A-Z0-9]+-\d+$")  # also what keeps JQL injection out: anything else is dropped
SITE = re.compile(r"^[a-z0-9][a-z0-9-]*\.atlassian\.net$")
TIMEOUT = 15


def keychain(service):
    """(email, token) from the login Keychain, or None when the item doesn't exist."""
    meta = subprocess.run(["security", "find-generic-password", "-s", service], capture_output=True, text=True, timeout=10)
    if meta.returncode:
        return None
    m = re.search(r'"acct"<blob>="([^"]*)"', meta.stdout)
    secret = subprocess.run(["security", "find-generic-password", "-s", service, "-w"], capture_output=True, text=True, timeout=10)
    if secret.returncode or not m:
        return None
    return m.group(1), secret.stdout.strip()


def http(method, url, headers, timeout):
    req = urllib.request.Request(url, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")


def jql(keys):
    mine = "(assignee = currentUser() AND statusCategory != Done)"
    keys = sorted({k for k in keys if isinstance(k, str) and KEY.match(k)})
    return "%s OR key in (%s)" % (mine, ", ".join(keys)) if keys else mine


def fetch(entry, note_keys, http=http, keychain=keychain):
    site = entry.get("site") or ""
    if not SITE.match(site):
        raise RuntimeError("Jira site must be <name>.atlassian.net, got %r" % site)
    login = keychain(entry.get("credential") or "")
    if not login:
        raise RuntimeError("no credential: add Keychain item %r" % entry.get("credential"))
    email, token = login
    auth = base64.b64encode(("%s:%s" % (email, token)).encode()).decode()
    query = urllib.parse.urlencode({"jql": jql(note_keys), "fields": "summary,status,updated", "maxResults": "100"})
    url = "https://%s/rest/api/3/search/jql?%s" % (site, query)
    try:
        status, body = http("GET", url, {"Authorization": "Basic " + auth, "Accept": "application/json"}, TIMEOUT)
    except Exception as e:
        raise RuntimeError(procs.redact(str(e).replace(token, "[redacted]")) or type(e).__name__) from None
    if status in (401, 403):
        raise RuntimeError("Jira login rejected (HTTP %s): renew the API token" % status)
    if status != 200:
        raise RuntimeError("Jira HTTP %s: %s" % (status, procs.redact(body.replace(token, "[redacted]"))[:160]))
    items = []
    for issue in json.loads(body).get("issues", []):
        f = issue.get("fields") or {}
        st = f.get("status") or {}
        key = issue.get("key", "")
        if KEY.match(key):
            items.append({"source": "jira", "client": entry.get("client") or "Unassigned", "ticket": key,
                          "jira_status": st.get("name", ""), "jira_category": (st.get("statusCategory") or {}).get("key", ""),
                          "summary": procs.redact(f.get("summary") or "")[:200], "updated": (f.get("updated") or "")[:10],
                          "url": "https://%s/browse/%s" % (site, key)})
    return items
