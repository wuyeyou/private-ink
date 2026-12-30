"""Read Private Ink hourly JSON summaries from journalctl -o cat on stdin."""
from collections import Counter
import json
import sys

fallback = ("cold", "outside", "gap", "mismatch", "missing", "all")
fields = (*fallback, "delta", "explicit", "legacy", "heads", "unchanged", "deltaBytes",
          "fullBytes", "builds", "buildMs", "shared", "manifestErrors", "uploadBytes",
          "downloadBytes", "transferErrors", "evicted", "oversized")
counts = Counter()
periods = 0
for line in sys.stdin:
    if not line.startswith('{"event":"ink_stats_v1",'):
        continue
    try:
        row = json.loads(line)
    except ValueError:
        continue
    if not all(type(row.get(k, 0)) is int and row.get(k, 0) >= 0 for k in fields):
        continue
    periods += 1
    counts.update({k: row.get(k, 0) for k in fields})

def rate(success, total):
    return f"{success}/{total} ({success/total:.1%})" if total else "暂无样本"

miss = sum(counts[k] for k in fallback)
delta = counts["delta"]
full = counts["explicit"] + counts["legacy"] + miss
print("汇总记录", periods, "· Head 检查", counts["heads"], "· 未变化", counts["unchanged"])
print("增量占全部响应", rate(delta, delta + full))
print("增量候选命中", rate(delta, delta + miss))
print("全量", full, "· 主动", counts["explicit"], "· 未协商", counts["legacy"], "· 回退", miss)
print("回退分类", {k: counts[k] for k in fallback})
print("淘汰提交", counts["evicted"], "· 超大提交", counts["oversized"])
print("增量 / 全量清单 B", counts["deltaBytes"], counts["fullBytes"])
print("对象上传 / 下载 B", counts["uploadBytes"], counts["downloadBytes"])
print("清单生成", counts["builds"], "· 复用", counts["shared"], "· 平均生成耗时",
      f'{counts["buildMs"]/counts["builds"]:.2f} ms' if counts["builds"] else "暂无样本")
print("清单 / 对象异常", counts["manifestErrors"], counts["transferErrors"])
