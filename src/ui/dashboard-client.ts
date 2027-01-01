/**
 * The dashboard's browser script. It is inlined into the page as is: no build step, so it must not
 * contain a backtick, a dollar-brace or a closing script tag. test/ui-pages.test.ts parses it.
 *
 * It reads its language, strings and first data from the #boot JSON block, then polls /api/fleet.
 * After drawing the desk it sends a "desk" event, which is all that play-client.ts needs.
 */
export const DASHBOARD_CLIENT = String.raw`
(function () {
  "use strict";

  var boot = JSON.parse(document.getElementById("boot").textContent);
  var T = boot.strings;
  var zh = boot.lang === "zh";
  var locale =
    (navigator.languages || []).find(function (l) { return l.toLowerCase().split("-")[0] === boot.lang; }) ||
    (zh ? "zh-CN" : "en");
  var POLL_MS = 5000;
  var RECENT = 50;

  var data = boot.initial || null;
  var loadedAt = data ? Date.now() : 0;
  var skew = data && data.now ? Date.now() - data.now : 0;
  var failing = false;
  var paused = false;
  var busy = false;
  var reloadQueued = false;
  var askedFor = "";
  var seenTo = Infinity;
  var fresh = [];
  var filter = readHash();

  /* ---------- small helpers ---------- */

  function $(id) { return document.getElementById(id); }
  function t(key, vars) {
    var s = T[key] || key;
    Object.keys(vars || {}).forEach(function (k) { s = s.split("{" + k + "}").join(vars[k]); });
    return s;
  }
  function count(key, n, vars) { return t(key + (n === 1 ? "_one" : "_other"), vars); }
  function setText(node, s) { if (node.textContent !== s) node.textContent = s; }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function add(parent) {
    for (var i = 1; i < arguments.length; i++) if (arguments[i]) parent.appendChild(arguments[i]);
    return parent;
  }
  function button(text, onClick, cls) {
    var b = el("button", cls || "btn", text);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  }
  function fact(dl, label, value, cls) {
    if (value === undefined || value === null || value === "") return;
    var box = el("div", cls || "");
    var dd = el("dd");
    if (typeof value === "string" || typeof value === "number") dd.textContent = String(value);
    else dd.appendChild(value);
    add(dl, add(box, el("dt", "", label), dd));
  }

  /* ---------- time ---------- */

  var rel = new Intl.RelativeTimeFormat(locale, { numeric: "always" });
  var relDay = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  var fmtMinute = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  var fmtSecond = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  var fmtDay = new Intl.DateTimeFormat(locale, { weekday: "long", month: "long", day: "numeric" });
  var fmtDateShort = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  var fmtFull = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" });

  /* Chinese copy puts a space between Chinese characters and digits; Intl does not. */
  function spaced(s) { return zh ? s.replace(/(\d)([一-鿿])/g, "$1 $2") : s; }
  function unit(n, name, digits) {
    return spaced(new Intl.NumberFormat(locale, { style: "unit", unit: name, unitDisplay: "short", maximumFractionDigits: digits || 0 }).format(n));
  }
  function ago(ms) {
    var s = Math.max(1, Math.round((Date.now() - skew - ms) / 1000));
    if (s < 60) return spaced(rel.format(-s, "second"));
    if (s < 3600) return spaced(rel.format(-Math.floor(s / 60), "minute"));
    if (s < 86400) return spaced(rel.format(-Math.floor(s / 3600), "hour"));
    return spaced(relDay.format(-Math.floor(s / 86400), "day"));
  }
  function took(ms) {
    if (typeof ms !== "number") return "";
    if (ms < 1000) return unit(Math.round(ms), "millisecond");
    if (ms < 60000) return unit(ms / 1000, "second", 1);
    if (ms < 3600000) return unit(ms / 60000, "minute", 1);
    return unit(ms / 3600000, "hour", 1);
  }
  function lasted(ms) {
    var m = Math.floor(ms / 60000);
    if (m < 1) return unit(Math.floor(ms / 1000), "second");
    if (m < 60) return unit(m, "minute");
    if (m < 1440) return unit(Math.floor(m / 60), "hour") + " " + unit(m % 60, "minute");
    return unit(Math.floor(m / 1440), "day") + " " + unit(Math.floor((m % 1440) / 60), "hour");
  }
  function dayId(d) { return d.getFullYear() + "-" + d.getMonth() + "-" + d.getDate(); }
  function dayName(d) {
    var now = new Date(Date.now() - skew);
    var before = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (dayId(d) === dayId(now)) return t("today");
    if (dayId(d) === dayId(before)) return t("yesterday");
    return fmtDay.format(d);
  }

  /* ---------- reading the hub's data ---------- */

  function nodes() { return (data && data.nodes) || []; }
  function nodeById(id) { return nodes().find(function (n) { return n.id === id; }); }
  /* Hubs that let machines register themselves say so; only they get the management controls. */
  function canManageNodes() { return Boolean(data && data.hub && data.hub.features && data.hub.features.dynamic_nodes); }
  function isPending(n) { return Boolean(n && n.status === "pending"); }
  function isDynamic(n) { return Boolean(n && n.source === "dynamic"); }
  function localId() {
    var local = nodes().find(function (n) { return n.type === "local"; });
    return local ? local.id : (data && data.hub && data.hub.default_node) || "";
  }

  var KINDS = [
    ["tablet", ["tablet", "ipad", "ipados", "pad"]],
    ["phone", ["phone", "mobile", "android", "ios"]],
    ["laptop", ["laptop", "notebook", "macbook"]],
    ["monitor", ["desktop", "workstation", "pc", "imac"]],
    ["server", ["server", "vps", "cloud", "nas", "hub"]],
    ["laptop", ["macos", "darwin"]],
    ["monitor", ["windows", "win32"]]
  ];
  function kindOf(n) {
    var words = (n.tags || []).map(function (s) { return String(s).toLowerCase(); });
    if (n.platform) words.push(String(n.platform).toLowerCase());
    var hit = KINDS.find(function (k) { return k[1].some(function (w) { return words.indexOf(w) !== -1; }); });
    return hit ? hit[0] : "server";
  }

  function shortClientId(id) {
    var s = String(id || "");
    if (s.length <= 14) return s;
    return s.slice(0, 10) + "…" + s.slice(-4);
  }
  function callerSummary(r) {
    if (r.authType === "oauth" || r.clientId) {
      var label = r.clientAlias || r.clientName || "";
      var sid = r.clientId ? shortClientId(r.clientId) : "";
      if (label && sid) return label + " (" + sid + ")";
      return label || sid;
    }
    if (r.authType === "static_token") return t("caller_static_token");
    if (r.authType === "ui_session") return r.clientName ? t("caller_ui_session") + " (" + r.clientName + ")" : t("caller_ui_session");
    return "";
  }
  function callerDetail(r) {
    if (r.authType === "oauth" || r.clientId) {
      var label = r.clientAlias || r.clientName || "";
      if (r.clientAlias && r.clientName && r.clientAlias !== r.clientName) {
        label = r.clientAlias + " (" + r.clientName + ")";
      }
      if (label && r.clientId) return label + " · " + r.clientId;
      return label || r.clientId || "";
    }
    return callerSummary(r);
  }

  /* One record of the activity list, in the shape the page needs. */
  function readEntries() {
    var seen = {};
    return ((data && data.audit) || []).map(function (e) {
      var args = e.args || {};
      var asked = e.node || args.node;
      var r = {
        at: new Date(e.ts),
        tool: e.tool || "",
        event: e.event || "",
        out: typeof e.out === "string" ? e.out : "",
        error: e.error ? String(e.error) : "",
        ms: e.duration_ms,
        cwd: args.cwd,
        session: args.session_id,
        authType: e.auth_type || "",
        clientId: e.client_id || "",
        clientName: e.client_name || "",
        clientAlias: e.client_alias || ""
      };
      if (r.tool) {
        r.machine = asked && (e.node || nodeById(asked)) ? asked : r.tool === "list_nodes" ? "" : localId();
        r.text = args.command || args.code || "";
        r.code = Boolean(args.code);
        if (!r.text) {
          var rest = Object.keys(args).filter(function (k) { return k !== "node" && args[k] !== null && args[k] !== ""; });
          r.text = r.tool + (rest.length ? " " + rest.map(function (k) { return typeof args[k] === "object" ? JSON.stringify(args[k]) : args[k]; }).join(" ") : "");
          r.plain = true;
        }
        r.bad = e.ok === false;
      } else {
        r.machine = e.node || "";
        r.text = T["event_" + r.event] ? t("event_" + r.event, { name: e.node || e.client_alias || e.client_name || shortClientId(e.client_id) || "" }) : r.event;
        r.bad = r.event === "ui_login_failed" || r.event === "oauth_authorize_denied_bad_password";
      }
      var key = [e.ts, r.tool || r.event, r.machine, e.duration_ms, r.text].join("|");
      seen[key] = (seen[key] || 0) + 1;
      r.key = key + "|" + seen[key];
      return r;
    }).filter(function (r) { return (r.tool || r.event) && !isNaN(r.at); });
  }
  var entries = data ? readEntries() : [];

  /* When a machine was last used, in ms; 0 if the hub does not know. */
  function usedAt(n) {
    var run = entries.find(function (r) { return r.tool && r.machine === n.id; });
    return Math.max(run ? +run.at : 0, Date.parse(n.last_used_at) || 0);
  }
  function problemOf(n) {
    var e = String(n.probe_error || "");
    if (/time?d? ?-?out/i.test(e)) return t("problem_timeout");
    if (/refused|ECONNRESET/i.test(e)) return t("problem_refused");
    if (/denied|unauthori|forbidden|HTTP 40[13]|auth/i.test(e)) return t("problem_auth");
    if (/ENOTFOUND|EAI_AGAIN|resolve/i.test(e)) return t("problem_dns");
    return "";
  }
  function statusOf(n) {
    if (isPending(n)) return t("status_pending");
    if (n.online) {
      var at = usedAt(n);
      return at ? t("status_used", { time: ago(at) }) : t("status_online");
    }
    var left = entries.find(function (r) { return r.event === "agent_disconnected" && r.machine === n.id; });
    return problemOf(n) || (left ? t("status_disconnected", { time: ago(left.at) }) : t("status_offline"));
  }

  /* ---------- filters, kept in the address so a reload or a bookmark restores them ---------- */

  function readHash() {
    var p = new URLSearchParams(location.hash.slice(1));
    return { machine: p.get("machine") || "", q: p.get("q") || "", tool: p.get("tool") || "", failed: p.get("failed") === "1" };
  }
  function setFilter(change) {
    var ask = change.machine && change.machine !== filter.machine;
    Object.assign(filter, change);
    var p = new URLSearchParams();
    if (filter.machine) p.set("machine", filter.machine);
    if (filter.q) p.set("q", filter.q);
    if (filter.tool) p.set("tool", filter.tool);
    if (filter.failed) p.set("failed", "1");
    var hash = p.toString();
    history.replaceState(null, "", location.pathname + location.search + (hash ? "#" + hash : ""));
    render();
    if (ask) load();
  }
  function clearFilters() { $("q").value = ""; setFilter({ machine: "", q: "", tool: "", failed: false }); }

  function haystack(r) {
    var n = nodeById(r.machine) || {};
    return [r.text, r.out, r.error, r.tool, r.machine, r.clientAlias, r.clientName, r.clientId, callerSummary(r), n.description, n.hostname, n.platform, n.target, n.url].concat(n.tags || []).join(" ").toLowerCase();
  }
  function visible() {
    var words = filter.q.toLowerCase().split(/\s+/).filter(Boolean);
    /* The older records of a machine that was looked at are not part of the latest ones of all. */
    return (filter.machine ? entries : entries.slice(0, RECENT)).filter(function (r) {
      if (filter.machine && r.machine !== filter.machine) return false;
      if (filter.tool && r.tool !== filter.tool) return false;
      if (filter.failed && !r.bad) return false;
      if (!words.length) return true;
      var h = haystack(r);
      return words.every(function (w) { return h.indexOf(w) !== -1; });
    });
  }

  /* ---------- copying; plain http has no clipboard API, hence the fallback ---------- */

  function copy(text, b) {
    var before = b.dataset.label || b.textContent;
    b.dataset.label = before;
    function done(ok) {
      var s = t(ok ? "copied" : "copy_failed");
      b.textContent = s;
      $("said").textContent = s;
      clearTimeout(b.timer);
      b.timer = setTimeout(function () { b.textContent = before; $("said").textContent = ""; }, 1600);
    }
    function old() {
      var a = el("textarea", "sr");
      a.value = text;
      document.body.appendChild(a);
      a.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      a.remove();
      b.focus();
      done(ok);
    }
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(function () { done(true); }, old);
    else old();
  }
  function exampleCall(n) {
    var win = n.platform === "win32";
    return JSON.stringify({ tool: "shell_exec", arguments: { node: n.id, command: win ? "Get-ComputerInfo | Select-Object CsName, OsName" : "uname -a && uptime" } }, null, 2);
  }

  /* ---------- the top of the page ---------- */

  function renderTop() {
    var all = nodes();
    /* A machine waiting for approval is not a machine that cannot be reached. */
    var active = all.filter(function (n) { return !isPending(n); });
    var pending = all.filter(isPending);
    var off = active.filter(function (n) { return !n.online; });
    var gap = zh ? "" : " ";
    var head, sub = "";
    if (!data) head = t("headline_loading");
    else if (!all.length) {
      head = t("headline_empty");
      sub = data.hub && data.hub.features && data.hub.features.enroll_enabled ? t("headline_empty_enroll") : t("headline_empty_body");
    } else if (!active.length) {
      head = count("pending_notice", pending.length, { n: pending.length });
      sub = t("machines_hint");
    } else {
      var v = { total: active.length, off: off.length, name: (off[0] || active[0]).id };
      if (!off.length) head = count("headline_all", active.length, v);
      else if (off.length === active.length) head = count("headline_none", active.length, v);
      else head = count("headline_some", off.length, v);
      var run = entries.find(function (r) { return r.tool && r.machine; });
      var late = run ? { id: run.machine, at: +run.at } : active.map(function (n) { return { id: n.id, at: usedAt(n) }; }).sort(function (a, b) { return b.at - a.at; })[0];
      sub = (late.at ? t("last_used", { time: ago(late.at), name: late.id }) : t("last_used_never")) + gap + t("machines_hint");
      if (pending.length) sub += gap + count("pending_notice", pending.length, { n: pending.length });
    }
    setText($("headline"), head);
    setText($("sub"), sub);

    var clock = loadedAt ? fmtSecond.format(loadedAt) : "";
    setText($("updated"), clock ? t(paused ? "paused" : "updated", { time: clock }) : "");
    setText($("pause"), t(paused ? "resume" : "pause"));
    $("stale").hidden = !failing;
    if (failing) setText($("stale"), clock ? t("refresh_failed", { time: clock }) : t("refresh_failed_first"));
    renderHub();
  }

  function renderHub() {
    var hub = (data && data.hub) || {};
    var oauth = hub.oauth || {};
    var list = $("hub");
    if (!data) return;
    var tokens = oauth.enabled === false ? t("hub_static_token") : first(oauth.active_access_tokens, oauth.activeAccessTokens, 0);
    var clients = oauth.enabled === false ? null : first(oauth.registered_clients, oauth.registeredClients, 0);
    var rows = [
      [t("hub_host"), [hub.hostname, [hub.platform, hub.arch].filter(Boolean).join(" ")].filter(Boolean).join(", ")],
      [t("hub_runtime"), /^v\d/.test(hub.node_version || "") ? "Node.js " + hub.node_version : hub.node_version],
      [t("hub_uptime"), typeof hub.uptime_ms === "number" ? lasted(hub.uptime_ms) : ""],
      [t("hub_sessions"), first(hub.active_sessions, 0)],
      [t("hub_tokens"), tokens],
      [t("hub_clients"), clients]
    ];
    var sig = JSON.stringify(rows);
    if (list.sig === sig) return;
    list.sig = sig;
    list.textContent = "";
    rows.forEach(function (r) { fact(list, r[0], r[1]); });
  }
  function first() {
    for (var i = 0; i < arguments.length; i++) if (arguments[i] !== undefined && arguments[i] !== null) return arguments[i];
  }

  /* ---------- the desk ---------- */

  var devices = new Map();

  function makeArt(kind) {
    var art = el("span", "art " + kind), glass = null;
    art.setAttribute("aria-hidden", "true");
    if (kind === "server" || kind === "cabinet") {
      var rack = el("span", "rack");
      for (var i = 0; i < (kind === "server" ? 3 : BAYS); i++) rack.appendChild(el("span", "bay"));
      art.appendChild(rack);
    } else {
      glass = el("span", "glass");
      art.appendChild(add(el("span", "scr"), glass));
      if (kind === "laptop") art.appendChild(el("span", "base"));
      if (kind === "monitor") add(art, el("span", "leg"), el("span", "foot"));
    }
    return { art: art, glass: glass };
  }

  function place(kind, b) {
    var li = el("li");
    li.style.setProperty("--w", WIDTH[kind] + "px");
    return add(li, b);
  }

  /* The single line of output shown under a command on a machine's screen. */
  function screenOut(r) {
    var raw = r.out || r.error || "";
    if (!raw) return "";
    var lines = raw.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (!lines.length) return "";
    return lines[lines.length - 1].replace(/\s+/g, " ").slice(0, 80);
  }

  function makeDevice(n, kind) {
    var b = button(null, function () { setFilter({ machine: filter.machine === n.id ? "" : n.id }); if (filter.machine) reveal(); }, "dev");
    b.dataset.id = n.id;
    var made = makeArt(kind), art = made.art, glass = made.glass;
    var name = el("b"), status = el("span"), tag = el("span", "tag");
    add(b, art, add(tag, name, status));
    return { li: place(kind, b), b: b, art: art, glass: glass, name: name, status: status, kind: kind, last: null };
  }

  function renderDevice(d, n) {
    setText(d.name, n.id);
    setText(d.status, statusOf(n));
    var pend = isPending(n);
    d.b.classList.toggle("off", !n.online && !pend);
    d.b.classList.toggle("pending", pend);
    d.b.setAttribute("aria-pressed", String(filter.machine === n.id));
    var allRuns = entries.filter(function (r) { return r.tool && r.machine === n.id; });
    var last = allRuns.length ? allRuns[0].key : "";
    if (d.last === last || (!last && d.last)) return;
    if (d.glass) {
      var budget = d.kind === "phone" ? 2 : d.kind === "tablet" ? 4 : 5;
      var picked = [], used = 0;
      for (var i = 0; i < allRuns.length && used < budget; i++) {
        var run = allRuns[i];
        var outLine = screenOut(run);
        var need = outLine ? 2 : 1;
        if (used + need > budget && picked.length) break;
        picked.push({ r: run, out: outLine });
        used += need;
      }
      picked.reverse();
      d.glass.textContent = "";
      picked.forEach(function (item, idx) {
        var r = item.r;
        var cls = (idx === picked.length - 1 ? "now" : "") + (r.bad && !item.out ? " bad" : "");
        var line = el("i", cls.trim(), (r.plain ? "" : r.code ? "> " : "$ ") + r.text.replace(/\s+/g, " ").slice(0, 80));
        d.glass.appendChild(line);
        if (item.out) {
          d.glass.appendChild(el("i", "out" + (r.bad ? " bad" : ""), item.out));
        }
      });
      d.glass.appendChild(el("i", "cur", "$ "));
    }
    d.last = last;
  }

  /* A command that has just arrived types itself onto its machine's screen. */
  function ping(id) {
    var d = devices.get(id);
    if (!d) return;
    d.art.classList.add("ping");
    setTimeout(function () { d.art.classList.remove("ping"); }, 900);
  }

  /* Machines that were just used, newest first. Whoever takes this on shows the commands itself. */
  function tell() {
    var ran = fresh.map(function (r) { return { id: r.machine, bad: r.bad, show: function () { ping(r.machine); } }; });
    var warm = Array.from(devices.keys()).map(nodeById).filter(function (n) { return n && n.online && !isPending(n); })
      .sort(function (a, b) { return usedAt(b) - usedAt(a) || b.is_default - a.is_default; })[0];
    fresh = [];
    var left = document.dispatchEvent(new CustomEvent("desk", { cancelable: true, detail: { ran: ran, warm: warm ? warm.id : "" } }));
    if (left) ran.forEach(function (r) { r.show(); });
  }

  /*
   * The desk takes two shelves at most, because the activity list below is the main content. If the
   * machines need more, those used last stand on it and a cabinet at the end holds the others.
   */
  var WIDTH = { laptop: 330, monitor: 280, tablet: 220, server: 150, phone: 96, cabinet: 170 };
  var BAYS = 8;
  var crowded = false, lineup = [], picked = {}, cabinet = null, snug = { room: 0, shelves: 0, u: 1 };

  function space() {
    var desk = $("desk"), css = getComputedStyle(desk);
    var room = desk.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
    var small = room < 640;
    return { room: room, small: small, min: small ? 104 : 136, gap: small ? 6 : 20 };
  }

  /*
   * How large the drawings can be for these machines to take as few shelves as possible. Widths are
   * those of the drawings at scale 1. Null if they need more shelves, or a scale below the least.
   */
  function maxShelves(sp) {
    if (sp.small) return 2;
    if (innerHeight >= 1180) return 4;
    if (innerHeight >= 860) return 3;
    return 2;
  }

  function scaleRange(small, shelves) {
    if (small) return shelves > 1 ? { max: 0.42, min: 0.32 } : { max: 0.62, min: 0.46 };
    if (shelves >= 4) return { max: 0.48, min: 0.42 };
    if (shelves === 3) return { max: 0.54, min: 0.46 };
    if (shelves === 2) return { max: 0.62, min: 0.5 };
    return { max: 1, min: 0.72 };
  }

  function fit(kinds, sp, shelvesMost, floor) {
    var n = kinds.length;
    function width(u, cols) {
      var total = (cols - 1) * (n < 4 && !sp.small ? 72 : sp.gap);
      for (var c = 0; c < cols; c++) {
        var w = sp.min;
        for (var i = c; i < n; i += cols) w = Math.max(w, WIDTH[kinds[i]] * u);
        total += w;
      }
      return total;
    }
    for (var shelves = 1; shelves <= Math.min(shelvesMost, n); shelves++) {
      var cols = Math.ceil(n / shelves);
      var range = scaleRange(sp.small, shelves);
      var least = floor != null ? Math.min(range.min, floor) : range.min;
      for (var u = range.max; u >= least - 0.001; u -= 0.02) {
        if (width(u, cols) <= sp.room || cols === 1) return { cols: cols, u: u, span: width(u, cols) };
      }
    }
    return null;
  }

  /*
   * Which machines stand on the desk when not all can: the selected one, then the last used. Those
   * that stay keep their places, and nothing changes under the pointer.
   */
  function choose(places) {
    var still = lineup.length === places && lineup.every(nodeById) && (!nodeById(filter.machine) || lineup.indexOf(filter.machine) !== -1);
    if (still && matchMedia("(hover: hover)").matches && $("desk").matches(":hover")) return lineup;
    var focused = lineup.filter(function (id) { return devices.has(id) && devices.get(id).b === document.activeElement; });
    var ranked = nodes().map(function (n, i) {
      return { id: n.id, at: Math.max(usedAt(n), picked[n.id] || 0) || (n.is_default ? 1 : -i) };
    }).sort(function (a, b) { return b.at - a.at; }).map(function (x) { return x.id; });
    var want = Array.from(new Set([filter.machine].concat(focused, ranked))).filter(nodeById).slice(0, places);
    var next = want.filter(function (id) { return lineup.slice(0, places).indexOf(id) === -1; });
    return want.map(function (_, i) { return want.indexOf(lineup[i]) !== -1 ? lineup[i] : next.shift(); });
  }

  function renderCabinet(inside) {
    if (!cabinet) {
      var b = button(null, function () { if (listOpen) closeList(); else openList(false); }, "dev cab");
      var made = makeArt("cabinet"), name = el("b"), status = el("span");
      b.setAttribute("aria-controls", "list");
      add(b, made.art, add(el("span", "tag"), name, status));
      cabinet = { li: place("cabinet", b), b: b, name: name, status: status, bays: made.art.querySelectorAll(".bay") };
    }
    var off = inside.filter(function (n) { return !n.online && !isPending(n); }).length;
    var lost = Math.ceil(off / inside.length * BAYS);
    setText(cabinet.name, count("cabinet", inside.length, { n: inside.length }));
    setText(cabinet.status, off ? count("cabinet_off", off, { n: off }) : t("cabinet_fine"));
    cabinet.b.classList.toggle("some-off", off > 0);
    cabinet.b.setAttribute("aria-expanded", String(listOpen));
    cabinet.bays.forEach(function (bay, i) { bay.classList.toggle("lost", i >= BAYS - lost); });
    return cabinet.li;
  }

  function renderDesk() {
    var desk = $("desk"), room = $("room"), all = nodes(), shown = all, keep = new Set();
    desk.hidden = !all.length;
    room.hidden = !data;
    room.dataset.few = String(all.length < 4);
    var sp = space(), shelvesMost = maxShelves(sp);
    var plan = fit(all.map(kindOf), sp, shelvesMost, null);
    crowded = all.length > 3 && sp.room > 0 && !plan;
    if (crowded) {
      var shelves = shelvesMost;
      var perShelf = Math.max(2, Math.floor((sp.room + sp.gap) / (sp.min + sp.gap)));
      lineup = choose(Math.max(1, Math.min(perShelf * shelves, all.length) - 1));
      shown = lineup.map(nodeById);
      plan = fit(shown.map(kindOf).concat("cabinet"), sp, shelves, sp.small ? 0.3 : 0.42) || { cols: perShelf, u: sp.small ? 0.3 : 0.42, span: sp.room };
      /* The shelf does not grow and shrink as machines take turns on it. */
      if (snug.room !== sp.room || snug.shelves !== shelves) snug = { room: sp.room, shelves: shelves, u: scaleRange(sp.small, shelves).max };
      plan.u = snug.u = Math.min(snug.u, plan.u);
    } else {
      lineup = [];
    }
    var want = shown.map(function (n) {
      var kind = kindOf(n), d = devices.get(n.id);
      if (d && d.kind !== kind) { d.li.remove(); d = null; }
      if (!d) { d = makeDevice(n, kind); devices.set(n.id, d); }
      keep.add(n.id);
      renderDevice(d, n);
      return d.li;
    });
    if (crowded) want.push(renderCabinet(all.filter(function (n) { return !keep.has(n.id); })));
    else if (cabinet) cabinet.li.remove();
    devices.forEach(function (d, id) { if (!keep.has(id)) { d.li.remove(); devices.delete(id); } });
    want.forEach(function (li, i) { if (desk.children[i] !== li) desk.insertBefore(li, desk.children[i] || null); });
    if (plan) {
      room.style.setProperty("--cols", plan.cols);
      room.style.setProperty("--min", sp.min + "px");
      room.style.setProperty("--span", plan.span + "px");
      room.style.setProperty("--u", plan.u.toFixed(2));
    }
    renderDown();
    renderList();
    if (data) tell();
  }

  /* ---------- when not all machines fit on the desk: which are down, and the list of all ---------- */

  function renderDown() {
    /* Machines waiting for approval may be out of sight too, and need the owner. */
    var box = $("down"), off = crowded ? nodes().filter(function (n) { return !n.online || isPending(n); }) : [];
    var sig = off.map(function (n) { return n.id + "|" + statusOf(n); }).join("|");
    box.hidden = !off.length;
    if (box.sig === sig) return;
    var held = box.contains(document.activeElement) ? document.activeElement.dataset.id : "";
    box.sig = sig;
    box.textContent = "";
    off.slice(0, 3).forEach(function (n) {
      var b = button(null, function () { pick(n.id); });
      b.dataset.id = n.id;
      add(box, add(b, el("b", "", n.id), el("span", "", statusOf(n))));
    });
    var more = off.length - 3;
    if (more > 0) box.appendChild(button(count("down_more", more, { n: more }), function () { openList(true); }));
    var again = held && Array.from(box.children).find(function (x) { return x.dataset.id === held; });
    if (again) again.focus();
  }

  var listOpen = false, order = [], minis = new Map();
  var ALIAS = { darwin: "macos", win32: "windows" };

  function pick(id) {
    picked[id] = Date.now() - skew;
    listOpen = false;
    setFilter({ machine: id });
    if (devices.has(id)) devices.get(id).b.focus({ preventScroll: true });
    var top = $("log-head").getBoundingClientRect().top;
    if (top < 0 || top > innerHeight - 160) scrollBy(0, top - innerHeight / 3);
  }

  /* The order is settled when the list opens, so that nothing moves while it is being read. */
  function openList(onlyOff) {
    listOpen = true;
    $("list-q").value = "";
    $("list-off").setAttribute("aria-pressed", String(onlyOff));
    order = nodes().slice().sort(function (a, b) {
      var aOk = a.online && !isPending(a);
      var bOk = b.online && !isPending(b);
      return aOk - bOk || isPending(b) - isPending(a) || usedAt(b) - usedAt(a) || a.id.localeCompare(b.id, locale, { numeric: true });
    }).map(function (n) { return n.id; });
    renderDesk();
    if (matchMedia("(hover: hover)").matches) $("list-q").focus({ preventScroll: true });
    var top = $("list").getBoundingClientRect().top;
    if (top < 0 || top > innerHeight * 0.6) glide(top - 72);
  }
  function closeList() {
    listOpen = false;
    renderDesk();
    if (cabinet) cabinet.b.focus();
  }

  function makeMini(n) {
    var b = button(null, function () { pick(n.id); }, "mini"), status = el("span");
    add(b, makeArt(kindOf(n)).art, add(el("span", "who"), el("b", "", n.id), status));
    return { li: add(el("li"), b), b: b, status: status };
  }

  function renderList() {
    listOpen = listOpen && crowded;
    $("list").hidden = !listOpen;
    if (!listOpen) { minis.clear(); return; }
    var words = $("list-q").value.toLowerCase().split(/\s+/).filter(Boolean);
    var onlyOff = $("list-off").getAttribute("aria-pressed") === "true";
    setText($("list-title"), t("list_title", { n: nodes().length }));
    nodes().forEach(function (n) { if (order.indexOf(n.id) === -1) order.push(n.id); });
    var want = order.map(nodeById).filter(function (n) {
      if (!n || (onlyOff && n.online && !isPending(n))) return false;
      var h = [n.id, n.description, n.hostname, n.platform, ALIAS[n.platform]].concat(n.tags || []).join(" ").toLowerCase();
      return words.every(function (w) { return h.indexOf(w) !== -1; });
    }).map(function (n) {
      var m = minis.get(n.id) || makeMini(n);
      minis.set(n.id, m);
      setText(m.status, statusOf(n));
      var pend = isPending(n);
      m.b.classList.toggle("off", !n.online && !pend);
      m.b.classList.toggle("pending", pend);
      if (filter.machine === n.id) m.b.setAttribute("aria-current", "true");
      else m.b.removeAttribute("aria-current");
      return m.li;
    });
    var ul = $("minis");
    Array.from(ul.children).forEach(function (li) { if (want.indexOf(li) === -1) li.remove(); });
    want.forEach(function (li, i) { if (ul.children[i] !== li) ul.insertBefore(li, ul.children[i] || null); });
    $("list-empty").hidden = want.length > 0;
  }

  /* After choosing a machine on a small screen, its records can be out of sight. */
  function reveal() {
    var head = $("log-head").getBoundingClientRect();
    if (head.top > innerHeight - 160) glide(head.top - innerHeight / 3);
  }
  function glide(by) {
    scrollBy({ top: by, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }

  /* ---------- one machine's details ---------- */

  function connectionOf(n) {
    var parts = [];
    if (n.type === "local") parts.push(t("connection_local"));
    else if (n.type === "agent") parts.push(n.connected_at ? t("connection_agent_since", { time: ago(new Date(n.connected_at)) }) : t("connection_agent"));
    else parts.push(T["connection_" + n.type] || n.type);
    if (typeof n.latency_ms === "number") parts.push(t("connection_latency", { ms: n.latency_ms }));
    return parts.join(zh ? "，" : ", ");
  }

  /* Transient management UI state, keyed to the selected machine so 5s polls never wipe it. */
  var selectedId = "";
  var confirmState = null;
  var actionBusy = null;
  var actionError = null;
  var rotatedToken = null;
  var nextFocus = "";
  var saidTimer = 0;

  function announce(msg) {
    var box = $("said");
    box.textContent = msg;
    clearTimeout(saidTimer);
    if (msg) saidTimer = setTimeout(function () { if (box.textContent === msg) box.textContent = ""; }, 4000);
  }
  function syncActionState(id) {
    if (selectedId === id) return;
    selectedId = id;
    confirmState = null;
    actionError = null;
    nextFocus = "";
    if (rotatedToken && rotatedToken.id !== id) rotatedToken = null;
  }
  function refreshNow() {
    if (busy) { reloadQueued = true; return; }
    load();
  }
  function actButton(label, onClick, cls, id, disabled) {
    var b = button(label, onClick, cls);
    b.dataset.id = id;
    b.disabled = Boolean(disabled);
    return b;
  }

  async function runNodeAction(id, action) {
    if (actionBusy || !canManageNodes()) return;
    var base = "/api/nodes/" + encodeURIComponent(id);
    var url = action === "remove" ? base : base + "/" + (action === "rotate" ? "rotate-token" : action);
    var method = action === "remove" ? "DELETE" : "POST";
    actionBusy = { id: id, action: action };
    actionError = null;
    renderMachine();
    try {
      var res = await fetch(url, {
        method: method,
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(10000)
      });
      if (res.status === 401) { actionBusy = null; location.href = "/login"; return; }
      var body = null;
      try { body = await res.json(); } catch (e) { body = null; }
      if (!res.ok || (body && body.ok === false)) {
        throw new Error((body && body.error) ? String(body.error) : "HTTP " + res.status);
      }
      if (action === "rotate") {
        if (!body || typeof body.node_token !== "string" || !body.node_token) {
          throw new Error("missing token");
        }
        confirmState = null;
        if (filter.machine === id) {
          rotatedToken = { id: id, token: body.node_token };
          nextFocus = "act:copy-token";
        }
        announce(t("rotated_title", { name: id }));
      } else if (action === "approve") {
        confirmState = null;
        announce(t("approved_done", { name: id }));
      } else if (action === "default") {
        confirmState = null;
        announce(t("default_done", { name: id }));
      } else if (action === "remove") {
        confirmState = null;
        if (rotatedToken && rotatedToken.id === id) rotatedToken = null;
        announce(t("removed_done", { name: id }));
        actionBusy = null;
        if (filter.machine === id) setFilter({ machine: "" });
        else renderMachine();
        refreshNow();
        return;
      }
      actionBusy = null;
      renderMachine();
      refreshNow();
    } catch (err) {
      var reason = (err && err.message) ? String(err.message) : String(err || "error");
      var msg = t("action_failed", { reason: reason });
      actionBusy = null;
      if (filter.machine === id) actionError = { id: id, message: msg };
      announce(msg);
      renderMachine();
    }
  }

  function renderMachine() {
    var box = $("machine"), n = filter.machine && nodeById(filter.machine);
    box.hidden = !n;
    if (!n) {
      syncActionState("");
      box.sig = "";
      return;
    }
    syncActionState(n.id);
    var manage = canManageNodes();
    var pend = isPending(n);
    var dyn = isDynamic(n);
    var conf = manage && confirmState && confirmState.id === n.id ? confirmState.action : "";
    var tok = manage && rotatedToken && rotatedToken.id === n.id ? rotatedToken.token : "";
    var isBusy = Boolean(actionBusy);
    var busyAct = actionBusy && actionBusy.id === n.id ? actionBusy.action : "";
    var errText = manage && actionError && actionError.id === n.id ? actionError.message : "";
    var sig = JSON.stringify([
      Object.assign({}, n, { last_checked_at: 0, latency_ms: 0 }),
      connectionOf(n),
      manage,
      conf,
      isBusy,
      busyAct,
      errText,
      tok
    ]);
    if (box.sig === sig) {
      if (nextFocus) {
        var keepTarget = Array.from(box.querySelectorAll("[data-id]")).find(function (x) { return x.dataset.id === nextFocus; });
        nextFocus = "";
        if (keepTarget) keepTarget.focus();
      }
      return;
    }
    var held = nextFocus || (box.contains(document.activeElement) ? document.activeElement.dataset.id : "");
    nextFocus = "";
    box.sig = sig;
    box.textContent = "";
    var call = button(t("copy_call"), function () { copy(exampleCall(n), call); });
    call.dataset.id = "call";
    box.appendChild(add(el("div", "machine-head"), el("p", "", n.description || n.id), call));
    var dl = el("dl", "facts");
    if (pend) fact(dl, t("detail_status"), t("status_pending"), "wide trouble");
    else if (!n.online) fact(dl, t("detail_problem"), n.probe_error || t("status_offline"), "wide trouble");
    fact(dl, t("detail_connection"), connectionOf(n) + (n.is_default && nodes().length > 1 ? (zh ? "，" : ", ") + t("default_machine") : ""));
    if (manage) fact(dl, t("detail_origin"), dyn ? t("origin_dynamic") : t("origin_static"));
    fact(dl, t("detail_address"), n.hostname || (n.target ? n.target + (n.port && n.port !== 22 ? ":" + n.port : "") : n.url));
    fact(dl, t("detail_system"), [n.platform, n.arch].filter(Boolean).join(" "));
    fact(dl, t("detail_runtime"), n.node_version ? (/^v\d/.test(n.node_version) ? "Node.js " : "") + n.node_version : "");
    fact(dl, t("detail_shell"), n.default_shell);
    fact(dl, t("detail_tools"), (n.capabilities || []).join(", "));
    if ((n.tags || []).length) {
      var chips = el("div", "chips");
      n.tags.forEach(function (tag) {
        var b = button(String(tag), function () { $("q").value = tag; setFilter({ machine: "", q: String(tag) }); $("q").focus(); });
        b.dataset.id = "tag:" + tag;
        chips.appendChild(b);
      });
      fact(dl, t("detail_tags"), chips);
    }
    box.appendChild(dl);
    if (manage) {
      var acts = el("div", "machine-acts");
      if (conf === "rotate" && dyn) {
        add(
          acts,
          actButton(busyAct === "rotate" ? t("action_working") : t("action_rotate_confirm"), function () { runNodeAction(n.id, "rotate"); }, "btn primary", "act:rotate-confirm", isBusy),
          actButton(t("action_cancel"), function () { confirmState = null; actionError = null; nextFocus = "act:rotate"; renderMachine(); }, "btn", "act:cancel", isBusy)
        );
      } else if (conf === "remove" && dyn) {
        add(
          acts,
          actButton(busyAct === "remove" ? t("action_working") : t("action_remove_confirm"), function () { runNodeAction(n.id, "remove"); }, "btn danger confirm", "act:remove-confirm", isBusy),
          actButton(t("action_cancel"), function () { confirmState = null; actionError = null; nextFocus = "act:remove"; renderMachine(); }, "btn", "act:cancel", isBusy)
        );
      } else {
        if (dyn && pend) {
          acts.appendChild(actButton(busyAct === "approve" ? t("action_working") : t("action_approve"), function () { runNodeAction(n.id, "approve"); }, "btn primary", "act:approve", isBusy));
        }
        if (!pend && !n.is_default) {
          acts.appendChild(actButton(busyAct === "default" ? t("action_working") : t("action_set_default"), function () { runNodeAction(n.id, "default"); }, "btn", "act:default", isBusy));
        }
        if (dyn) {
          acts.appendChild(actButton(t("action_rotate_token"), function () { confirmState = { id: n.id, action: "rotate" }; actionError = null; nextFocus = "act:cancel"; renderMachine(); }, "btn", "act:rotate", isBusy));
          acts.appendChild(actButton(t("action_remove"), function () { confirmState = { id: n.id, action: "remove" }; actionError = null; nextFocus = "act:cancel"; renderMachine(); }, "btn danger", "act:remove", isBusy));
        }
      }
      if (acts.children.length) box.appendChild(acts);
      if (errText) {
        var alert = el("p", "alert bad", errText);
        alert.setAttribute("role", "alert");
        box.appendChild(alert);
      }
      if (tok) {
        var tbox = el("div", "token-box");
        tbox.setAttribute("role", "region");
        tbox.setAttribute("aria-label", t("rotated_title", { name: n.id }));
        var tcopy = button(t("copy_token"), function () { copy(tok, tcopy); }, "btn primary");
        tcopy.dataset.id = "act:copy-token";
        var tdismiss = actButton(t("dismiss"), function () { rotatedToken = null; nextFocus = "act:rotate"; renderMachine(); }, "btn", "act:dismiss-token", false);
        add(
          tbox,
          el("strong", "", t("rotated_title", { name: n.id })),
          el("p", "note", t("rotated_note")),
          add(el("div", "token-row"), el("code", "cmd", tok), add(el("div", "token-acts"), tcopy, tdismiss))
        );
        box.appendChild(tbox);
      }
    }
    if (held) {
      var again = Array.from(box.querySelectorAll("[data-id]")).find(function (x) { return x.dataset.id === held; });
      if (again && !again.disabled) again.focus();
    }
  }

  /* ---------- the activity list ---------- */

  var rows = new Map();
  var firstRender = true;

  function makeRow(r) {
    var main = el("div", "main");
    var time = el("time", "", fmtMinute.format(r.at));
    time.dateTime = r.at.toISOString();
    if (!r.tool) {
      main.appendChild(el("span", "said", r.text));
      return add(el("div", "rec" + (r.bad ? " bad" : "")), add(el("div", "line"), time, main));
    }
    var where = el("span", "where", r.machine);
    main.appendChild(el("code", "cmd", r.text));
    var callerShort = callerSummary(r);
    var callerFull = callerDetail(r);
    if (callerShort) {
      var callerEl = el("span", "rec-caller", callerShort);
      callerEl.title = callerFull;
      main.appendChild(callerEl);
    }
    if (r.error) main.appendChild(el("span", "why", r.error));
    var row = el("details", "rec" + (r.bad ? " bad" : "")), head = el("summary");
    /* Dragging over an open record selects its text; only a plain click closes it. */
    head.addEventListener("click", function (e) { if (row.open && e.detail && String(getSelection())) e.preventDefault(); });
    add(row, add(head, time, main, where, el("span", "took", r.bad ? t("failed") : took(r.ms))));

    var body = el("div", "rec-body");
    var dl = el("dl", "facts");
    if (r.out) body.appendChild(el("pre", "rec-out", r.out));
    if (r.bad && !r.error && !r.out) body.appendChild(el("p", "note", t("failed_no_reason")));
    fact(dl, t("row_time"), fmtFull.format(r.at));
    fact(dl, t("row_tool"), r.tool);
    fact(dl, t("row_caller"), callerFull);
    fact(dl, t("row_directory"), r.cwd);
    fact(dl, t("row_session"), r.session);
    body.appendChild(dl);
    var b = button(t("copy_command"), function () { copy(r.text, b); });
    if (!r.plain) add(body, add(el("div"), b));
    row.appendChild(body);
    return row;
  }

  /* Cleared afterwards, or filtering the row out and back in would play it again. */
  function landed(row) {
    row.classList.add("new");
    setTimeout(function () { row.classList.remove("new"); }, 1700);
  }

  function renderEmpty(list) {
    var box = $("empty");
    var waiting = filter.machine && askedFor !== filter.machine;
    var bare = filter.machine && !filter.q && !filter.tool && !filter.failed;
    var state = list.length || !data || waiting ? "" : bare ? "machine" : entries.length ? "filtered" : "first";
    if (box.state === state) return;
    box.state = state;
    box.hidden = !state;
    box.textContent = "";
    if (state === "filtered" || state === "machine") {
      add(box, el("p", "", t(state === "machine" ? "empty_machine" : "empty_filtered")), button(t("clear_filters"), function () { clearFilters(); $("q").focus(); }));
    } else if (state === "first") {
      var url = location.origin + "/mcp";
      var b = button(t("copy_address"), function () { copy(url, b); });
      add(box, el("h3", "", t("empty_title")), el("p", "", t("empty_body")), add(el("div", "addr"), el("code", "", url), b));
    }
  }

  function renderTools() {
    var names = Array.from(new Set(entries.map(function (r) { return r.tool; }).filter(Boolean))).sort();
    if (filter.tool && names.indexOf(filter.tool) === -1) names.push(filter.tool);
    var sel = $("tool"), sig = names.join("|");
    sel.hidden = names.length < 2 && !filter.tool;
    if (sel.sig !== sig) {
      sel.sig = sig;
      sel.textContent = "";
      [""].concat(names).forEach(function (n) { var o = el("option", "", n || t("all_tools")); o.value = n; sel.appendChild(o); });
    }
    if (sel.value !== filter.tool) sel.value = filter.tool;
  }

  function renderLog() {
    var one = Boolean(filter.machine);
    setText($("log-title"), one ? t("activity_on", { name: filter.machine }) : t("activity"));
    $("all").hidden = !one;
    $("failed").setAttribute("aria-pressed", String(filter.failed));
    if ($("q").value !== filter.q && document.activeElement !== $("q")) $("q").value = filter.q;
    renderTools();
    renderMachine();

    var list = visible(), box = $("rows"), want = [], used = new Set();
    var days = new Set(list.map(function (r) { return dayId(r.at); }));
    var headings = days.size > 1 || (list[0] && dayName(list[0].at) !== t("today"));
    var day = "";
    list.forEach(function (r) {
      var id = dayId(r.at);
      if (headings && id !== day) {
        day = id;
        var dk = "day:" + id, h = rows.get(dk) || el("h3", "day");
        setText(h, dayName(r.at));
        rows.set(dk, h); used.add(dk); want.push(h);
      }
      var row = rows.get(r.key);
      if (!row) {
        row = makeRow(r);
        if (!firstRender && +r.at > seenTo) landed(row);
        rows.set(r.key, row);
      }
      used.add(r.key);
      want.push(row);
    });
    var known = new Set(entries.map(function (r) { return r.key; }));
    Array.from(rows.keys()).forEach(function (k) {
      if (used.has(k)) return;
      rows.get(k).remove();
      if (!known.has(k)) rows.delete(k);
    });
    want.forEach(function (node, i) { if (box.children[i] !== node) box.insertBefore(node, box.children[i] || null); });
    box.classList.toggle("one", one);
    renderEmpty(list);
    $("tools").hidden = $("note").hidden = !entries.length;
    entries.forEach(function (r) { if (!rows.has(r.key)) { rows.set(r.key, makeRow(r)); } });
    firstRender = firstRender && !data;
  }

  /* Keep what the reader is looking at where it is when records arrive above it. */
  function steady(change) {
    var box = $("rows"), anchor = null;
    if (box.getBoundingClientRect().top < 0 || box.querySelector("details[open]")) {
      anchor = Array.from(box.children).find(function (r) {
        var b = r.getBoundingClientRect();
        return b.bottom > 0 && b.top < innerHeight && (box.getBoundingClientRect().top < 0 || r.open);
      });
    }
    var before = anchor ? anchor.getBoundingClientRect().top : 0;
    change();
    if (anchor && anchor.isConnected) {
      var by = anchor.getBoundingClientRect().top - before;
      if (by) scrollBy(0, by);
    }
  }

  /* ---------- pinned active sessions (PTY / BG / JS REPL) ---------- */

  var pinCards = new Map();

  function makeBgCard(j) {
    var card = el("article", "pin-card");
    var badge = el("span", "pin-badge " + (j.pty ? "pty" : "bg"), t(j.pty ? "pinned_pty" : "pinned_bg"));
    var idEl = el("span", "pin-id", j.job_id);
    idEl.title = j.job_id;
    var where = el("span", "pin-where", j.node || "");
    add(card, add(el("div", "pin-head"), badge, idEl, where));
    if (j.command) {
      var cmd = el("code", "pin-cmd", j.command);
      cmd.title = j.command;
      card.appendChild(cmd);
    }
    var meta = el("div", "pin-meta");
    if (j.cwd) {
      var cwdEl = el("span", "pin-cwd", j.cwd);
      cwdEl.title = j.cwd;
      meta.appendChild(cwdEl);
    }
    if (j.pid) meta.appendChild(el("span", "", t("pinned_pid", { pid: j.pid })));
    var elapsed = Math.max(0, Date.now() - skew - (j.started_at || 0));
    meta.appendChild(el("span", "", t("pinned_running", { time: lasted(elapsed) })));
    card.appendChild(meta);
    if (j.tail) card.appendChild(el("pre", "pin-out", j.tail));
    return card;
  }

  function makeJsCard(s) {
    var card = el("article", "pin-card" + (s.last_ok === false ? " bad" : ""));
    var badge = el("span", "pin-badge js", t("pinned_js"));
    var idEl = el("span", "pin-id", s.session_id);
    idEl.title = s.session_id;
    var where = el("span", "pin-where", s.node || "");
    add(card, add(el("div", "pin-head"), badge, idEl, where));
    if (s.last_code) {
      var cmd = el("code", "pin-cmd", s.last_code.replace(/\s+/g, " "));
      cmd.title = s.last_code;
      card.appendChild(cmd);
    }
    var meta = el("div", "pin-meta");
    if (s.cwd) {
      var cwdEl = el("span", "pin-cwd", s.cwd);
      cwdEl.title = s.cwd;
      meta.appendChild(cwdEl);
    }
    meta.appendChild(el("span", "", count("pinned_evals", s.eval_count || 0, { n: s.eval_count || 0 })));
    if (s.updated_at) meta.appendChild(el("span", "", ago(s.updated_at)));
    card.appendChild(meta);
    if (s.last_output) card.appendChild(el("pre", "pin-out", s.last_output));
    return card;
  }

  function renderPinned() {
    var sec = $("pinned"), grid = $("pinned-grid");
    if (!sec || !grid) return;
    var live = (data && data.live) || {};
    var one = Boolean(filter.machine);
    var bgs = (live.bg_jobs || []).filter(function (j) { return !one || j.node === filter.machine; });
    var jss = (live.js_sessions || []).filter(function (s) { return !one || s.node === filter.machine; });
    var total = bgs.length + jss.length;
    sec.hidden = total === 0;
    if (!total) {
      if (pinCards.size) { pinCards.clear(); grid.textContent = ""; }
      return;
    }
    setText($("pinned-title"), one ? t("pinned_title_on", { name: filter.machine }) : t("pinned_title"));
    setText($("pinned-count"), String(total));
    grid.classList.toggle("one", one);

    var want = [], used = new Set();
    var nowMinute = Math.floor((((data && data.now) || Date.now()) / 15000));
    bgs.forEach(function (j) {
      var key = "bg:" + (j.node || "") + ":" + j.job_id;
      var sig = JSON.stringify([j.command, j.cwd, j.pid, j.pty, j.tail || "", nowMinute]);
      var entry = pinCards.get(key);
      if (!entry || entry.sig !== sig) {
        if (entry) entry.el.remove();
        entry = { sig: sig, el: makeBgCard(j) };
        pinCards.set(key, entry);
      }
      used.add(key);
      want.push(entry.el);
    });
    jss.forEach(function (s) {
      var key = "js:" + (s.node || "") + ":" + s.session_id;
      var sig = JSON.stringify([s.cwd, s.eval_count, s.updated_at, s.last_code || "", s.last_output || "", s.last_ok, nowMinute]);
      var entry = pinCards.get(key);
      if (!entry || entry.sig !== sig) {
        if (entry) entry.el.remove();
        entry = { sig: sig, el: makeJsCard(s) };
        pinCards.set(key, entry);
      }
      used.add(key);
      want.push(entry.el);
    });
    Array.from(pinCards.keys()).forEach(function (k) {
      if (!used.has(k)) { pinCards.get(k).el.remove(); pinCards.delete(k); }
    });
    want.forEach(function (node, i) { if (grid.children[i] !== node) grid.insertBefore(node, grid.children[i] || null); });
    while (grid.children.length > want.length) grid.children[grid.children.length - 1].remove();
  }

  function render() {
    renderTop();
    renderDesk();
    renderPinned();
    renderLog();
  }

  /* ---------- keeping up to date ---------- */

  async function load() {
    if (busy) return;
    busy = true;
    var machine = filter.machine;
    try {
      var res = await fetch("/api/fleet" + (machine ? "?node=" + encodeURIComponent(machine) : ""), { headers: { Accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(10000) });
      if (res.status === 401) { location.href = "/login"; return; }
      if (!res.ok) throw new Error("HTTP " + res.status);
      var next = await res.json();
      seenTo = data ? entries.reduce(function (max, r) { return Math.max(max, +r.at); }, 0) : Infinity;
      data = next;
      askedFor = machine;
      loadedAt = Date.now();
      skew = data.now ? loadedAt - data.now : 0;
      entries = readEntries();
      fresh = entries.filter(function (r, i) {
        return r.tool && r.machine && +r.at > seenTo && entries.findIndex(function (x) { return x.tool && x.machine === r.machine; }) === i;
      });
      failing = false;
    } catch (e) {
      failing = true;
    } finally {
      busy = false;
    }
    steady(render);
    if (reloadQueued) { reloadQueued = false; load(); }
    else if (!failing && filter.machine && filter.machine !== askedFor) load();
  }

  setInterval(function () {
    if (document.hidden) return;
    if (paused) { renderTop(); renderDesk(); } else load();
  }, POLL_MS);
  document.addEventListener("visibilitychange", function () { if (!document.hidden && !paused) load(); });

  /* ---------- controls ---------- */

  $("pause").addEventListener("click", function () {
    paused = !paused;
    document.documentElement.classList.toggle("paused", paused);
    if (paused) renderTop(); else load();
  });
  $("all").addEventListener("click", function () {
    var d = devices.get(filter.machine);
    setFilter({ machine: "" });
    if (d) d.b.focus({ preventScroll: true });
  });
  $("failed").addEventListener("click", function () { setFilter({ failed: !filter.failed }); });
  $("tool").addEventListener("change", function () { setFilter({ tool: this.value }); });
  $("q").addEventListener("input", function () { setFilter({ q: this.value.trim() }); });
  var roomWidth = 0, shelfCap = 0;
  function onResize() {
    var w = $("room").clientWidth, cap = maxShelves(space());
    if (roomWidth === w && shelfCap === cap) return;
    roomWidth = w;
    shelfCap = cap;
    renderDesk();
  }
  new ResizeObserver(onResize).observe($("room"));
  addEventListener("resize", onResize);
  $("list-q").addEventListener("input", renderList);
  $("list-off").addEventListener("click", function () { this.setAttribute("aria-pressed", String(this.getAttribute("aria-pressed") !== "true")); renderList(); });
  $("list-close").addEventListener("click", closeList);
  $("list").addEventListener("keydown", function (e) { if (e.key === "Escape") closeList(); });
  $("machine").addEventListener("keydown", function (e) {
    if (e.key === "Escape" && confirmState && !actionBusy) {
      nextFocus = "act:" + confirmState.action;
      confirmState = null;
      actionError = null;
      renderMachine();
    }
  });
  addEventListener("hashchange", function () { filter = readHash(); $("q").value = filter.q; render(); if (filter.machine) load(); });

  var menu = $("menu");
  var oauthLoading = false;
  var oauthClients = null;
  var editingOAuthId = "";
  var cleanupBtn = $("oauth-apps-cleanup");
  function redirectHost(uris) {
    if (!Array.isArray(uris) || !uris.length) return "";
    try { return new URL(uris[0]).host; } catch (e) { return String(uris[0]); }
  }
  function unusedOAuthCount(clients) {
    if (!Array.isArray(clients)) return 0;
    return clients.filter(function (c) { return !c.is_static && !(c.active_tokens > 0); }).length;
  }
  if (cleanupBtn) {
    cleanupBtn.addEventListener("click", function () {
      var n = unusedOAuthCount(oauthClients);
      if (!n) return;
      if (!window.confirm(t("oauth_apps_cleanup_confirm", { count: n }))) return;
      cleanupBtn.disabled = true;
      setText(cleanupBtn, t("oauth_apps_cleaning"));
      fetch("/api/oauth/clients/cleanup", { method: "POST" })
        .then(function (r) {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.json();
        })
        .then(function (body) {
          cleanupBtn.disabled = false;
          var removed = body && typeof body.removed_count === "number" ? body.removed_count : n;
          announce(t("oauth_apps_cleaned", { count: removed }));
          loadOAuthApps();
          load();
        })
        .catch(function () {
          cleanupBtn.disabled = false;
          var note = $("oauth-apps-note");
          if (note) {
            note.hidden = false;
            setText(note, t("oauth_apps_error"));
          }
          renderOAuthApps(oauthClients, null);
        });
    });
  }
  function renderOAuthApps(clients, errMsg) {
    var box = $("oauth-apps");
    var list = $("oauth-apps-list");
    var note = $("oauth-apps-note");
    if (!box || !list || !note) return;
    var oauth = (data && data.hub && data.hub.oauth) || {};
    if (oauth.enabled === false) {
      box.hidden = true;
      if (cleanupBtn) cleanupBtn.hidden = true;
      return;
    }
    box.hidden = false;
    list.textContent = "";
    if (clients) oauthClients = clients;
    var unused = unusedOAuthCount(clients);
    if (cleanupBtn) {
      cleanupBtn.hidden = unused === 0;
      cleanupBtn.disabled = false;
      if (unused > 0) setText(cleanupBtn, t("oauth_apps_cleanup", { count: unused }));
    }
    if (errMsg) {
      note.hidden = false;
      setText(note, errMsg);
      return;
    }
    if (!clients) {
      note.hidden = false;
      setText(note, t("oauth_apps_loading"));
      return;
    }
    if (!clients.length) {
      note.hidden = false;
      setText(note, t("oauth_apps_empty"));
      return;
    }
    note.hidden = true;
    clients.forEach(function (c) {
      var li = el("li", "oauth-app");
      var info = el("div", "oauth-app-info");
      var origName = c.client_name || c.client_id;
      var displayName = c.alias || origName;
      var head = el("div", "oauth-app-head");
      var nameEl = el("span", "oauth-app-name");
      setText(nameEl, displayName);
      nameEl.title = c.alias && c.alias !== origName ? c.alias + " (" + origName + ")" : origName;
      head.appendChild(nameEl);
      if (c.alias && c.alias !== origName) {
        var origEl = el("span", "oauth-app-orig", "(" + origName + ")");
        origEl.title = origName;
        head.appendChild(origEl);
      }
      var idBtn = el("button", "oauth-app-id", shortClientId(c.client_id));
      idBtn.type = "button";
      idBtn.title = t("oauth_app_copy_id", { id: c.client_id });
      idBtn.addEventListener("click", function () { copy(c.client_id, idBtn); });
      head.appendChild(idBtn);

      var parts = [];
      var host = redirectHost(c.redirect_uris);
      if (host) parts.push(host);
      if (c.is_static) parts.push(t("oauth_app_static"));
      parts.push(c.active_tokens > 0 ? t("oauth_app_tokens", { count: c.active_tokens }) : t("oauth_app_expired"));
      if (c.request_count > 0) parts.push(t("oauth_app_requests", { count: c.request_count }));
      var metaEl = el("span", "oauth-app-meta");
      setText(metaEl, parts.join(" · "));
      metaEl.title = (c.redirect_uris || []).join("\n");

      var dateParts = [];
      if (c.created_at) {
        dateParts.push(t("oauth_app_registered", { time: fmtDateShort.format(new Date(c.created_at)) }));
      }
      dateParts.push(c.last_used_at ? t("oauth_app_last_used", { time: ago(c.last_used_at) }) : t("oauth_app_never_used"));
      var datesEl = el("span", "oauth-app-dates");
      setText(datesEl, dateParts.join(" · "));
      var dateTitles = [];
      if (c.created_at) dateTitles.push(t("oauth_app_registered", { time: fmtFull.format(new Date(c.created_at)) }));
      if (c.last_used_at) dateTitles.push(t("oauth_app_last_used", { time: fmtFull.format(new Date(c.last_used_at)) }));
      datesEl.title = dateTitles.join("\n");

      add(info, head, metaEl, datesEl);
      li.appendChild(info);

      if (editingOAuthId === c.client_id) {
        var editRow = el("div", "oauth-app-edit");
        var input = el("input", "pill oauth-alias-input");
        input.type = "text";
        input.maxLength = 120;
        input.value = c.alias || "";
        input.placeholder = t("oauth_app_alias_placeholder");
        input.setAttribute("aria-label", t("oauth_app_alias_placeholder"));
        var saveBtn = el("button", "btn", t("oauth_app_save"));
        saveBtn.type = "button";
        var cancelBtn = el("button", "btn", t("oauth_app_cancel"));
        cancelBtn.type = "button";
        function submitAlias() {
          saveBtn.disabled = true;
          cancelBtn.disabled = true;
          var nextAlias = input.value.trim();
          fetch("/api/oauth/clients/" + encodeURIComponent(c.client_id), {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ alias: nextAlias || null }),
          })
            .then(function (r) {
              if (!r.ok) throw new Error("HTTP " + r.status);
              return r.json();
            })
            .then(function (body) {
              editingOAuthId = "";
              var savedName = (body && body.alias) || origName;
              announce(t("oauth_app_alias_saved", { name: savedName }));
              loadOAuthApps();
            })
            .catch(function () {
              saveBtn.disabled = false;
              cancelBtn.disabled = false;
              note.hidden = false;
              setText(note, t("oauth_apps_error"));
            });
        }
        saveBtn.addEventListener("click", submitAlias);
        cancelBtn.addEventListener("click", function () {
          editingOAuthId = "";
          renderOAuthApps(oauthClients, null);
        });
        input.addEventListener("keydown", function (e) {
          if (e.key === "Enter") { e.preventDefault(); submitAlias(); }
          else if (e.key === "Escape") { e.stopPropagation(); editingOAuthId = ""; renderOAuthApps(oauthClients, null); }
        });
        add(editRow, input, saveBtn, cancelBtn);
        li.appendChild(editRow);
      }

      var acts = el("div", "oauth-app-acts");
      var renameBtn = el("button", "btn", t("oauth_app_rename"));
      renameBtn.type = "button";
      renameBtn.addEventListener("click", function () {
        editingOAuthId = editingOAuthId === c.client_id ? "" : c.client_id;
        renderOAuthApps(oauthClients, null);
      });
      var isStatic = Boolean(c.is_static);
      var revokeLabel = t(isStatic ? "oauth_app_clear_tokens" : "oauth_app_revoke_delete");
      var revokeBtn = el("button", "btn danger", revokeLabel);
      revokeBtn.type = "button";
      revokeBtn.addEventListener("click", function () {
        var confirmKey = isStatic ? "oauth_app_clear_confirm" : "oauth_app_revoke_delete_confirm";
        if (!window.confirm(t(confirmKey, { name: displayName }))) return;
        revokeBtn.disabled = true;
        setText(revokeBtn, t(isStatic ? "oauth_app_clearing" : "oauth_app_revoking"));
        fetch("/api/oauth/clients/" + encodeURIComponent(c.client_id), { method: "DELETE" })
          .then(function (r) {
            if (!r.ok) throw new Error("HTTP " + r.status);
            return r.json();
          })
          .then(function () {
            if (editingOAuthId === c.client_id) editingOAuthId = "";
            announce(t(isStatic ? "oauth_app_cleared" : "oauth_app_revoked", { name: displayName }));
            loadOAuthApps();
            load();
          })
          .catch(function () {
            revokeBtn.disabled = false;
            setText(revokeBtn, revokeLabel);
            note.hidden = false;
            setText(note, t("oauth_apps_error"));
          });
      });
      add(acts, renameBtn, revokeBtn);
      li.appendChild(acts);
      list.appendChild(li);
    });
  }
  function loadOAuthApps() {
    var oauth = (data && data.hub && data.hub.oauth) || {};
    if (oauth.enabled === false) { $("oauth-apps").hidden = true; return; }
    if (oauthLoading) return;
    oauthLoading = true;
    renderOAuthApps(null, null);
    fetch("/api/oauth/clients", { cache: "no-store" })
      .then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .then(function (body) {
        oauthLoading = false;
        if (body && body.enabled === false) { $("oauth-apps").hidden = true; return; }
        renderOAuthApps((body && body.clients) || [], null);
      })
      .catch(function () {
        oauthLoading = false;
        renderOAuthApps(null, t("oauth_apps_error"));
      });
  }
  menu.addEventListener("toggle", function () { if (menu.open) loadOAuthApps(); });
  document.addEventListener("click", function (e) { if (menu.open && !menu.contains(e.target)) menu.open = false; });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && menu.open) { menu.open = false; menu.querySelector("summary").focus(); }
  });

  $("q").value = filter.q;
  render();
  if (!data || filter.machine) load();
})();
`;
