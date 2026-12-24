#!/usr/bin/env bash
# 佇列偵測 hook 參考實作：每 60 秒查 Worker 佇列，新任務/核准結果 wake，逾 3 分鐘未結案直接推 LINE 看門狗提示。
# 前置：.deploy-state.json 含 worker_url 與 assistant_pull_token（部署紀錄，勿外洩）。
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"
STATE_FILE="$HOME/workspace/line-assistant/.deploy-state.json"
SEEN_FILE="$HATCH_HOOK_STATE_DIR/seen-ids.txt"
touch "$SEEN_FILE"
RESULT=$(python3 - "$STATE_FILE" "$SEEN_FILE" <<'PY'
import json, sys, urllib.request, os
from datetime import datetime, timezone
state = json.load(open(sys.argv[1]))
seen = set(open(sys.argv[2]).read().split())
def call(path, body=None):
    req = urllib.request.Request(state["worker_url"] + path,
        data=json.dumps(body).encode() if body else None,
        headers={"Authorization": "Bearer " + state["assistant_pull_token"], "User-Agent": "Mozilla/5.0", "Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=20))
try:
    data = call("/tasks")
except Exception as e:
    print(json.dumps({"error": str(e)})); sys.exit(0)
tasks = data.get("tasks", [])
keys = [f"{t['id']}:{t.get('status','pending')}" for t in tasks if t.get("status") not in ("awaiting_approval", "awaiting_reply")]
new = [k for k in keys if k not in seen]
# 看門狗：任務超過 3 分鐘未結案（多半卡 app 核准卡），由腳本直接推 LINE 提示，不靠 agent 自覺
now = datetime.now(timezone.utc)
nudged = []
for t in tasks:
    if t.get("status") in ("pending", "approved"):
        try:
            age = (now - datetime.fromisoformat((t.get("decidedAt") or t["receivedAt"]).replace("Z", "+00:00"))).total_seconds()
        except Exception:
            age = 0
        key = f"{t['id']}:{t.get('status','pending')}:nudged"
        if age > 180 and key not in seen and os.environ.get("HATCH_HOOK_DRY_RUN") != "1":
            try:
                call("/tasks/status", {"id": t["id"], "text": "這件還沒完成，可能卡在 Muse app 的核准卡。請回 app 看有沒有待核准項目，點完我繼續；若沒有，就是還在處理中。"})
                nudged.append(key)
            except Exception:
                pass
if (new or nudged) and os.environ.get("HATCH_HOOK_DRY_RUN") != "1":
    with open(sys.argv[2], "a") as f:
        for k in new + nudged: f.write(k + "\n")
print(json.dumps({"total": len(tasks), "new": len(new), "keys": new, "nudged": nudged}))
PY
)
NEW=$(echo "$RESULT" | python3 -c "import json,sys; print(json.load(sys.stdin).get('new',0))")
if [ "$NEW" -gt 0 ]; then
  wake "LINE 佇列有 $NEW 則新任務或核准結果" "$RESULT"
else
  silent "LINE 佇列無新任務" "$RESULT"
fi