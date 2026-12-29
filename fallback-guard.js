// FallbackGuard v1: 每 5 分钟单点探活「兜底切换」当前路径（一个 generate_204 请求）。
// 连续失败 2 次后，按兜底子组顺序逐个单点探活（最多 10 个），切到第一个通的子组。
// 不做批量测速，适合 CF 类节点。失效子组记入 1 小时黑名单，期间跳过（除非无其他候选）。
// 当前不在首选子组时，每轮额外单点探活首选子组，连续成功 6 次（约 30 分钟）后切回，防抖。
// 前提：「兜底切换」为 select 组（脚本 setSelectPolicy 对 fallback/url-test 自动组无效）。
var GROUP = "兜底切换";
var URL = "http://cp.cloudflare.com/generate_204";
var MAX_TRY = 10;
var FAIL_LIMIT = 2;
var RETURN_OK_LIMIT = 6;
var BAD_TTL_MS = 3600 * 1000;
var KEY_FAIL = "fallback_guard_fail_count";
var KEY_BAD = "fallback_guard_bad";
var KEY_RETURN_OK = "fallback_guard_return_ok";

function storeRead(key) {
  try {
    return $persistentStore.read(key) || "";
  } catch (e) {
    return "";
  }
}
function storeWrite(key, value) {
  try {
    $persistentStore.write(String(value), key);
  } catch (e) {}
}
function loadBad() {
  try {
    var obj = JSON.parse(storeRead(KEY_BAD) || "{}");
    var now = Date.now();
    for (var k in obj) {
      if (now - obj[k] > BAD_TTL_MS) delete obj[k];
    }
    return obj;
  } catch (e) {
    return {};
  }
}
function saveBad(obj) {
  storeWrite(KEY_BAD, JSON.stringify(obj));
}
function selected() {
  try {
    return $config.getSelectedPolicy(GROUP) || "";
  } catch (e) {
    return "";
  }
}
function probe(node, cb) {
  $httpClient.get({ url: URL, node: node, timeout: 8000 }, function (error, response) {
    cb(!error && response && (response.status === 204 || response.status === 200));
  });
}
function subPolicies(cb) {
  $config.getSubPolicies(GROUP, function (text) {
    var list = [];
    try {
      list = text ? JSON.parse(text) : [];
    } catch (e) {}
    cb(
      list
        .map(function (p) {
          return typeof p === "string" ? p : p.name;
        })
        .filter(Boolean)
    );
  });
}
function switchTo(name) {
  try {
    return !!$config.setSelectPolicy(GROUP, name);
  } catch (e) {
    return false;
  }
}

var current = selected();
probe(GROUP, function (ok) {
  if (ok) {
    storeWrite(KEY_FAIL, 0);
    console.log("FallbackGuard 兜底正常，当前子组: " + current);
    subPolicies(function (subs) {
      var preferred = subs[0];
      if (!preferred || current === preferred) {
        storeWrite(KEY_RETURN_OK, 0);
        $done();
        return;
      }
      // 当前在备用子组：单点探活首选子组，连续成功多次后切回
      probe(preferred, function (pok) {
        if (!pok) {
          storeWrite(KEY_RETURN_OK, 0);
          $done();
          return;
        }
        var n = parseInt(storeRead(KEY_RETURN_OK) || "0", 10) + 1;
        if (n >= RETURN_OK_LIMIT && switchTo(preferred)) {
          storeWrite(KEY_RETURN_OK, 0);
          $notification.post(
            "🔀 兜底已切回首选",
            preferred + " 已连续探活成功 " + n + " 次",
            "兜底切换: " + current + " → " + preferred
          );
        } else {
          storeWrite(KEY_RETURN_OK, n);
          console.log("FallbackGuard 首选子组恢复中 " + n + "/" + RETURN_OK_LIMIT);
        }
        $done();
      });
    });
    return;
  }

  var fails = parseInt(storeRead(KEY_FAIL) || "0", 10) + 1;
  storeWrite(KEY_FAIL, fails);
  console.log("FallbackGuard 兜底探活失败 " + fails + "/" + FAIL_LIMIT + "，当前子组: " + current);
  if (fails < FAIL_LIMIT) {
    $done();
    return;
  }

  // 连续失败达阈值：逐个单点探活候选子组
  var bad = loadBad();
  if (current) bad[current] = Date.now();
  subPolicies(function (subs) {
    var candidates = subs.filter(function (name) {
      return name !== current && !bad[name];
    });
    if (!candidates.length) {
      // 全部在黑名单时放宽：除当前外都试
      candidates = subs.filter(function (name) {
        return name !== current;
      });
    }
    candidates = candidates.slice(0, MAX_TRY);
    var idx = 0;
    function tryNext() {
      if (idx >= candidates.length) {
        saveBad(bad);
        storeWrite(KEY_FAIL, 0);
        $notification.post(
          "⚠️ 兜底自动切换失败",
          "当前子组: " + (current || "未知"),
          "已单点探活 " + candidates.length + " 个候选子组均不通，请手动检查节点或网络。"
        );
        $done();
        return;
      }
      var cand = candidates[idx++];
      probe(cand, function (cok) {
        if (cok && switchTo(cand)) {
          saveBad(bad);
          storeWrite(KEY_FAIL, 0);
          storeWrite(KEY_RETURN_OK, 0);
          $notification.post(
            "🔀 兜底已自动切换",
            (current || "未知") + " 失效 → " + cand,
            "单点探活确认可用，未做批量测速。"
          );
          $done();
          return;
        }
        bad[cand] = Date.now();
        console.log("FallbackGuard 候选子组不通: " + cand);
        tryNext();
      });
    }
    tryNext();
  });
});
