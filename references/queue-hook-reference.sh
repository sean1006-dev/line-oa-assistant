#!/usr/bin/env bash
# 佇列偵測 hook 參考實作：每 60 秒查 Worker 佇列，只對新任務 wake。
# 前置：.deploy-state.json 含 worker_url 與 assistant_pull_token（部署紀錄，勿外洩）。
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"
STATE_FILE="$HOME/workspace/line-assistant/.deploy-state.json"
SEEN_FILE="$HATCH_HOOK_STATE_DIR/seen-ids.txt"
touch "$SEEN_FILE"
RESULT=$(python3 - "$STATE_FILE" "$SEEN_FILE" <<'PY'
import json, os, sys, urllib.request
state = json.load(open(sys.argv[1]))
seen = set(open(sys.argv[2]).read().split())
req = urllib.request.Request(state["worker_url"] + "/tasks",
    headers={"Authorization": "Bearer " + state["assistant_pull_token"], "User-Agent": "Mozilla/5.0"})
try:
    data = json.load(urllib.request.urlopen(req, timeout=20))
except Exception as e:
    print(json.dumps({"error": str(e)})); sys.exit(0)
tasks = data.get("tasks", [])
new = [t for t in tasks if t["id"] not in seen]
# dry-run 不寫 seen，否則會吃掉偵測、正式跑時誤判已處理
if new and os.environ.get("HATCH_HOOK_DRY_RUN") != "1":
    with open(sys.argv[2], "a") as f:
        for t in new: f.write(t["id"] + "\n")
print(json.dumps({"total": len(tasks), "new": len(new), "ids": [t["id"] for t in new]}))
PY
)
NEW=$(echo "$RESULT" | python3 -c "import json,sys; print(json.load(sys.stdin).get('new',0))")
if [ "$NEW" -gt 0 ]; then
  wake "LINE 佇列有 $NEW 則新任務" "$RESULT"
else
  silent "LINE 佇列無新任務" "$RESULT"
fi
