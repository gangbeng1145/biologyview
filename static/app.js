/* Catalogue of Life 在线分类查询 —— 前端逻辑 */
(function () {
  "use strict";

  var $ = function (s) { return document.querySelector(s); };

  var LEVELS = ["kingdom", "phylum", "class", "order", "family", "genus"];

  var NEXT_LABEL = {
    0: "界（Kingdom）",
    1: "门（Phylum）",
    2: "纲（Class）",
    3: "目（Order）",
    4: "科（Family）",
    5: "属（Genus）",
    6: "种及以下（Species）"
  };

  var RANK_ZH = {
    kingdom: "界", phylum: "门", class: "纲", order: "目",
    family: "科", genus: "属", species: "种", subspecies: "亚种",
    variety: "变种", form: "变型", unranked: "未分级"
  };

  // 俗名语言代码 -> 中文标签
  var LANG_NAME = {
    eng: "英文名", zho: "中文名", cmn: "中文名", chi: "中文名",
    wuu: "吴语名", yue: "粤语名", nan: "闽南语名", hak: "客家话名",
    spa: "西班牙文名", fra: "法文名", deu: "德文名", ita: "意大利文名",
    por: "葡萄牙文名", nld: "荷兰文名", jpn: "日文名", kor: "韩文名",
    rus: "俄文名", ara: "阿拉伯文名", tur: "土耳其文名", pol: "波兰文名",
    swe: "瑞典文名", dan: "丹麦文名", fin: "芬兰文名", nor: "挪威文名",
    nob: "挪威文名", ces: "捷克文名", slk: "斯洛伐克文名", hun: "匈牙利文名",
    tha: "泰文名", vie: "越南文名", ind: "印尼文名", msa: "马来文名",
    ukr: "乌克兰文名", ron: "罗马尼亚文名", ell: "希腊文名",
    heb: "希伯来文名", hin: "印地文名", ben: "孟加拉文名",
    afr: "南非荷兰文名", cym: "威尔士文名", cat: "加泰罗尼亚文名",
    srp: "塞尔维亚文名", hrv: "克罗地亚文名", bul: "保加利亚文名",
    lit: "立陶宛文名", lav: "拉脱维亚文名", est: "爱沙尼亚文名",
    slv: "斯洛文尼亚文名", epo: "世界语名", sqi: "阿尔巴尼亚文名",
    fas: "波斯文名", isl: "冰岛文名", gle: "爱尔兰文名", glg: "加利西亚文名",
    eus: "巴斯克文名", mkd: "马其顿文名", bos: "波斯尼亚文名"
  };

  function langLabel(code) {
    if (!code) return "俗名";
    return LANG_NAME[code] || "俗名";
  }

  var STATUS_ZH = {
    accepted: "接受名",
    synonym: "异名",
    "provisionally accepted": "暂定接受名",
    "ambiguous synonym": "存疑异名",
    misapplied: "误用名"
  };

  var PAGE_SIZE = 100;

  var state = {
    meta: null,
    kingdom: null,      // {id, name, count}
    path: [],           // [{id, name, rank}]，从界开始
    mode: "browse",     // browse | search
    q: "",
    qEn: "",            // 中文查询词翻成的英文（检索实际用它）
    page: 1,
    items: [],
    total: 0,
    hasMore: false,
    loading: false,
    translate: false,   // 实时翻译开关
    zh2en: true,        // 中文查询词先翻英文再检索（搜索栏开关）
    trProvider: "deepseek",
    detailId: null,
    kinId: null,
    kinMode: "auto",    // 星图：auto | genus | family
    kinPage: 1
  };

  // 学名 -> 中文（会话内缓存）
  var TR = {};
  // 正在翻译中的学名，用于显示旋转星星
  var TR_PENDING = {};

  function trName(name) {
    if (!state.translate) return name;
    return (TR[name] || name);
  }

  function trSpin(name) {
    if (!state.translate || !TR_PENDING[name]) return "";
    return '<span class="tr-spin" title="翻译中">✦</span>';
  }

  /* ---------------- 工具 ---------------- */

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function rankZh(r) { return RANK_ZH[r] || r; }

  function rankCls(r) {
    if (r === "kingdom" || r === "phylum" || r === "class" ||
        r === "order" || r === "family" || r === "genus" || r === "species") {
      return "r-" + r;
    }
    return "r-other";
  }

  function isItalic(rank) {
    return rank === "genus" || rank === "species" ||
           rank === "subspecies" || rank === "variety" || rank === "form";
  }

  function jget(path, params) {
    var u = new URL(path, location.origin);
    if (params) {
      Object.keys(params).forEach(function (k) {
        if (params[k] !== undefined && params[k] !== null) {
          u.searchParams.set(k, params[k]);
        }
      });
    }
    return fetch(u.toString()).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) {
          var msg = data.error || ("HTTP " + r.status);
          if (r.status === 429 && data.retry_after) {
            msg = "请求过于频繁，约 " + data.retry_after + " 秒后可重试";
          } else if (data.banned) {
            msg = "访问频率异常，已被暂停访问一天";
          }
          var e = new Error(msg);
          e.status = r.status;
          throw e;
        }
        return data;
      });
    });
  }

  /* ---------------- 实时翻译 ---------------- */

  function collectNames(list) {
    var out = [], seen = {};
    for (var i = 0; i < list.length; i++) {
      var n = list[i] && list[i].name;
      if (!n || TR[n] || seen[n]) continue;
      seen[n] = 1;
      out.push({ name: n, rank: list[i].rank || "" });
    }
    return out;
  }

  // 把一批名字送去翻译，返回 Promise
  // onStart：标记"翻译中"之后、请求发出之前调用，用来立即重渲染显示旋转星星
  function translateAll(list, onStart) {
    if (!state.translate) return Promise.resolve();
    var need = collectNames(list || []);
    if (!need.length) return Promise.resolve();

    // 标记翻译中
    for (var i = 0; i < need.length; i++) {
      TR_PENDING[need[i].name] = 1;
    }
    if (onStart) {
      try { onStart(); } catch (e) {}
    }

    var batches = [];
    for (var b = 0; b < need.length; b += 40) batches.push(need.slice(b, b + 40));

    var done = function () {
      for (var k = 0; k < need.length; k++) delete TR_PENDING[need[k].name];
    };

    return Promise.all(batches.map(function (batch) {
      return jget("/api/translate", {
        items: JSON.stringify(batch),
        provider: state.trProvider
      })
        .then(function (d) {
          if (d && d.map) {
            Object.keys(d.map).forEach(function (k) { TR[k] = d.map[k]; });
          }
        })
        .catch(function () { /* 翻译失败就保持原名 */ });
    })).then(done, done);
  }

  // 从树/路径里收集名字（含 path 节点）
  function translateDeep(items, onStart) {
    if (!state.translate) return Promise.resolve();
    var list = [];
    for (var i = 0; i < (items || []).length; i++) {
      var it = items[i];
      if (!it) continue;
      list.push({ name: it.name, rank: it.rank });
      if (it.path && it.path.length) {
        for (var j = 0; j < it.path.length; j++) {
          list.push({ name: it.path[j].name, rank: it.path[j].rank });
        }
      }
    }
    return translateAll(list, onStart);
  }

  /* ---------------- 点击水波纹 ---------------- */
  function spawnRipple(el, cx, cy) {
    var rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    var size = Math.max(rect.width, rect.height) * 1.15;
    var span = document.createElement("span");
    span.className = "ripple";
    span.style.width = size + "px";
    span.style.height = size + "px";
    span.style.left = (cx - rect.left - size / 2) + "px";
    span.style.top = (cy - rect.top - size / 2) + "px";
    el.appendChild(span);
    setTimeout(function () {
      if (span.parentNode) span.parentNode.removeChild(span);
    }, 3200);
  }

  /* ---------------- 状态提示 ---------------- */

  function setLoading(on) {
    state.loading = on;
    $("#loading").classList.toggle("hidden", !on);
  }

  function setHint(text, warn) {
    var h = $("#hint");
    h.textContent = text;
    h.classList.toggle("warn", !!warn);
  }

  /* ---------------- 界选择器 ---------------- */

  function renderKingdoms() {
    var box = $("#kingdomList");
    var ks = (state.meta && state.meta.kingdoms) || [];
    box.innerHTML = ks.map(function (k) {
      var active = state.kingdom && state.kingdom.id === k.id ? " active" : "";
      return '<button type="button" class="kcard' + active + '" data-id="' + k.id +
        '" data-name="' + esc(k.name) + '" data-count="' + k.count + '">' +
        '<span class="kn">' + esc(k.name) + '</span>' +
        '<span class="kc">' + k.count + ' 个门</span></button>';
    }).join("");
  }

  function openPicker() {
    renderKingdoms();
    $("#kingdomPicker").classList.remove("hidden");
  }

  function closePicker() {
    $("#kingdomPicker").classList.add("hidden");
  }

  function selectKingdom(id, name, count) {
    state.kingdom = { id: Number(id), name: name, count: Number(count) };
    state.mode = "browse";
    state.q = "";
    state.path = [{ id: Number(id), name: name, rank: "kingdom" }];
    state.page = 1;
    state.items = [];

    $("#kingdomName").textContent = name;
    $("#kingdomBtn").classList.add("set");

    var q = $("#q");
    q.disabled = false;
    q.value = "";
    q.placeholder = "在 " + name + " 中搜索名称（支持模糊匹配）…";
    $("#searchBtn").disabled = false;
    $("#clearBtn").classList.add("hidden");

    closePicker();
    closeDetail();
    setHint("当前界：" + name + "。可以点击列表逐级下钻，或在搜索框直接搜索。");
    renderCrumbs();
    return loadChildren(state.kingdom.id, 1, false);
  }

  /* ---------------- 面包屑 ---------------- */

  function renderCrumbs() {
    var box = $("#crumbs");
    if (!state.path.length) {
      box.innerHTML = '<span style="color:#93a29a;font-size:13px">尚未选择界</span>';
      return;
    }
    var html = "";
    state.path.forEach(function (n, i) {
      if (i) html += '<span class="sep">›</span>';
      var cur = (i === state.path.length - 1) && state.mode === "browse";
      html += '<button type="button" class="crumb' + (cur ? " current" : "") +
        '" data-i="' + i + '"><span class="crumb-tag">' + rankZh(n.rank) +
        "</span>" + esc(trName(n.name)) + "</button>";
    });
    if (state.mode === "search") {
      html += '<span class="sep">·</span><span class="crumb-tag">搜索结果</span>';
    }
    box.innerHTML = html;
  }

  /* ---------------- 列表渲染 ---------------- */

  function itemHtml(it, withPath) {
    var n = it.n || 0;
    var cls = "item" + (it.st && it.st !== "accepted" ? " syn" : "");
    // 第一行始终是学名；翻译单独一行
    var translated = state.translate && TR[it.name] && TR[it.name] !== it.name;
    var nm = '<span class="nm' + (isItalic(it.rank) ? " ital" : "") + '">' +
      esc(it.name) + trSpin(it.name) + "</span>";
    var trLine = translated
      ? '<span class="tr-line">' + esc(TR[it.name]) + "</span>"
      : "";
    var auth = it.auth ? '<span class="sub2">' + esc(it.auth) + "</span>" : "";

    // 因俗名（英文/中文等）命中时，标出命中的俗名
    var match = "";
    if (it.vname) {
      match = '<span class="match">' + esc(langLabel(it.vlang)) +
        "：" + esc(it.vname) + "</span>";
    }

    var path = "";
    if (withPath && it.path && it.path.length > 1) {
      var p = it.path.slice(0, -1).map(function (x) { return esc(trName(x.name)); }).join(" › ");
      path = '<span class="path">' + p + "</span>";
    }

    var right = n > 0
      ? '<span class="n">' + n + " 下位</span>"
      : '<span class="n">详情</span>';

    return '<div class="item-wrap"><button type="button" class="' + cls +
      '" data-id="' + it.id + '" data-rank="' + esc(it.rank) + '" data-n="' + n + '">' +
      '<span class="rank ' + rankCls(it.rank) + '">' + esc(rankZh(it.rank)) + "</span>" +
      nm + auth + right + '<span class="arrow">›</span>' +
      trLine + match + path + "</button></div>";
  }

  function renderList() {
    var box = $("#list");
    if (!state.items.length) {
      box.innerHTML = "";
      $("#empty").classList.remove("hidden");
      $("#empty").textContent = state.mode === "search"
        ? "没有找到匹配的结果，换个关键词试试"
        : "该项下暂无更细的分类";
      $("#moreWrap").classList.add("hidden");
      return;
    }
    $("#empty").classList.add("hidden");

    var withPath = state.mode === "search";
    box.innerHTML = state.items.map(function (it) {
      return itemHtml(it, withPath);
    }).join("");

    $("#moreWrap").classList.toggle("hidden", !state.hasMore);
  }

  function renderHead() {
    var title, countTxt = "";
    if (state.mode === "search") {
      title = "搜索结果";
      countTxt = state.items.length + " 条" + (state.hasMore ? "（可继续加载）" : "");
    } else {
      var depth = state.path.length;
      if (depth === 0) {
        title = NEXT_LABEL[0];
        countTxt = (state.meta && state.meta.kingdoms ? state.meta.kingdoms.length : 0) + " 个界";
      } else {
        title = NEXT_LABEL[depth] || "下位分类";
        if (state.total) countTxt = "共 " + state.total + " 项";
      }
    }
    $("#panelTitle").textContent = title;
    $("#panelCount").textContent = countTxt;
  }

  /* ---------------- 数据加载 ---------------- */

  function loadRootList() {
    state.mode = "browse";
    state.path = [];
    state.items = (state.meta && state.meta.kingdoms ? state.meta.kingdoms : [])
      .map(function (k) {
        return { id: k.id, name: k.name, rank: "kingdom", n: k.count, st: "accepted" };
      });
    state.total = state.items.length;
    state.hasMore = false;
    renderHead();
    renderList();
    renderCrumbs();

    if (state.translate) {
      translateDeep(state.items, function () {
        renderHead();
        renderList();
      }).then(function () {
        renderHead();
        renderList();
      });
    }
  }

  function loadChildren(pid, page, append) {
    if (state.loading) return Promise.resolve();
    setLoading(true);
    if (!append) { state.items = []; renderList(); }

    return jget("/api/children", { pid: pid, page: page, size: PAGE_SIZE })
      .then(function (data) {
        state.total = data.total || 0;
        if (append) {
          state.items = state.items.concat(data.items || []);
        } else {
          state.items = data.items || [];
        }
        state.page = page;
        state.hasMore = state.items.length < state.total;
        renderHead();
        renderList();

        if (state.translate) {
          translateDeep(state.items, function () {
            renderHead();
            renderList();
          }).then(function () {
            renderHead();
            renderList();
          });
        }
      })
      .catch(function (e) {
        showError(e);
      })
      .then(function () { setLoading(false); });
  }

  function loadSearch(q, page, append) {
    if (!state.kingdom) {
      setHint("请先选择界，再进行搜索。", true);
      return Promise.resolve();
    }
    if (state.loading) return Promise.resolve();
    setLoading(true);
    if (!append) { state.items = []; renderList(); }

    return jget("/api/search", { q: q, kid: state.kingdom.id, page: page, size: 50 })
      .then(function (data) {
        if (append) {
          state.items = state.items.concat(data.items || []);
        } else {
          state.items = data.items || [];
        }
        state.page = page;
        state.hasMore = !!data.has_more;
        renderHead();
        renderList();

        if (state.translate) {
          translateDeep(state.items, function () {
            renderHead();
            renderList();
          }).then(function () {
            renderHead();
            renderList();
          });
        }
      })
      .catch(function (e) {
        showError(e);
      })
      .then(function () { setLoading(false); });
  }

  function showError(e) {
    $("#list").innerHTML = "";
    $("#empty").classList.remove("hidden");
    $("#empty").textContent = "出错了：" + (e.message || e);
    $("#moreWrap").classList.add("hidden");
    setHint("请求失败：" + (e.message || e), true);
  }

  // 输入里有没有中文
  function hasZh(s) {
    return /[\u4e00-\u9fff]/.test(String(s == null ? "" : s));
  }

  // q：用户原文（界面上显示这个）；en：翻译后的英文检索词（可选）
  function doSearch(q, en) {
    if (!state.kingdom) {
      setHint("请先选择界，再进行搜索。", true);
      return Promise.resolve();
    }
    if (!q) { exitSearch(); return Promise.resolve(); }

    state.mode = "search";
    state.q = q;
    $("#q").value = q;          // 用户始终看到自己写的中文
    $("#clearBtn").classList.remove("hidden");
    renderCrumbs();

    // 打开翻译 + 中→英开关 + 输入含中文：先把中文翻成英文，用英文去检索数据库
    if (state.translate && state.zh2en && hasZh(q) && !en) {
      setHint("正在把「" + q + "」翻成英文…");
      return jget("/api/translate-query", { q: q, provider: state.trProvider })
        .then(function (d) {
          var e = ((d && d.en) || "").trim();
          if (e && e !== q) {
            return doSearch(q, e);
          }
          return doSearch(q, "");
        })
        .catch(function () {
          return doSearch(q, "");
        });
    }

    state.qEn = en || "";
    if (en) {
      setHint("「" + q + "」→ " + en + " · 在 " + state.kingdom.name + " 中搜索");
    } else if (state.translate && state.zh2en && hasZh(q)) {
      setHint("未找到「" + q + "」的英文名，按原文搜索。", true);
    } else {
      setHint("在 " + state.kingdom.name + " 中搜索 “" + q + "”");
    }
    return loadSearch(en || q, 1, false);
  }

  function exitSearch() {
    state.mode = "browse";
    state.q = "";
    $("#clearBtn").classList.add("hidden");
    renderCrumbs();
    if (state.path.length) {
      return loadChildren(state.path[state.path.length - 1].id, 1, false);
    }
    loadRootList();
    return Promise.resolve();
  }

  /* ---------------- 下钻 / 详情 ---------------- */

  function drill(id, name, rank) {
    // 截断到当前层，然后追加
    state.mode = "browse";
    state.q = "";
    $("#q").value = "";
    $("#clearBtn").classList.add("hidden");

    var existing = state.path.findIndex(function (p) { return p.id === Number(id); });
    if (existing >= 0) {
      state.path = state.path.slice(0, existing + 1);
    } else {
      state.path.push({ id: Number(id), name: name, rank: rank });
    }
    state.page = 1;
    renderCrumbs();
    loadChildren(Number(id), 1, false);
  }

  function closeDetail() {
    $("#detail").classList.add("hidden");
    $(".layout").classList.add("no-detail");
  }

  function openDetail(id, autoAI) {
    if (Kin.isRunning()) closeKinship();
    state.detailId = id;
    $("#detail").classList.remove("hidden");
    $(".layout").classList.remove("no-detail");
    $("#detailBody").innerHTML = '<div class="loading"><span class="spinner"></span>加载中…</div>';

    jget("/api/taxon", { id: id })
      .then(function (d) {
        var prep = state.translate
          ? translateDeep([d], function () { renderDetail(d); })
          : Promise.resolve();
        return prep.then(function () {
          renderDetail(d);
          if (autoAI) {
            var btn = document.querySelector("[data-ai]");
            if (btn) askAI(Number(btn.dataset.ai), btn);
          }
        });
      })
      .catch(function (e) {
        $("#detailBody").innerHTML = '<p class="empty">加载失败：' + esc(e.message) + "</p>";
      });
  }

  function renderDetail(d) {
    var st = STATUS_ZH[d.st] || d.st || "";
    var pathHtml = (d.path || []).map(function (p, i) {
      var cur = i === d.path.length - 1;
      return (i ? '<span class="sep">›</span>' : "") +
        '<button type="button" data-jump="' + p.id + '" data-name="' + esc(p.name) +
        '" data-rank="' + esc(p.rank) + '">' + esc(trName(p.name)) + "</button>";
    }).join("");

    var vernHtml = "";
    if (d.vernacular && d.vernacular.length) {
      var vs = d.vernacular;
      var shown = vs.slice(0, 12);
      vernHtml = "<dt>俗名 / 别名（" + vs.length + "）</dt><dd><div class=\"vern\">" +
        shown.map(function (v) {
          return "<span>" + esc(v.name) +
            (v.lang ? '<span class="lang">' + esc(v.lang) + "</span>" : "") + "</span>";
        }).join("") +
        (vs.length > 12 ? '<span class="more">… 还有 ' + (vs.length - 12) + " 个</span>" : "") +
        "</div></dd>";
    }

    var browseBtn = (d.n && d.n > 0)
      ? '<button type="button" class="browse-btn" data-browse="' + d.id +
        '" data-name="' + esc(d.name) + '" data-rank="' + esc(d.rank) +
        '">浏览其下的 ' + d.n + ' 个分类单元</button>'
      : "";

    var aiArea = '<div class="ai-area">' +
      '<div class="ai-row">' +
      '<button type="button" class="ai-btn" data-ai="' + d.id + '">✨ AI 介绍</button>' +
      '<button type="button" class="kin-btn" data-kin="' + d.id + '">✧ 近亲查看</button>' +
      "</div>" +
      '<div id="aiBox" class="ai-box hidden"></div>' +
      "</div>";

    var detailTr = (state.translate && TR[d.name] && TR[d.name] !== d.name)
      ? '<p class="tr-sub">' + esc(TR[d.name]) + "</p>"
      : "";

    $("#detailBody").innerHTML =
      "<h3 class=\"" + (isItalic(d.rank) ? "ital" : "") + "\">" + esc(d.name) +
      trSpin(d.name) + "</h3>" +
      detailTr +
      '<div class="meta">' +
      '<span class="rank ' + rankCls(d.rank) + '">' + esc(rankZh(d.rank)) + "</span>" +
      (st ? '<span class="rank r-other">' + esc(st) + "</span>" : "") +
      "</div>" +
      (d.auth ? '<p class="auth">' + esc(d.auth) + "</p>" : "") +
      aiArea +
      '<dl class="dl">' +
      "<dt>完整分类路径</dt><dd><div class=\"dpath\">" + pathHtml + "</div></dd>" +
      (d.tid ? "<dt>记录编号</dt><dd>" + esc(d.tid) + "</dd>" : "") +
      vernHtml +
      "</dl>" +
      browseBtn;
  }

  function askAI(id, btn) {
    var box = document.getElementById("aiBox");
    if (!box) return;
    btn.disabled = true;
    btn.textContent = "AI 正在生成…";
    box.classList.remove("hidden");
    box.innerHTML = '<p class="ai-text"></p>';

    var textEl = box.querySelector(".ai-text");
    var buf = "";

    function finishText() {
      textEl.textContent = buf || "（模型没有返回内容）";
      btn.textContent = "✨ 重新生成";
      btn.disabled = false;
    }

    fetch("/api/ai?stream=1&id=" + encodeURIComponent(id))
      .then(function (resp) {
        if (!resp.ok) {
          return resp.json().then(function (d) {
            throw new Error(d.error || ("HTTP " + resp.status));
          });
        }
        if (!resp.body || !resp.body.getReader) {
          return resp.text().then(function (t) {
            buf = t;
            finishText();
          });
        }
        var reader = resp.body.getReader();
        var dec = new TextDecoder("utf-8");
        function pump() {
          return reader.read().then(function (r) {
            if (r.done) {
              finishText();
              return;
            }
            buf += dec.decode(r.value, { stream: true });
            textEl.textContent = buf;
            box.scrollTop = box.scrollHeight;
            return pump();
          });
        }
        return pump();
      })
      .catch(function (e) {
        box.innerHTML = '<p class="ai-err">生成失败：' + esc(e.message || e) + "</p>";
        btn.textContent = "✨ AI 介绍";
        btn.disabled = false;
      });
  }

  /* ---------------- 事件 ---------------- */

  function bind() {
    $("#kingdomBtn").addEventListener("click", openPicker);
    $("#pickerClose").addEventListener("click", closePicker);
    $("#kingdomPicker").addEventListener("click", function (e) {
      if (e.target === this) closePicker();
    });

    $("#kingdomList").addEventListener("click", function (e) {
      var card = e.target.closest(".kcard");
      if (!card) return;
      selectKingdom(card.dataset.id, card.dataset.name, card.dataset.count);
    });

    $("#searchForm").addEventListener("submit", function (e) {
      e.preventDefault();
      doSearch($("#q").value.trim());
    });

    $("#clearBtn").addEventListener("click", function () {
      $("#q").value = "";
      setHint("已回到层级浏览。");
      exitSearch();
    });

    // 列表点击
    $("#list").addEventListener("click", function (e) {
      var btn = e.target.closest(".item");
      if (!btn) return;

      // 根状态：点击的是界
      if (state.path.length === 0 && state.mode === "browse") {
        var ks = state.meta.kingdoms.filter(function (k) {
          return String(k.id) === btn.dataset.id;
        })[0];
        if (ks) selectKingdom(ks.id, ks.name, ks.count);
        return;
      }

      var n = Number(btn.dataset.n || 0);
      var rank = btn.dataset.rank || "";
      var nameEl = btn.querySelector(".nm");
      var name = nameEl ? nameEl.textContent : "";
      var id = Number(btn.dataset.id);

      if (state.mode === "search") {
        openDetail(id);
      } else if (n > 0) {
        drill(id, name, rank);
      } else {
        openDetail(id);
      }
    });

    // 面包屑
    $("#crumbs").addEventListener("click", function (e) {
      var b = e.target.closest(".crumb");
      if (!b || b.classList.contains("current")) return;
      var i = Number(b.dataset.i);
      state.path = state.path.slice(0, i + 1);
      state.mode = "browse";
      state.q = "";
      $("#q").value = "";
      $("#clearBtn").classList.add("hidden");
      renderCrumbs();
      loadChildren(state.path[i].id, 1, false);
    });

    // 加载更多
    $("#moreBtn").addEventListener("click", function () {
      if (state.loading) return;
      var next = state.page + 1;
      if (state.mode === "search") loadSearch(state.qEn || state.q, next, true);
      else loadChildren(state.path[state.path.length - 1].id, next, true);
    });

    // 详情内跳转
    $("#detailBody").addEventListener("click", function (e) {
      var ai = e.target.closest("[data-ai]");
      if (ai) {
        askAI(Number(ai.dataset.ai), ai);
        return;
      }
      var kin = e.target.closest("[data-kin]");
      if (kin) {
        openKinship(Number(kin.dataset.kin));
        return;
      }
      var jump = e.target.closest("[data-jump]");
      if (jump) {
        var id = Number(jump.dataset.jump);
        var idx = state.path.findIndex(function (p) { return p.id === id; });
        if (idx >= 0) {
          state.path = state.path.slice(0, idx + 1);
        } else {
          // 从详情路径跳转到任意层级
          var t = jump.dataset;
          // 重建 path：以 kingdom 开头
          state.path = state.path.slice(0, 1);
          if (t.rank !== "kingdom") state.path.push({ id: id, name: t.name, rank: t.rank });
          else state.path = [{ id: id, name: t.name, rank: "kingdom" }];
        }
        state.mode = "browse";
        $("#q").value = "";
        $("#clearBtn").classList.add("hidden");
        closeDetail();
        renderCrumbs();
        loadChildren(id, 1, false);
        return;
      }
      var b = e.target.closest("[data-browse]");
      if (b) {
        var bid = Number(b.dataset.browse);
        var i2 = state.path.findIndex(function (p) { return p.id === bid; });
        if (i2 >= 0) state.path = state.path.slice(0, i2 + 1);
        else state.path.push({ id: bid, name: b.dataset.name, rank: b.dataset.rank });
        state.mode = "browse";
        $("#q").value = "";
        $("#clearBtn").classList.add("hidden");
        closeDetail();
        renderCrumbs();
        loadChildren(bid, 1, false);
      }
    });

    $("#detailClose").addEventListener("click", closeDetail);

    // 全局点击水波纹：列表条目、按钮、面包屑、界卡片
    document.addEventListener("pointerdown", function (e) {
      var t = e.target.closest(".item, button, .kcard, .crumb");
      if (!t || t.disabled) return;
      spawnRipple(t, e.clientX, e.clientY);
    });

    // 星图控制
    var starClose = $("#starClose");
    if (starClose) starClose.addEventListener("click", closeKinship);

    var starSpin = $("#starSpin");
    if (starSpin) {
      starSpin.addEventListener("click", function () {
        var lv = Kin.cycleSpin();
        starSpin.title = "自动旋转：" + Kin.spinLabel();
        starSpin.classList.toggle("active", lv > 0);
      });
    }

    // 星图翻页
    var kinPrev = $("#kinPrev");
    var kinNext = $("#kinNext");
    if (kinPrev) {
      kinPrev.addEventListener("click", function () {
        if (state.kinPage > 1) {
          state.kinPage--;
          openKinship(state.kinId);
        }
      });
    }
    if (kinNext) {
      kinNext.addEventListener("click", function () {
        state.kinPage++;
        openKinship(state.kinId);
      });
    }

    // 星图：自动 / 属 / 科 切换
    var starModes = $("#starModes");
    if (starModes) {
      starModes.addEventListener("click", function (e) {
        var b = e.target.closest("[data-kmode]");
        if (!b) return;
        var m = b.getAttribute("data-kmode");
        if (m === state.kinMode) return;
        state.kinMode = m;
        state.kinPage = 1;
        var btns = this.querySelectorAll("button");
        for (var i = 0; i < btns.length; i++) {
          btns[i].classList.toggle("on", btns[i].getAttribute("data-kmode") === m);
        }
        if (state.kinId) openKinship(state.kinId);
      });
    }

    var starFull = $("#starFull");
    if (starFull) {
      starFull.addEventListener("click", function () {
        var wrap = $("#starWrap");
        wrap.classList.toggle("full");
        starFull.textContent = wrap.classList.contains("full") ? "⤢" : "⛶";
        starFull.title = wrap.classList.contains("full") ? "还原" : "全屏";
        setTimeout(function () { Kin.resize(); }, 40);
      });
    }

    window.addEventListener("resize", function () {
      if (Kin.isRunning()) Kin.resize();
    });

    // 实时翻译开关
    var trToggle = $("#trToggle");
    if (trToggle) {
      trToggle.checked = state.translate;
      trToggle.addEventListener("change", function () {
        state.translate = this.checked;
        syncZh2en();
        rerenderAll();
      });
    }

    // 「中→英」开关：中文输入先翻成英文再检索
    var zhBtn = $("#zh2en");
    function syncZh2en() {
      if (!zhBtn) return;
      zhBtn.classList.toggle("on", !!state.zh2en);
      // 翻译没开就没有翻译能力，按钮置灰
      zhBtn.disabled = !state.translate;
      zhBtn.title = state.translate
        ? (state.zh2en
            ? "已开启：输入中文会先翻成英文再检索"
            : "已关闭：中文按原文检索")
        : "需要先开启实时翻译";
    }
    if (zhBtn) {
      try {
        var saved = localStorage.getItem("col_zh2en");
        if (saved === "0") state.zh2en = false;
        if (saved === "1") state.zh2en = true;
      } catch (e) {}
      syncZh2en();
      zhBtn.addEventListener("click", function () {
        if (!state.translate) {
          setHint("请先打开顶部的「实时翻译」开关。", true);
          return;
        }
        state.zh2en = !state.zh2en;
        try { localStorage.setItem("col_zh2en", state.zh2en ? "1" : "0"); } catch (e) {}
        syncZh2en();
        setHint(state.zh2en
          ? "中文输入会先翻成英文再检索。"
          : "中文按原文检索（不翻译）。");
      });
    }

    // 翻译模型选择
    var trProv = $("#trProvider");
    if (trProv) {
      trProv.value = state.trProvider;
      trProv.addEventListener("change", function () {
        state.trProvider = this.value;
        try {
          localStorage.setItem("col_tr_provider", this.value);
        } catch (e) {}
        rerenderAll();
      });
    }

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        closePicker();
      }
    });
  }

  /* ============================================================
     近亲查看：三维星图（内置在主区，可全屏）
     ============================================================ */
  var Kin = (function () {
    var cv = null, ctx = null;
    var W = 0, H = 0, DPR = 1;
    var nodes = [], edges = [];
    var currentData = null;
    var selectedIdx = -1;
    var yaw = 0.55, pitch = -0.30, zoom = 1;
    var R = 300, FOCAL = 1500;
    var proj = [];
    var t0 = 0;
    var raf = 0, running = false, bound = false;
    var dragging = false, moved = 0, lastX = 0, lastY = 0;
    var vYaw = 0, vPitch = 0, lastMoveT = 0;
    var DAMPING = 0.945, MAX_SPIN = 0.42, MIN_SPIN = 0.0008;

    // 自动旋转：关 / 慢 / 中 / 快
    var spinLevel = 0;
    var SPIN_SPEED = [0, 0.0011, 0.0030, 0.0072];
    var SPIN_LABEL = ["关", "慢", "中", "快"];

    // 点击涟漪
    var clickAt = 0, clickIdx = -1;

    var GOLDEN = Math.PI * (3 - Math.sqrt(5));

    function rnd(i, s) {
      var x = Math.sin(i * 127.1 + s * 311.7) * 43758.5453;
      return x - Math.floor(x);
    }
    function fibDir(i, n) {
      var y = 1 - (i / Math.max(1, n - 1)) * 2;
      var r = Math.sqrt(Math.max(0, 1 - y * y));
      var th = GOLDEN * i;
      return { x: Math.cos(th) * r, y: y, z: Math.sin(th) * r };
    }
    function beltDir(i, n) {
      var y = (1 - (i / Math.max(1, n - 1)) * 2) * 0.60;
      var r = Math.sqrt(Math.max(0, 1 - y * y));
      var th = GOLDEN * i;
      return { x: Math.cos(th) * r, y: y, z: Math.sin(th) * r };
    }
    // 平面圆：科模式下的属铺满整个可视圆（黄金角均匀，内疏外密）
    function hemiDir(i, n) {
      var a = GOLDEN * i;
      var rr = 0.52 + 0.46 * Math.sqrt((i + 0.5) / Math.max(1, n));
      return {
        x: Math.cos(a) * rr,
        y: Math.sin(a) * rr,
        z: 0
      };
    }
    function cross(a, b) {
      return { x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x };
    }
    function norm(v) {
      var l = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z) || 1;
      return { x: v.x / l, y: v.y / l, z: v.z / l };
    }
    function perpOf(d) {
      var ref = Math.abs(d.y) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
      return norm(cross(d, ref));
    }
    function coneDir(dir, maxAngle, count, k) {
      var u = perpOf(dir), v = cross(dir, u);
      var t = (k + 0.5) / Math.max(1, count);
      var a = maxAngle * Math.sqrt(t);
      var phi = GOLDEN * k;
      var sinA = Math.sin(a), cosA = Math.cos(a);
      var cp = Math.cos(phi), sp = Math.sin(phi);
      return norm({
        x: dir.x * cosA + (u.x * cp + v.x * sp) * sinA,
        y: dir.y * cosA + (u.y * cp + v.y * sp) * sinA,
        z: dir.z * cosA + (u.z * cp + v.z * sp) * sinA
      });
    }

    // 种只显示种加词（属名已在中心），大幅缩短标签
    function shortLabel(s, isSpecies) {
      if (!s) return "";
      var t = String(s).trim();
      if (isSpecies) {
        var parts = t.split(/\s+/);
        if (parts.length > 1) t = parts[parts.length - 1];
      }
      return t.length > 14 ? t.slice(0, 13) + "…" : t;
    }

    /* ---- 数据 → 节点/边 ---- */
    // 简单松弛：重叠的节点沿连线方向互相推开，并把半径限制在球壳内
    function relaxNodes(list, startIdx, minDist, rounds, maxR) {
      var min2 = minDist * minDist;
      for (var r = 0; r < rounds; r++) {
        var moved = false;
        for (var i = startIdx; i < list.length; i++) {
          var a = list[i];
          for (var j = i + 1; j < list.length; j++) {
            var b = list[j];
            var dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
            var d2 = dx * dx + dy * dy + dz * dz;
            if (d2 >= min2 || d2 < 1e-6) continue;
            var d = Math.sqrt(d2);
            var push = (minDist - d) / d * 0.52;
            a.x -= dx * push; a.y -= dy * push; a.z -= dz * push;
            b.x += dx * push; b.y += dy * push; b.z += dz * push;
            moved = true;
          }
        }
        // 收敛到外壳，避免推得太远飞出画布
        for (var q = startIdx; q < list.length; q++) {
          var n = list[q];
          var rr = Math.sqrt(n.x * n.x + n.y * n.y + n.z * n.z);
          if (rr > maxR) {
            var k = maxR / rr;
            n.x *= k; n.y *= k; n.z *= k;
          }
        }
        if (!moved) break;
      }
    }

    function build(data) {
      nodes.length = 0;
      edges.length = 0;
      if (!W || !H) return;

      R = Math.max(140, Math.min(400, Math.min(W, H) * 0.355));

      nodes.push({
        id: data.center.id, label: data.center.name,
        depth: 0, parent: -1, kind: data.center.rank,
        x: 0, y: 0, z: 0
      });

      if (data.mode === "genus") {
        var g0 = data.groups[0];
        var n = g0.items.length;
        for (var i = 0; i < n; i++) {
          var dir = fibDir(i, n);
          var dist = R * (0.86 + 0.30 * rnd(i, 1));
          nodes.push({
            id: g0.items[i].id, label: g0.items[i].name,
            depth: 1, parent: 0, kind: "species",
            x: dir.x * dist, y: dir.y * dist, z: dir.z * dist,
            selected: g0.items[i].id === data.selected, dir: dir
          });
          edges.push([0, nodes.length - 1]);
        }
      } else {
        var groups = data.groups;
        var m = groups.length;
        var R1 = R * 0.74, R2 = R * 0.27;
        var sep = Math.min(Math.PI * 0.62, 3.7 / Math.sqrt(Math.max(1, m)));
        // 每个属的种可以散布到 180° 锥角（半角 90°）
        var cone = Math.min(Math.PI * 0.5, sep * 2.0);

        for (var gi = 0; gi < m; gi++) {
          var gd = hemiDir(gi, m);
          var gdist = R1 * (0.84 + 0.32 * rnd(gi, 11));
          var gIdx = nodes.length;
          nodes.push({
            id: groups[gi].id, label: groups[gi].name,
            depth: 1, parent: 0, kind: "genus",
            x: gd.x * gdist, y: gd.y * gdist, z: gd.z * gdist, dir: gd
          });
          edges.push([0, gIdx]);

          var items = groups[gi].items;
          var c = items.length;
          for (var si = 0; si < c; si++) {
            var sd = coneDir(gd, cone, c, si);
            var sdist = R2 * (0.78 + 0.44 * rnd(gi * 131 + si, 13));
            nodes.push({
              id: items[si].id, label: items[si].name,
              depth: 2, parent: gIdx, kind: "species",
              x: gd.x * gdist + sd.x * sdist,
              y: gd.y * gdist + sd.y * sdist,
              z: gd.z * gdist + sd.z * sdist,
              selected: items[si].id === data.selected, dir: sd
            });
            edges.push([gIdx, nodes.length - 1]);
          }
        }

        // 节点太挤：互相推开，直到满足最小间距（实在放不下才靠分页）
        // relaxNodes(nodes, 1, Math.max(24, R * 0.13), 14, R * 1.32);
        relaxNodes(nodes, 1, Math.max(18, R * 0.07), 6, R * 1.20);
      }

      selectedIdx = -1;
      for (var k = 0; k < nodes.length; k++) {
        if (nodes[k].selected) { selectedIdx = k; break; }
      }
    }

    function resize() {
      if (!cv) return;
      var w = cv.clientWidth, h = cv.clientHeight;
      if (!w || !h) return;
      DPR = Math.min(window.devicePixelRatio || 1, 2);
      W = w; H = h;
      cv.width = Math.round(w * DPR);
      cv.height = Math.round(h * DPR);
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      if (currentData) build(currentData);
    }

    function project(n) {
      var cy = Math.cos(yaw), sy = Math.sin(yaw);
      var x1 = n.x * cy - n.z * sy;
      var z1 = n.x * sy + n.z * cy;
      var cp = Math.cos(pitch), sp = Math.sin(pitch);
      var y1 = n.y * cp - z1 * sp;
      var z2 = n.y * sp + z1 * cp;
      var s = (FOCAL / (FOCAL + z2)) * zoom;
      return { x: W / 2 + x1 * s, y: H / 2 + y1 * s, z: z2, s: s };
    }

    function depth(z) {
      var t = 1 - (z + R) / (2 * R);
      return Math.max(0, Math.min(1, t));
    }

    function glowDot(x, y, r, coreColor, glowColor, glowR) {
      if (glowR > 0) {
        var g = ctx.createRadialGradient(x, y, 0, x, y, glowR);
        g.addColorStop(0, glowColor);
        g.addColorStop(0.45, glowColor.replace(/[\d.]+\)$/, "0.18)"));
        g.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(x, y, glowR, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = coreColor;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }

    function draw(now) {
      if (!W || !H) return;

      ctx.fillStyle = "#020604";
      ctx.fillRect(0, 0, W, H);
      var bg = ctx.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, Math.max(W, H) * 0.62);
      bg.addColorStop(0, "rgba(22, 96, 56, 0.26)");
      bg.addColorStop(0.55, "rgba(10, 48, 28, 0.12)");
      bg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, W, H);

      proj.length = 0;
      for (var i = 0; i < nodes.length; i++) proj.push(project(nodes[i]));
      if (!proj.length) return;
      var pc = proj[0];

      // 边
      for (var e = 0; e < edges.length; e++) {
        var a = edges[e][0], b = edges[e][1];
        var pa = proj[a], pb = proj[b];
        var nd = nodes[b];
        var dz = depth((pa.z + pb.z) / 2);
        var isSel = (b === selectedIdx);

        var base = nd.depth === 1 ? 0.17 : 0.11;
        var alpha = base + dz * 0.30;
        if (isSel) alpha = 0.58 + dz * 0.32;

        var vx = pb.x - pa.x, vy = pb.y - pa.y;
        var vlen = Math.sqrt(vx * vx + vy * vy) || 1;
        var cutS = (a === 0 ? 15 * pa.s + 3 : 5 * pa.s + 1);
        var cut = Math.min(cutS, vlen * 0.34);

        ctx.strokeStyle = isSel
          ? "rgba(185, 255, 215, " + alpha + ")"
          : "rgba(96, 220, 150, " + alpha + ")";
        ctx.lineWidth = isSel ? 1.7 : (0.6 + dz * 0.85);
        ctx.beginPath();
        ctx.moveTo(pa.x + vx / vlen * cut, pa.y + vy / vlen * cut);
        ctx.lineTo(pb.x, pb.y);
        ctx.stroke();
      }

      // 点
      var order = [];
      for (var o = 1; o < nodes.length; o++) order.push(o);
      order.sort(function (x1, x2) { return proj[x2].z - proj[x1].z; });

      var isFamily = currentData && currentData.mode === "family";

      for (var oi = 0; oi < order.length; oi++) {
        var idx = order[oi];
        var nd2 = nodes[idx];
        var q = proj[idx];
        var d = depth(q.z);
        var isSelected = (idx === selectedIdx);

        if (isSelected) {
          // 点击涟漪
          if (clickIdx === idx && (now - clickAt) < 480) {
            var rt = (now - clickAt) / 480;
            ctx.strokeStyle = "rgba(210, 255, 232, " + (0.75 * (1 - rt)) + ")";
            ctx.lineWidth = 2.2 * (1 - rt) + 0.6;
            ctx.beginPath();
            ctx.arc(q.x, q.y, 8 * q.s + 5 + rt * 52, 0, Math.PI * 2);
            ctx.stroke();
          }

          var pulse = 0.5 + 0.5 * Math.sin((now - t0) / 420);
          ctx.strokeStyle = "rgba(200, 255, 225, " + (0.30 + 0.35 * pulse) + ")";
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(q.x, q.y, 8 * q.s + 4 + pulse * 5, 0, Math.PI * 2);
          ctx.stroke();
          glowDot(q.x, q.y, 2.4 * q.s + 1.2,
            "rgba(240, 255, 248, 1)", "rgba(140, 255, 195, 0.85)", 17 * q.s + 6);
          continue;
        }

        if (nd2.depth === 1 && isFamily) {
          var ga = 0.55 + d * 0.45;
          glowDot(q.x, q.y, (3.4 + d * 1.6) * q.s,
            "rgba(" + Math.round(120 + 70 * d) + "," + Math.round(235 + 20 * d) + "," +
            Math.round(165 + 40 * d) + "," + ga + ")",
            "rgba(80, 235, 155, " + (0.14 + d * 0.18) + ")",
            Math.max(6, (3.4 + d * 1.6) * q.s * 3.4));
        } else {
          var sa = 0.32 + d * 0.62;
          var rad = (2.0 + d * 2.1) * q.s;
          glowDot(q.x, q.y, Math.max(1.0, rad),
            "rgba(" + Math.round(70 + 80 * d) + "," + Math.round(205 + 45 * d) + "," +
            Math.round(128 + 50 * d) + "," + sa + ")",
            "rgba(60, 220, 140, " + (0.08 + d * 0.13) + ")",
            Math.max(3.5, rad * 3.0));
        }
      }

      // 中心
      var pulse2 = 0.5 + 0.5 * Math.sin((now - t0) / 900);
      glowDot(pc.x, pc.y, 7.5 * pc.s + 2,
        "rgba(255,255,255,1)", "rgba(170,255,210,0.9)", 46 * pc.s + 10 + pulse2 * 8);
      ctx.strokeStyle = "rgba(210, 255, 230, " + (0.35 + 0.25 * pulse2) + ")";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(pc.x, pc.y, 13 * pc.s + 3, 0, Math.PI * 2);
      ctx.stroke();

      // 标签（近处优先，重叠淡化）
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineJoin = "round";

      var labOrder = [];
      for (var li = 1; li < nodes.length; li++) labOrder.push(li);
      labOrder.sort(function (a2, b2) { return proj[a2].z - proj[b2].z; });

      var placed = [];
      for (var lj = 0; lj < labOrder.length; lj++) {
        var ti = labOrder[lj];
        var tn = nodes[ti];
        var tq = proj[ti];
        var td = depth(tq.z);
        var tsel = (ti === selectedIdx);
        var isGenus = (tn.depth === 1 && isFamily);

        var la = tsel ? 1 : (0.16 + td * 0.74);
        var fs = tsel ? 12 : (isGenus ? 11 : (td > 0.62 ? 10 : 9));
        var label = shortLabel(tn.label, tn.kind === "species");
        ctx.font = (tsel || isGenus ? "700 " : "500 ") + fs +
          "px ui-monospace, Consolas, monospace";

        var tx = tq.x;
        var ty = tq.y - (tsel ? 16 : 11) * tq.s;

        var tw = fs * label.length * 0.64 + 3;
        var th = fs * 1.35;
        var rx = tx - tw / 2, ry = ty - th / 2;
        var hit = false;
        for (var pi = 0; pi < placed.length; pi++) {
          var pr = placed[pi];
          if (rx < pr[0] + pr[2] && rx + tw > pr[0] &&
              ry < pr[1] + pr[3] && ry + th > pr[1]) { hit = true; break; }
        }
        if (!hit) placed.push([rx, ry, tw, th]);
        // 被遮挡的标签直接不画（选中的除外）
        if (hit && !tsel) continue;

        ctx.lineWidth = 3.2;
        ctx.strokeStyle = "rgba(2, 10, 6, 0.82)";
        ctx.strokeText(label, tx, ty);

        ctx.fillStyle = tsel
          ? "rgba(240, 255, 246, " + la + ")"
          : (isGenus ? "rgba(175, 255, 210, " + (0.35 + td * 0.6) + ")"
                     : "rgba(126, 238, 174, " + la + ")");
        ctx.fillText(label, tx, ty);
      }

      // 根标签
      var cy0 = pc.y + 38 * pc.s + 4;
      var bgGrad = ctx.createRadialGradient(pc.x, cy0 + 6, 2, pc.x, cy0 + 6, 38);
      bgGrad.addColorStop(0, "rgba(2, 12, 7, 0.80)");
      bgGrad.addColorStop(0.6, "rgba(2, 12, 7, 0.45)");
      bgGrad.addColorStop(1, "rgba(2, 12, 7, 0)");
      ctx.fillStyle = bgGrad;
      ctx.beginPath();
      ctx.arc(pc.x, cy0 + 6, 38, 0, Math.PI * 2);
      ctx.fill();

      ctx.font = "700 17px ui-monospace, Consolas, monospace";
      ctx.lineWidth = 4;
      ctx.strokeStyle = "rgba(2, 10, 6, 0.9)";
      ctx.strokeText(nodes[0].label, pc.x, cy0);
      ctx.fillStyle = "rgba(255,255,255,0.97)";
      ctx.shadowColor = "rgba(120,255,180,0.75)";
      ctx.shadowBlur = 12;
      ctx.fillText(nodes[0].label, pc.x, cy0);
      ctx.shadowBlur = 0;

      ctx.font = "500 11px -apple-system, sans-serif";
      ctx.fillStyle = "rgba(150, 240, 185, 0.66)";
      ctx.fillText(nodes[0].kind === "family" ? "科" : "属", pc.x, cy0 + 18);
    }

    function loop(now) {
      if (!running) return;
      if (!dragging) {
        if (spinLevel > 0) yaw += SPIN_SPEED[spinLevel];
        if (Math.abs(vYaw) >= MIN_SPIN || Math.abs(vPitch) >= MIN_SPIN) {
          yaw += vYaw; pitch += vPitch;
          vYaw *= DAMPING; vPitch *= DAMPING;
          var lim = Math.PI / 2 - 0.08;
          if (pitch > lim) { pitch = lim; vPitch = 0; }
          if (pitch < -lim) { pitch = -lim; vPitch = 0; }
        } else { vYaw = 0; vPitch = 0; }
      }
      draw(now);
      raf = requestAnimationFrame(loop);
    }

    function hitTest(mx, my) {
      var best = -1, bestD = 18;
      for (var i = 1; i < nodes.length; i++) {
        var p = proj[i];
        var dx = p.x - mx, dy = p.y - my;
        var dd = Math.sqrt(dx * dx + dy * dy);
        if (dd < bestD) { bestD = dd; best = i; }
      }
      if (best > 0) {
        for (var k = 0; k < nodes.length; k++) nodes[k].selected = false;
        nodes[best].selected = true;
        selectedIdx = best;
        clickAt = performance.now();
        clickIdx = best;
        if (currentData) currentData.selected = nodes[best].id;
        var el = document.getElementById("kinSel");
        if (el) el.textContent = nodes[best].label;
      }
    }

    function bindEvents() {
      // 双指缩放用的状态
      var pinchDist = 0;
      function touchDistance(t) {
        var dx = t[0].clientX - t[1].clientX;
        var dy = t[0].clientY - t[1].clientY;
        return Math.sqrt(dx * dx + dy * dy);
      }

      cv.addEventListener("touchstart", function (e) {
        if (e.touches.length >= 2) {
          pinchDist = touchDistance(e.touches);
          dragging = false;
          vYaw = 0; vPitch = 0;
          cv.classList.remove("dragging");
        }
      }, { passive: true });

      cv.addEventListener("touchmove", function (e) {
        if (e.touches.length >= 2) {
          e.preventDefault();
          var d = touchDistance(e.touches);
          if (pinchDist > 0 && d > 0) {
            zoom *= d / pinchDist;
            zoom = Math.max(0.45, Math.min(2.6, zoom));
          }
          pinchDist = d;
        }
      }, { passive: false });

      cv.addEventListener("touchend", function (e) {
        if (e.touches.length < 2) pinchDist = 0;
      }, { passive: true });

      cv.addEventListener("pointerdown", function (e) {
        if (pinchDist > 0) return;
        dragging = true; moved = 0;
        lastX = e.clientX; lastY = e.clientY;
        vYaw = 0; vPitch = 0;
        lastMoveT = performance.now();
        cv.classList.add("dragging");
        try { cv.setPointerCapture(e.pointerId); } catch (err) {}
      });

      cv.addEventListener("pointermove", function (e) {
        if (!dragging || pinchDist > 0) return;
        var dx = e.clientX - lastX, dy = e.clientY - lastY;
        lastX = e.clientX; lastY = e.clientY;
        moved += Math.abs(dx) + Math.abs(dy);

        var now = performance.now();
        var dt = Math.max(8, now - lastMoveT);
        lastMoveT = now;

        var dYaw = dx * 0.0075, dPitch = dy * 0.0055;
        yaw += dYaw; pitch += dPitch;
        vYaw = dYaw / dt * 16;
        vPitch = dPitch / dt * 16;

        var lim = Math.PI / 2 - 0.08;
        if (pitch > lim) { pitch = lim; vPitch = 0; }
        if (pitch < -lim) { pitch = -lim; vPitch = 0; }
      });

      function endDrag(e) {
        if (!dragging) return;
        dragging = false;
        cv.classList.remove("dragging");
        if (moved < 5) {
          vYaw = 0; vPitch = 0;
          hitTest(e.clientX, e.clientY);
        } else {
          vYaw = Math.max(-MAX_SPIN, Math.min(MAX_SPIN, vYaw));
          vPitch = Math.max(-MAX_SPIN, Math.min(MAX_SPIN, vPitch));
        }
      }
      cv.addEventListener("pointerup", endDrag);
      cv.addEventListener("pointercancel", function () {
        dragging = false;
        cv.classList.remove("dragging");
      });

      cv.addEventListener("wheel", function (e) {
        e.preventDefault();
        zoom *= (e.deltaY < 0 ? 1.08 : 0.925);
        zoom = Math.max(0.45, Math.min(2.6, zoom));
      }, { passive: false });
    }

    return {
      mount: function (el, data) {
        cv = el;
        ctx = cv.getContext("2d");
        currentData = data;
        if (!bound) { bindEvents(); bound = true; }
        resize();
        requestAnimationFrame(function () { resize(); });
        if (!running) {
          running = true;
          t0 = performance.now();
          raf = requestAnimationFrame(loop);
        }
      },
      unmount: function () {
        running = false;
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        currentData = null;
        nodes.length = 0;
        edges.length = 0;
        proj.length = 0;
      },
      resize: function () {
        resize();
        requestAnimationFrame(function () { resize(); });
      },
      cycleSpin: function () {
        spinLevel = (spinLevel + 1) % 4;
        return spinLevel;
      },
      setSpin: function (lv) {
        spinLevel = Math.max(0, Math.min(3, lv | 0));
        return spinLevel;
      },
      spinLabel: function () { return SPIN_LABEL[spinLevel]; },
      getSpin: function () { return spinLevel; },
      isRunning: function () { return running; }
    };
  })();

  function updateKinPager(page, pages) {
    var pager = $("#starPager");
    if (!pager) return;
    var info = $("#kinPageInfo");
    var prev = $("#kinPrev");
    var next = $("#kinNext");
    var multi = pages && pages > 1;
    pager.classList.toggle("hidden", !multi);
    if (info) info.textContent = (page || 1) + "/" + (pages || 1);
    if (prev) prev.disabled = !multi || page <= 1;
    if (next) next.disabled = !multi || page >= pages;
  }

  function openKinship(nodeId, page) {
    var wrap = $("#starWrap");
    if (!wrap) return;

    // 换了一个节点才重置页码
    if (state.kinId !== nodeId) state.kinPage = 1;
    if (page) state.kinPage = page;
    state.kinId = nodeId;

    // 小屏：详情是底部固定抽屉，会盖住星图，先收起来（用 matchMedia 跟 CSS 保持一致）
    var detPane = document.querySelector("#detail");
    if (detPane) {
      var narrow = false;
      try {
        narrow = window.matchMedia("(max-width: 900px)").matches;
      } catch (e) {
        narrow = window.innerWidth <= 900;
      }
      if (narrow) {
        detPane.classList.add("hidden");
        detPane.dataset.reopen = "1";
        var lay = document.querySelector(".layout");
        if (lay) lay.classList.add("no-detail");
      }
    }

    // 同步"自动/属/科"按钮高亮
    var kmBtns = document.querySelectorAll("#starModes button");
    for (var ki = 0; ki < kmBtns.length; ki++) {
      kmBtns[ki].classList.toggle("on",
        kmBtns[ki].getAttribute("data-kmode") === state.kinMode);
    }
    wrap.classList.remove("hidden");
    $("#list").classList.add("hidden");
    $("#moreWrap").classList.add("hidden");
    $("#empty").classList.add("hidden");
    $("#starSub").textContent = "加载中…";

    var q = { id: nodeId };
    if (state.kinMode && state.kinMode !== "auto") q.mode = state.kinMode;
    if (state.kinPage > 1) q.page = state.kinPage;

    jget("/api/kinship", q).then(function (data) {
      var shown = 0;
      for (var i = 0; i < data.groups.length; i++) shown += data.groups[i].items.length;

      // 后端会把页码钳制到有效范围，这里同步
      state.kinPage = data.page || 1;
      updateKinPager(data.page, data.pages);

      var sub;
      if (data.mode === "family") {
        var gn = data.groups.length;
        var tg = data.total_groups || gn;
        if (data.truncated) {
          sub = "科 " + data.center.name + " · 显示 " + gn + "/" + tg +
            " 属 · " + shown + "/" + data.total + " 种";
        } else {
          sub = "科 " + data.center.name + " · " + gn + " 个属 · " + data.total + " 个种";
        }
      } else {
        sub = "属 " + data.center.name + " · " + data.total + " 个种";
        if (data.truncated) sub += "（显示 " + shown + " 个）";
      }
      $("#starSub").textContent = sub;

      // 星图里的名字：已翻译的直接用，没翻的现场翻
      var names = [{ name: data.center.name, rank: data.center.rank }];
      for (var gi = 0; gi < data.groups.length; gi++) {
        names.push({ name: data.groups[gi].name, rank: "genus" });
        for (var si = 0; si < data.groups[gi].items.length; si++) {
          names.push({ name: data.groups[gi].items[si].name, rank: "species" });
        }
      }

      // 不等翻译：先用现有名字（缓存命中的已经是中文）立即渲染
      function mountView() {
        var view = {
          mode: data.mode,
          center: {
            id: data.center.id,
            name: trName(data.center.name),
            rank: data.center.rank
          },
          selected: data.selected,
          groups: []
        };
        for (var g = 0; g < data.groups.length; g++) {
          var src = data.groups[g];
          var items = [];
          for (var k = 0; k < src.items.length; k++) {
            items.push({ id: src.items[k].id, name: trName(src.items[k].name) });
          }
          view.groups.push({ id: src.id, name: trName(src.name), items: items });
        }
        Kin.mount($("#starCanvas"), view);
      }

      mountView();

      // ?spin=1..3 预设自动旋转档位（慢/中/快）
      try {
        var qp = new URLSearchParams(location.search);
        if (qp.has("spin")) {
          var lv = Kin.setSpin(parseInt(qp.get("spin"), 10) || 0);
          var sb = $("#starSpin");
          if (sb) {
            sb.title = "自动旋转：" + Kin.spinLabel();
            sb.classList.toggle("active", lv > 0);
          }
        }
      } catch (e) {}

      // 后台补齐翻译，回来再原地刷新一次名字（角度、缩放都保留）
      if (state.translate) {
        translateAll(names, function () {
          $("#starSub").textContent = sub + " · 翻译中…";
        }).then(function () {
          $("#starSub").textContent = sub;   // 翻译结束，去掉"翻译中…"
          mountView();
        });
      }
    }).catch(function (e) {
      $("#starSub").textContent = "加载失败：" + (e.message || e);
    });
  }

  function closeKinship() {
    Kin.unmount();
    state.kinId = null;
    state.kinMode = "auto";      // 下次打开恢复默认
    state.kinPage = 1;

    // 小屏：把之前收起的详情抽屉放回来
    var detPane = document.querySelector(".detail");
    if (detPane && detPane.dataset.reopen === "1") {
      detPane.classList.remove("hidden");
      delete detPane.dataset.reopen;
    }

    var wrap = $("#starWrap");
    if (wrap) {
      wrap.classList.add("hidden");
      wrap.classList.remove("full");
    }
    var list = $("#list");
    if (list) list.classList.remove("hidden");
    if (state.hasMore) {
      var mw = $("#moreWrap");
      if (mw) mw.classList.remove("hidden");
    }
  }

  function rerenderAll() {
    if (state.mode === "search" && state.q) {
      loadSearch(state.q, 1, false);
    } else if (state.path.length) {
      loadChildren(state.path[state.path.length - 1].id, 1, false);
    } else {
      loadRootList();
    }
    renderCrumbs();

    if (state.kinId) {
      openKinship(state.kinId);
    } else if (state.detailId) {
      openDetail(state.detailId);
    }
  }

  /* ---------------- 启动 ---------------- */

  function parseHash() {
    var h = {};
    var s = location.hash.replace(/^#/, "");
    if (!s) return h;
    s.split("&").forEach(function (kv) {
      if (!kv) return;
      var i = kv.indexOf("=");
      if (i > 0) {
        try { h[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1)); }
        catch (e) { h[kv.slice(0, i)] = kv.slice(i + 1); }
      }
    });
    return h;
  }

  function applyHash() {
    var h = parseHash();
    if (!h.k || !state.meta) return;
    var k = (state.meta.kingdoms || []).filter(function (x) {
      return String(x.id) === String(h.k);
    })[0];
    if (!k) return;

    selectKingdom(k.id, k.name, k.count).then(function () {
      if (h.q) return doSearch(h.q);
      if (h.id) {
        openDetail(Number(h.id), !!h.ai);
        if (h.kin) {
          setTimeout(function () {
            openKinship(Number(h.id), Number(h.kpage) || 0);
          }, 500);
        }
      }
      return null;
    });
  }

  function boot() {
    // 需求：每次进入默认关闭翻译（不记忆上次状态）
    state.translate = false;
    try {
      var pv = localStorage.getItem("col_tr_provider");
      if (pv === "amd" || pv === "deepseek") state.trProvider = pv;
    } catch (e) {}

    // 便于测试 / 分享：?tr=1 强制开启翻译，?trp=amd|deepseek 指定模型
    try {
      var qs = new URLSearchParams(location.search);
      if (qs.has("tr")) state.translate = true;
      if (qs.get("trp") === "amd" || qs.get("trp") === "deepseek") {
        state.trProvider = qs.get("trp");
      }
    } catch (e) {}

    bind();
    closeDetail();
    jget("/api/meta")
      .then(function (meta) {
        state.meta = meta;
        var ks = meta.kingdoms || [];
        $("#stats").textContent = ks.length + " 个界 · " +
          (meta.total || 0).toLocaleString() + " 个分类节点";
        $("#builtAt").textContent = meta.built_at ? "索引构建于 " + meta.built_at : "";

        setHint("请先选择一个界，再进行层级浏览或搜索。");
        loadRootList();
        applyHash();
      })
      .catch(function (e) {
        $("#stats").textContent = "服务未就绪";
        $("#empty").classList.remove("hidden");
        $("#empty").textContent = "无法连接后端：" + (e.message || e) +
          "（若提示索引未构建，请先运行 build_index.py）";
        setHint("后端不可用：" + (e.message || e), true);
      })
      .then(function () {
        document.body.classList.add("ready");
        showIntro();
        showNewUrlNotice();
        initGuestbook();
      });
  }

  /* ---------------- 新网址提示（可永久关闭） ---------------- */
  function showNewUrlNotice() {
    var mask = $("#newurlMask"), ok = $("#newurlOk"), never = $("#newurlNever");
    if (!mask || !ok) return;
    try {
      if (new URLSearchParams(location.search).has("nonotice")) return;
    } catch (e) {}
    try {
      if (localStorage.getItem("col_newurl_off") === "1") return;
    } catch (e) { return; }
    // 首次引导还在显示时，等它关掉再弹
    function tryShow() {
      var intro = document.getElementById("introMask");
      var busy = intro && !intro.classList.contains("hidden") && !intro.classList.contains("off");
      if (busy) { setTimeout(tryShow, 800); return; }
      mask.hidden = false;
    }
    setTimeout(tryShow, 900);

    function close() {
      if (never && never.checked) {
        try { localStorage.setItem("col_newurl_off", "1"); } catch (e) {}
      }
      mask.hidden = true;
    }
    ok.addEventListener("click", close);
    mask.addEventListener("click", function (e) { if (e.target === mask) close(); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && !mask.hidden) close();
    });
  }

  /* ---------------- 首次引导 ---------------- */
  function showIntro() {
    var done = false;
    try {
      done = localStorage.getItem("col_intro_done") === "1";
    } catch (e) {}
    if (done || location.hash) return;
    try {
      if (new URLSearchParams(location.search).has("skipintro")) return;
    } catch (e) {}

    var pages = [
      {
        icon: "🌿",
        title: "欢迎来到 Catalogue of Life",
        text: "这里收录了约 850 万条分类记录、660 万个分类单元，覆盖动物、植物、真菌、原生生物与病毒。逐级展开，或直接搜索，都能找到你想了解的物种。"
      },
      {
        icon: "🔍",
        title: "先选界，再查询",
        text: "点击任意一个界开始浏览：界 → 门 → 纲 → 目 → 科 → 属 → 种。也可以用搜索框查找学名、英文名或中文名——为了结果准确，搜索前需要先选定一个界。"
      },
      {
        icon: "✨",
        title: "三个进阶功能",
        text: "详情卡片里的「AI 介绍」用大模型生成物种简介；「近亲查看」把同属物种铺成三维星图；顶部「实时翻译」把拉丁学名翻成中文，界门纲目科属都会带上正确的阶元后缀。"
      }
    ];

    var idx = 0;
    var mask = document.createElement("div");
    mask.className = "intro-mask";
    mask.innerHTML =
      '<div class="intro-card">' +
      '<div class="intro-icon" id="introIcon"></div>' +
      "<h2 id=\"introTitle\"></h2>" +
      "<p id=\"introText\"></p>" +
      '<div class="intro-dots" id="introDots"></div>' +
      '<div class="intro-actions">' +
      '<button type="button" class="intro-skip" id="introSkip">跳过</button>' +
      '<button type="button" class="intro-next" id="introNext">下一步</button>' +
      "</div></div>";
    document.body.appendChild(mask);

    var icon = mask.querySelector("#introIcon");
    var title = mask.querySelector("#introTitle");
    var text = mask.querySelector("#introText");
    var dots = mask.querySelector("#introDots");
    var next = mask.querySelector("#introNext");
    var skip = mask.querySelector("#introSkip");

    function render() {
      icon.textContent = pages[idx].icon;
      title.textContent = pages[idx].title;
      text.textContent = pages[idx].text;
      dots.innerHTML = pages.map(function (_, i) {
        return '<span class="' + (i === idx ? "on" : "") + '"></span>';
      }).join("");
      next.textContent = idx === pages.length - 1 ? "开始使用" : "下一步";
    }

    function close() {
      try { localStorage.setItem("col_intro_done", "1"); } catch (e) {}
      mask.classList.add("out");
      setTimeout(function () {
        if (mask.parentNode) mask.parentNode.removeChild(mask);
      }, 340);
    }

    next.addEventListener("click", function () {
      if (idx < pages.length - 1) { idx++; render(); }
      else close();
    });
    skip.addEventListener("click", close);

    render();
    requestAnimationFrame(function () { mask.classList.add("in"); });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  /* ---------------- 留言板 ---------------- */
  function fmtAgo(ts) {
    if (!ts) return "";
    var d = Math.floor((Date.now() / 1000) - ts);
    if (d < 60) return "刚刚";
    if (d < 3600) return Math.floor(d / 60) + " 分钟前";
    if (d < 86400) return Math.floor(d / 3600) + " 小时前";
    return Math.floor(d / 86400) + " 天前";
  }

  function renderGuestbook(rows) {
    var box = $("#gbList");
    if (!box) return;
    if (!rows || !rows.length) {
      box.innerHTML = '<div class="gb-empty">还没有人留言，来当第一个吧。</div>';
      return;
    }
    box.innerHTML = rows.map(function (r) {
      return '<div class="gb-item"><div class="top"><span class="nm">' +
        esc(r.name || "匿名") + '</span><span class="tm">' +
        fmtAgo(r.time) + '</span></div><div class="tx">' +
        esc(r.text) + '</div></div>';
    }).join("");
  }

  function esc(t) {
    return String(t == null ? "" : t).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }

  function loadGuestbook() {
    if (!$("#gbList")) return;
    fetch("/api/guestbook", { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (d) { renderGuestbook(d.rows || []); })
      .catch(function () {
        var box = $("#gbList");
        if (box) box.innerHTML = '<div class="gb-empty">留言板暂时加载失败。</div>';
      });
  }

  function initGuestbook() {
    var form = $("#gbForm");
    if (!form) return;
    loadGuestbook();
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var name = ($("#gbName").value || "").trim();
      var text = ($("#gbText").value || "").trim();
      var tip = $("#gbTip");
      var btn = $("#gbSend");
      if (!text) {
        tip.textContent = "先写点什么吧";
        tip.className = "gb-tip err";
        return;
      }
      btn.disabled = true;
      tip.textContent = "发布中…";
      tip.className = "gb-tip";
      fetch("/api/guestbook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name, text: text })
      })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (!res.ok) throw new Error(res.d && res.d.error ? res.d.error : "发布失败");
          $("#gbText").value = "";
          tip.textContent = "已发布";
          tip.className = "gb-tip";
          loadGuestbook();
          setTimeout(function () { tip.textContent = ""; }, 2500);
        })
        .catch(function (err) {
          tip.textContent = err.message || "发布失败";
          tip.className = "gb-tip err";
        })
        .then(function () { btn.disabled = false; });
    });
  }

})();
