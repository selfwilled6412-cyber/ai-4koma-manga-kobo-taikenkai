#!/usr/bin/env python3
"""Redeploy worker code only; existing secrets are kept (keep_bindings).

Adds the LimitGuard Durable Object binding. The SQLite migration is sent only
when the namespace does not exist yet, so re-running this script is safe.
"""
import json, os, sys, uuid
sys.path.insert(0, "/home/hatch/workspace/proactivity/ai-4koma-kagoshima-2026-12-19/taikenkai")
from deploy import call, ACCOUNT, SCRIPT, HERE

status, data = call("GET", f"/accounts/{ACCOUNT}/workers/durable_objects/namespaces")
namespaces = (data.get("result") or []) if data.get("success") else []
has_guard = any(
    n.get("script") == SCRIPT and n.get("class") == "LimitGuard" for n in namespaces
)
print("limit_guard_namespace_exists", has_guard, "list_status", status)

code = open(os.path.join(HERE, "index.js"), "rb").read()
metadata = {
    "main_module": "index.js",
    "compatibility_date": "2026-08-27",
    "bindings": [
        {"type": "ai", "name": "AI"},
        {"type": "durable_object_namespace", "name": "LIMITS", "class_name": "LimitGuard"},
    ],
    "keep_bindings": ["secret_text"],
}
if not has_guard:
    metadata["migrations"] = {"new_tag": "v1", "new_sqlite_classes": ["LimitGuard"]}
boundary = "----cf" + uuid.uuid4().hex
def part(name, filename, ctype, payload):
    head = f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\""
    if filename:
        head += f"; filename=\"{filename}\""
    head += f"\r\nContent-Type: {ctype}\r\n\r\n"
    return head.encode() + payload + b"\r\n"
body = part("metadata", None, "application/json", json.dumps(metadata).encode())
body += part("index.js", "index.js", "application/javascript+module", code)
body += f"--{boundary}--\r\n".encode()
status, data = call("PUT", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}",
                    body, f"multipart/form-data; boundary={boundary}")
print("redeploy", status, data.get("success"), data.get("errors"))
sys.exit(0 if data.get("success") else 1)
