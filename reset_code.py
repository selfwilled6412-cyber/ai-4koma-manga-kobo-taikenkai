#!/usr/bin/env python3
import json, os, secrets, sys
sys.path.insert(0, "/home/hatch/workspace/proactivity/ai-4koma-kagoshima-2026-12-19/taikenkai")
from deploy import call, ACCOUNT, SCRIPT, HERE

access_code = "manga-" + "".join(secrets.choice("abcdefghjkmnpqrstuvwxyz23456789") for _ in range(6))
status, data = call("PUT", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/secrets",
                    json.dumps({"name": "APP_ACCESS_CODE", "text": access_code, "type": "secret_text"}).encode(),
                    "application/json")
print("secret APP_ACCESS_CODE", status, data.get("success"), data.get("errors"))
if not data.get("success"):
    sys.exit(1)
path = os.path.join(HERE, "access-code.local.txt")
with open(path, "w") as f:
    f.write(access_code + "\n")
os.chmod(path, 0o600)
print("ACCESS_CODE_SAVED_LOCAL")
