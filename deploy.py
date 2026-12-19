#!/usr/bin/env python3
"""Deploy the taikenkai manga Worker via the custom.cloudflare surrogate credential.
Creates a NEW worker only; does not touch saiko-ai-image-relay."""
import json, sys, urllib.request, urllib.error, uuid, secrets, os
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

BASE = "https://api.cloudflare.com/client/v4"
ACCOUNT = "adae4ca9b5c9c453043fbb203e0b27d0"
SCRIPT = "ai-4koma-manga-kobo-taikenkai"
HERE = os.path.dirname(os.path.abspath(__file__))

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")

def call(method, path, body=None, content_type=None):
    req = urllib.request.Request(BASE + path, data=body, method=method)
    if content_type:
        req.add_header("Content-Type", content_type)
    add_surrogate_to_request(req, "custom.cloudflare", allowed_hosts=["api.cloudflare.com"])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=90) as r:
            return r.status, read_json_response(r)
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode("utf-8", "replace"))
        except Exception:
            return e.code, {"success": False}

def show(label, status, data):
    print(label, status, "success=", data.get("success"), "errors=", data.get("errors"))
    return bool(data.get("success"))

def main():
    code = open(os.path.join(HERE, "index.js"), "rb").read()
    metadata = {
        "main_module": "index.js",
        "compatibility_date": "2026-08-27",
        "bindings": [
            {"type": "ai", "name": "AI"},
            {"type": "durable_object_namespace", "name": "LIMITS", "class_name": "LimitGuard"},
        ],
        "migrations": {"new_tag": "v1", "new_sqlite_classes": ["LimitGuard"]},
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
    if not show("deploy", status, data):
        sys.exit(1)

    access_code = "manga-" + "".join(secrets.choice("abcdefghjkmnpqrstuvwxyz23456789") for _ in range(6))
    for name, text in [("APP_ACCESS_CODE", access_code),
                       ("SESSION_SECRET", secrets.token_urlsafe(48))]:
        status, data = call("PUT", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/secrets",
                            json.dumps({"name": name, "text": text, "type": "secret_text"}).encode(),
                            "application/json")
        if not show("secret " + name, status, data):
            sys.exit(1)

    status, data = call("PUT", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/subdomain",
                        json.dumps({"enabled": True}).encode(), "application/json")
    if not show("subdomain", status, data):
        sys.exit(1)

    # 合言葉は吉村さんへの報告用にローカルへ保存（公開ソースには入れない）
    with open(os.path.join(HERE, "access-code.local.txt"), "w") as f:
        f.write(access_code + "\n")
    os.chmod(os.path.join(HERE, "access-code.local.txt"), 0o600)
    print("ACCESS_CODE_SAVED_LOCAL")
    print("URL https://ai-4koma-manga-kobo-taikenkai.selfwilled6412.workers.dev/")

if __name__ == "__main__":
    main()
