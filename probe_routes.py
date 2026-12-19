#!/usr/bin/env python3
import json, sys
sys.path.insert(0, "/home/hatch/workspace/proactivity/ai-4koma-kagoshima-2026-12-19/taikenkai")
from deploy import call, ACCOUNT, SCRIPT

for method in ["POST", "PATCH"]:
    status, data = call(method, f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/subdomain",
                        json.dumps({"enabled": True}).encode(), "application/json")
    print("subdomain", method, status, data.get("success"), data.get("errors"))

status, data = call("GET", "/zones?name=base-corp.jp")
print("zones", status, data.get("success"))
for z in (data.get("result") or []):
    print("zone", z.get("id"), z.get("name"), z.get("status"))
