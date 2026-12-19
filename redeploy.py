#!/usr/bin/env python3
"""Redeploy worker code only; existing secrets are kept (keep_bindings)."""
import json, os, sys, uuid
sys.path.insert(0, "/home/hatch/workspace/proactivity/ai-4koma-kagoshima-2026-12-19/taikenkai")
from deploy import call, ACCOUNT, SCRIPT, HERE

code = open(os.path.join(HERE, "index.js"), "rb").read()
metadata = {
    "main_module": "index.js",
    "compatibility_date": "2026-08-27",
    "bindings": [{"type": "ai", "name": "AI"}],
    "keep_bindings": ["secret_text"],
}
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
