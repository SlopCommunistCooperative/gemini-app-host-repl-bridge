/**
 * The dashboard's play: a paper plane brings each command, it rains on a machine that is down, a cat
 * sleeps on the machine used last, the lamp switches the theme, machines can be thrown about.
 *
 * Like dashboard-client.ts it is inlined as is, so no backtick, dollar-brace or closing script tag,
 * and no backslash either.
 * It only listens to that script's "desk" event and works on what is already drawn: take it away and
 * the dashboard still says everything. See "Play" in DESIGN.md for the rules it keeps.
 */
export const PLAY_CLIENT = `
(function () {
  "use strict";

  var still = matchMedia("(prefers-reduced-motion: reduce)");
  var root = document.documentElement;
  var scene = document.querySelector(".scene");
  var fx = document.createElement("div");
  fx.id = "fx";
  fx.setAttribute("aria-hidden", "true");
  document.body.appendChild(fx);

  /* ---------- small helpers ---------- */

  function $(id) { return document.getElementById(id); }
  function find(sel, from) { return (from || document).querySelector(sel); }
  function every(sel, from) { return Array.from((from || document).querySelectorAll(sel)); }
  function toy(name) { return $("toys").content.querySelector("." + name).cloneNode(true); }
  function bit(cls, parent) {
    var n = document.createElement("i");
    n.className = cls;
    return (parent || fx).appendChild(n);
  }
  function rnd(a, b) { return a + Math.random() * (b - a); }
  function any(list) { return list[Math.floor(Math.random() * list.length)]; }
  function clamp(x, least, most) { return Math.max(least, Math.min(most, x)); }
  function at(x, y) { return "translate(" + x + "px," + y + "px) "; }
  function turn(deg) { return "rotate(" + deg + "deg) "; }
  function size(x, y) { return "scale(" + x + "," + y + ")"; }
  /* Where something is on the page, not in the window. */
  function box(n) {
    var r = n.getBoundingClientRect(), x = r.left + scrollX, y = r.top + scrollY;
    return { x: x, y: y, w: r.width, h: r.height, cx: x + r.width / 2, cy: y + r.height / 2, r: x + r.width, b: y + r.height };
  }
  function play(n, frames, ms, more) { return n.animate(frames, Object.assign({ duration: ms }, more)); }
  function thenGone(n, animation) { animation.onfinish = function () { n.remove(); }; }

  /* Nothing moves for a reader who asked for less motion, nor where nobody can see it. */
  function lively(n) {
    var r = n.getBoundingClientRect();
    return !still.matches && !document.hidden && r.bottom > 0 && r.top < innerHeight;
  }

  /* A device is a machine's button on the desk, or the cabinet's. */
  function devices() { return every("#desk > li > .dev"); }
  function machines() { return devices().filter(function (d) { return d.dataset.id; }); }
  function machine(id) { return machines().find(function (d) { return d.dataset.id === id; }); }
  function artOf(dev) { return find(".art", dev); }
  /* How much wall there is behind it: the desk begins that far below its top. */
  function wallOf(dev) { return parseFloat(getComputedStyle(dev).gridTemplateRows); }
  function isDown(dev) { return dev.classList.contains("off"); }
  var WEIGHT = { phone: 0.35, tablet: 0.65, laptop: 1, monitor: 1.2, server: 1.8, cabinet: 2.2 };
  function weightOf(dev) { return WEIGHT[Object.keys(WEIGHT).find(function (k) { return artOf(dev).classList.contains(k); })] || 1; }

  /* ---------- how things bounce ---------- */

  var airborne = new Set();
  var RISE = "cubic-bezier(.2,.7,.4,1)", FALL = "cubic-bezier(.6,0,.8,.4)", SPRING = "cubic-bezier(.2,1.3,.4,1)";

  function puff(x, y, n, kind, wide, high) {
    for (var i = 0; i < n; i++) {
      var p = bit("dust " + (kind || "")), side = i % 2 ? 1 : -1;
      thenGone(p, play(p, [
        { transform: at(x, y) + size(0.4, 0.4), opacity: 0.95 },
        { transform: at(x + side * rnd(wide * 0.3, wide), y - rnd(2, high)) + size(1.3, 1.3), opacity: 0 }
      ], rnd(380, 680), { easing: "cubic-bezier(.1,.8,.3,1)" }));
    }
  }
  function squash(n, k) {
    play(n, [{ transform: size(1 + k, 1 - k) }, { transform: size(1 - k / 2, 1 + k / 2) }, { transform: "none" }], 340, { easing: "ease-out" });
  }
  function shake(n) {
    play(n, [0, -5, 4, -3, 2, 0].map(function (d) { return { transform: turn(d) }; }), 520, { easing: "ease-out" });
  }
  function hop(n, high, delay) {
    play(n, [{ transform: at(0, 0), easing: RISE }, { transform: at(0, -high), easing: FALL }, { transform: at(0, 0) }], 230 + high * 5, { delay: delay || 0, composite: "add" });
  }
  /* Something lands: dust, and the devices around it jump. */
  function land(dev, force) {
    var b = box(artOf(dev)), w = weightOf(dev), floor = box(dev).y + wallOf(dev) - 4;
    [b.x + 5, b.r - 5].forEach(function (x) { puff(x, floor, 4 + w * 3, "", 40 + w * 24, 22); });
    devices().forEach(function (d) {
      var far = Math.abs(box(artOf(d)).cx - b.cx), high = force * 16 / Math.sqrt(weightOf(d)) * (1 - far / 1100);
      if (d !== dev && !airborne.has(d) && high > 1) hop(artOf(d), high, far * 0.12);
    });
  }
  function confetti(n) {
    var r = box($("room")), top = scrollY - 30;
    for (var i = 0; i < n; i++) {
      var c = bit("scrap p" + (1 + i % 5)), x = rnd(r.x, r.r), x2 = x + rnd(-40, 40), y = rnd(r.y + r.h * 0.4, r.b - 20), spin = "rotate3d(1,.4,.6,";
      thenGone(c, play(c, [
        { transform: at(x, top) + spin + "0deg)", opacity: 1 },
        { transform: at(x2, y) + spin + rnd(500, 1300) + "deg)", opacity: 1, offset: 0.85 },
        { transform: at(x2, y) + spin + "1300deg)", opacity: 0 }
      ], rnd(1500, 2600), { delay: rnd(0, 500), fill: "backwards", easing: "cubic-bezier(.3,.3,.6,1)" }));
    }
  }

  /* ---------- once a day, the machines fall onto the desk ---------- */

  var entered = false;

  function firstToday() {
    var today = new Date().toDateString(), key = "host_repl_entered";
    try {
      if (localStorage.getItem(key) === today) return false;
      localStorage.setItem(key, today);
      return true;
    } catch (e) { return false; }
  }
  function enter() {
    entered = true;
    var list = devices().sort(function () { return Math.random() - 0.5; }), gap = Math.min(190, 1500 / list.length), ms = 1050;
    list.forEach(function (dev, i) {
      var art = artOf(dev), w = weightOf(dev), k = 0.1 + w * 0.06;
      var spin = w < 0.5 ? any([-720, 720]) : rnd(-14, 14);
      airborne.add(dev);
      var fall = play(art, [
        { transform: at(0, -box(art).b - 60) + turn(spin), easing: "cubic-bezier(.5,0,1,.7)" },
        { transform: at(0, 0) + turn(0), offset: 0.4, easing: "ease-out" },
        { transform: size(1 + k, 1 - k * 1.3), offset: 0.47, easing: "ease-out" },
        { transform: at(0, -30 / Math.pow(w, 0.6)) + size(0.97, 1.05), offset: 0.63, easing: "ease-in" },
        { transform: size(1 + k / 2, 1 - k / 2), offset: 0.78, easing: "ease-out" },
        { transform: size(0.99, 1.02), offset: 0.9 },
        { transform: "none" }
      ], ms, { delay: i * gap, fill: "backwards" });
      /* The clock of an animation starts when its first frame is drawn. */
      fall.ready.then(function () {
        setTimeout(function () { airborne.delete(dev); if (dev.isConnected) land(dev, w * 0.8); }, i * gap + ms * 0.4);
      });
    });
    return list.length * gap + ms;
  }

  /* ---------- a paper plane brings each command ---------- */

  var lastFlight = 0;

  /* Three at a time; the other commands just appear. Returns how many planes took off. */
  function deliver(ran) {
    var sent = 0;
    ran.forEach(function (r) {
      var dev = machine(r.id) || find("#desk .cab");
      if (!dev || sent === 3 || !lively(artOf(dev))) { r.show(); return; }
      artOf(dev).classList.add("due");
      setTimeout(function () { fly(dev, r); }, 280 * sent++);
    });
    return sent;
  }
  function fly(dev, r) {
    var art = artOf(dev), to = box(find(".scr, .rack", dev)), wide = root.clientWidth;
    /* It comes in from the far side, and loops the loop unless another has just been. */
    var way = to.cx > wide / 2 ? 1 : -1, x0 = way > 0 ? -50 : wide + 50, y0 = scrollY + 90;
    var mx = (x0 + to.cx) / 2, my = Math.max(y0 + 40, to.y - 40), R = wide < 640 ? 30 : 46;
    var plain = Date.now() - lastFlight < 20000, ms = plain ? 1000 : 1500;
    lastFlight = Date.now();
    var arc = ["A", R, R, 0, 0, way > 0 ? 0 : 1, mx, ""].join(" ");
    var line = document.createElementNS("http://www.w3.org/2000/svg", "path");
    line.setAttribute("d", ["M", x0, y0, "C", x0 + way * 160, y0 + 60, mx - way * 150, my, mx, my].join(" ") +
      (plain ? "" : arc + (my - 2 * R) + arc + my) +
      ["C", mx + way * 140, my, to.cx - way * 70, to.y - 110, to.cx, to.cy].join(" "));
    var total = line.getTotalLength(), trail = 0, start = performance.now();
    var plane = fx.appendChild(toy("plane"));
    (function step(now) {
      var t = clamp((now - start) / ms, 0, 1), gone = total * (0.45 * t + 0.55 * t * t * (3 - 2 * t));
      var p = line.getPointAtLength(gone), a = line.getPointAtLength(gone - 1), b = line.getPointAtLength(gone + 1);
      plane.style.transform = at(p.x - 23, p.y - 17) + "rotate(" + Math.atan2(b.y - a.y, b.x - a.x) + "rad) scaleY(" + way + ")";
      for (; trail < gone; trail += 12) {
        var q = line.getPointAtLength(trail), dot = bit("dot");
        dot.style.transform = at(q.x, q.y);
        thenGone(dot, play(dot, [{ opacity: 1 }, { opacity: 0 }], 1100, { easing: "ease-in" }));
      }
      if (t < 1) { requestAnimationFrame(step); return; }
      art.classList.remove("due");
      r.show();
      shake(art);
      if (r.bad) crash(plane, to, way, box(art).b - 14);
      else { plane.remove(); puff(to.cx, to.cy, 8, "spark", 70, 60); }
    })(start);
  }
  function crash(plane, to, way, floor) {
    var x = clamp(to.cx - way * 120, 30, root.clientWidth - 30) - 23;
    for (var i = 0; i < 5; i++) setTimeout(function () { puff(to.cx + rnd(-14, 14), to.y + 6, 3, "smoke", 20, 80); }, i * 160);
    plane.style.transform = "";
    play(plane, [
      { transform: at(to.cx - 23, to.cy - 17), easing: RISE },
      { transform: at((to.cx - 23 + x) / 2, to.y - 70) + turn(-way * 380), offset: 0.45, easing: FALL },
      { transform: at(x, floor - 17) + turn(-way * 745), offset: 0.9 },
      { transform: at(x, floor - 12) + turn(-way * 732) + size(1, 0.7) }
    ], 950, { fill: "forwards" }).onfinish = function () {
      puff(x + 23, floor, 6, "", 50, 16);
      thenGone(plane, play(plane, [{ opacity: 1 }, { opacity: 0 }], 400, { delay: 1300, fill: "forwards" }));
    };
  }

  /* ---------- it rains on a machine that cannot be reached ---------- */

  var wasDown = new WeakMap(), lastParty = 0;

  function weather() {
    var back = 0;
    machines().forEach(function (dev) {
      var art = artOf(dev), cloud = find(".cloud", art), before = wasDown.get(dev);
      wasDown.set(dev, isDown(dev));
      if (isDown(dev)) {
        if (!cloud) cloud = art.appendChild(toy("cloud"));
        if (before === false && lively(art)) strike(art, cloud);
      } else if (before) {
        back++;
        if (lively(art)) clearUp(art, cloud);
        else if (cloud) cloud.remove();
      }
    });
    /* Everyone is back. Not more than once in five minutes: a bad network comes and goes. */
    if (back && !find("#desk .off, #desk .some-off") && Date.now() - lastParty > 300000 && lively($("room"))) {
      lastParty = Date.now();
      setTimeout(function () { wave(); confetti(70); }, 700);
    }
  }
  function strike(art, cloud) {
    var b = box(art), bolt = fx.appendChild(toy("bolt")), x = b.cx - 17, glass = find(".glass", art);
    thenGone(bolt, play(bolt, [
      { transform: at(x, b.y - 120), opacity: 0 },
      { transform: at(x, b.y - 46), opacity: 1, offset: 0.25 },
      { transform: at(x, b.y - 46), opacity: 1, offset: 0.6 },
      { transform: at(x, b.y - 46), opacity: 0 }
    ], 520));
    play(art, [0, 6, -6, 5, -4, 2, 0].map(function (d) { return { transform: at(d, 0) }; }), 420, { delay: 130 });
    play(cloud, [{ transform: at(60, 0) + size(0.5, 0.5), opacity: 0 }, { transform: "none", opacity: 1 }], 520, { delay: 300, fill: "backwards", easing: SPRING });
    puff(b.cx, b.y + 8, 6, "smoke", 30, 70);
    /* An old television switching off. */
    if (glass) play(glass, [
      { clipPath: "inset(0)", filter: "brightness(2.4)" },
      { clipPath: "inset(49% 0)", filter: "brightness(6)", offset: 0.6 },
      { clipPath: "inset(49% 50%)", filter: "brightness(6)" }
    ], 420);
  }
  function clearUp(art, cloud) {
    var b = box(art), r = box($("room")), R = Math.max(130, b.w * 1.15), w = 2 * R + 20;
    if (cloud) thenGone(cloud, play(cloud, [{ transform: "none", opacity: 1 }, { transform: at(0, -30) + size(1.25, 1.25), opacity: 0 }], 420, { easing: "ease-in", fill: "forwards" }));
    var bow = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    bow.setAttribute("class", "bow");
    bow.setAttribute("aria-hidden", "true");
    bow.setAttribute("viewBox", [-R - 10, -R - 10, w, R + 10].join(" "));
    bow.style.cssText = "width:" + w + "px;height:" + (R + 10) + "px;left:" + (b.cx - R - 10 - r.x) + "px;top:" + (b.b - R - 10 - r.y) + "px";
    for (var i = 0; i < 5; i++) {
      var k = R - i * 9, p = document.createElementNS("http://www.w3.org/2000/svg", "path");
      p.setAttribute("class", "p" + (i + 1));
      p.setAttribute("pathLength", "1");
      p.setAttribute("d", ["M", -k, 0, "A", k, k, 0, 0, 1, k, 0].join(" "));
      bow.appendChild(p);
      play(p, [{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], 700, { delay: i * 60, fill: "backwards", easing: "cubic-bezier(.4,0,.2,1)" });
    }
    /* First in the room, so that it stands behind the machines. */
    $("room").prepend(bow);
    thenGone(bow, play(bow, [{ opacity: 1 }, { opacity: 0 }], 700, { delay: 2300, fill: "forwards" }));
    hop(art, 30, 100);
  }
  function wave() {
    devices().forEach(function (dev, i, list) {
      [0, 1].forEach(function (again) {
        play(artOf(dev), [
          { transform: "none" },
          { transform: size(1.06, 0.9), offset: 0.2, easing: RISE },
          { transform: at(0, -34) + size(0.95, 1.06), offset: 0.5, easing: FALL },
          { transform: size(1.08, 0.9), offset: 0.8 },
          { transform: "none" }
        ], 620, { delay: i * 110 + again * (list.length * 110 + 200) });
      });
    });
  }

  /* ---------- a cat lies on the machine used last, because it is warm ---------- */

  var cat = toy("cat"), perch = null, leaping = false, home = "", awake = 0, napTimer = 0, settleTimer = 0;

  function pose(name) { cat.className = "cat " + name; }
  function sitOn(dev) {
    artOf(dev).appendChild(cat);
    cat.style.width = "";
    perch = dev;
    clearTimeout(napTimer);
    napTimer = setTimeout(function () { if (!leaping) pose("nap"); }, 5000);
  }
  /* Goes to the warm machine, unless it has just been startled off it. */
  function settle() {
    clearTimeout(settleTimer);
    if (leaping || Date.now() < awake) { settleTimer = setTimeout(settle, Math.max(400, awake - Date.now())); return; }
    var dev = machine(home);
    if (!dev) { cat.remove(); return; }
    if (perch === dev && cat.isConnected) return;
    /* It is simply there when the page opens, unless the machines made an entrance too. */
    if (perch || entered) leap(dev);
    else { pose("nap"); sitOn(dev); }
  }
  function leap(dev) {
    var art = artOf(dev), to = box(art), wide = parseFloat(getComputedStyle(art).fontSize) * 8;
    if (!lively(art)) { pose("sit"); sitOn(dev); return; }
    var r = box($("room")), x0 = -wide, y0 = r.y + r.h / 2;
    if (cat.isConnected) { var b = box(cat); x0 = b.cx; y0 = b.b - b.h * 0.07; }
    leaping = true;
    fx.appendChild(cat);
    cat.style.width = wide + "px";
    pose("fly");
    /* A parabola, with the cat along it. */
    var way = to.cx < x0 ? -1 : 1, far = Math.abs(to.cx - x0), top = 2 * (Math.min(y0, to.y) - rnd(50, 90)) - (y0 + to.y) / 2, frames = [];
    for (var i = 0; i <= 24; i++) {
      var u = i / 24, v = 1 - u, dy = 2 * v * (top - y0) + 2 * u * (to.y - top);
      frames.push({
        transform: at(v * x0 + u * to.cx, v * v * y0 + 2 * u * v * top + u * u * to.y) + "scaleX(" + way + ") " +
          turn(Math.atan2(dy, Math.max(60, far)) * 35) + at(-wide / 2, -wide * 0.8)
      });
    }
    play(cat, frames, 480 + Math.hypot(far, to.y - y0) * 0.45).onfinish = function () {
      leaping = false;
      pose("sit");
      if (!dev.isConnected) { cat.remove(); return; }
      sitOn(dev);
      squash(art, 0.07);
      squash(cat, 0.2);
    };
  }
  function elsewhere() { return any(machines().filter(function (d) { return d !== perch && !isDown(d); })); }
  function startle() {
    if (leaping) return;
    var from = perch;
    awake = Date.now() + 20000;
    settleTimer = setTimeout(settle, 20000);
    if (still.matches) { pose("sit"); sitOn(elsewhere() || from); return; }
    leaping = true;
    pose("fly");
    play(cat, [{ transform: "none", easing: RISE }, { transform: at(0, -60) + turn(-20), easing: FALL }, { transform: "none" }], 460).onfinish = function () {
      leaping = false;
      pose("sit");
      var to = elsewhere();
      if (to) leap(to);
      else sitOn(from);
    };
  }
  /* The cat is inside the machine's button, which must not hear about it. */
  cat.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
  cat.addEventListener("click", function (e) { e.stopPropagation(); e.preventDefault(); startle(); });
  var looking = 0;
  addEventListener("pointermove", function (e) {
    if (looking || !cat.classList.contains("sit") || !lively(cat)) return;
    looking = requestAnimationFrame(function () {
      looking = 0;
      var b = cat.getBoundingClientRect(), dx = e.clientX - b.left - b.width / 2, dy = e.clientY - b.top, far = Math.hypot(dx, dy) || 1;
      find(".look", cat).style.transform = at(dx / far * 2.4, dy / far * 1.4);
    });
  });

  /* ---------- the lamp: pull it, and it is night ---------- */

  var night = matchMedia("(prefers-color-scheme: dark)");
  var hang = $("hang"), pull = $("pull"), cord = find(".cord", hang), unit = find(".unit", hang);
  var MAX_ANGLE = 1.25, MAX_SPIN = 8, MAX_VLEN = 900;
  var anchor = 0, rest = 0, small = 1, len = 0, vlen = 0, angle = 0, spin = 0, hand = null, swinging = false;
  var flickTimer = 0, transitioning = false, lastFlickAt = 0, draggedFlick = false;

  function theme() { return root.dataset.theme || (night.matches ? "dark" : "light"); }
  function showTheme(t) {
    if (t === (night.matches ? "dark" : "light")) delete root.dataset.theme;
    else root.dataset.theme = t;
  }
  function tellTheme() {
    var wall = getComputedStyle(root).getPropertyValue("--wall").trim();
    pull.setAttribute("aria-pressed", String(theme() === "dark"));
    every('meta[name="theme-color"]').forEach(function (m) { m.content = wall; });
  }
  /* Back to what the system wants: forget the choice, and follow the system again. */
  function chooseTheme(t) {
    showTheme(t);
    document.cookie = pull.dataset.cookie + "=" + (root.dataset.theme || "") + ";path=/;samesite=lax;max-age=" + (root.dataset.theme ? 31536000 : 0);
    tellTheme();
  }
  function clearFlickTimer() {
    if (flickTimer) { clearTimeout(flickTimer); flickTimer = 0; }
  }
  function flick() {
    clearFlickTimer();
    var now = Date.now();
    if (transitioning || now - lastFlickAt < 180) return;
    lastFlickAt = now;
    var next = theme() === "dark" ? "light" : "dark";
    if (!document.startViewTransition || still.matches) { chooseTheme(next); return; }
    transitioning = true;
    var s = scene.getBoundingClientRect(), x = s.left + anchor + Math.sin(angle) * len, y = s.top + Math.cos(angle) * len + 30;
    var R = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y)), where = "px at " + x + "px " + y + "px)";
    var vt;
    try {
      vt = document.startViewTransition(function () { chooseTheme(next); });
    } catch (e) {
      transitioning = false;
      chooseTheme(next);
      return;
    }
    vt.ready.then(function () {
      root.animate({ clipPath: ["circle(0" + where, "circle(" + R + where] }, { duration: 650, easing: "cubic-bezier(.5,0,.2,1)", pseudoElement: "::view-transition-new(root)" });
    }, function () { /* The page went away or another one began: the theme has changed all the same. */ });
    Promise.resolve(vt.finished).then(function () { transitioning = false; }, function () { transitioning = false; });
  }
  night.addEventListener("change", tellTheme);
  tellTheme();

  function drawLamp() {
    var x = anchor + Math.sin(angle) * len, y = Math.cos(angle) * len, lean = turn(-angle * 57.3 - spin * 2);
    cord.setAttribute("d", ["M", anchor, -4, "Q", anchor + Math.sin(angle) * len * 0.5 - spin * 5, y / 2, x, y].join(" "));
    unit.style.transform = at(x, y) + lean + size(small, small);
    pull.style.transform = at(x, y) + lean + size(small, small);
  }
  /* It hangs in a gap between the words of the top bar, and no lower than the words under it. */
  function hangLamp() {
    var s = scene.getBoundingClientRect(), wide = s.width, words = [];
    every(".bar > *, #intro > *", scene).forEach(function (n) {
      if (n.hidden || !n.getClientRects().length) return;
      var r = document.createRange();
      r.selectNodeContents(n.tagName === "DETAILS" ? n.firstElementChild : n);
      words = words.concat(Array.from(r.getClientRects()));
    });
    small = wide < 768 ? 0.85 : 1;
    var half = 32 * small, want = wide * 0.64, x = 0, edge = wide, low = 88 + 66 * small;
    words.filter(function (r) { return r.top - s.top < 44; }).sort(function (a, b) { return a.left - b.left; }).forEach(function (r) {
      var next = r.left - s.left, spot = clamp(want, edge + half + 8, next - half - 8);
      if (next - edge > 2 * half && (!x || Math.abs(spot - want) < Math.abs(x - want))) x = spot;
      edge = r.right - s.left;
    });
    hang.hidden = pull.hidden = !x;
    if (!x) return;
    words.forEach(function (r) { if (r.right - s.left > x - half && r.left - s.left < x + half) low = Math.min(low, r.top - s.top - 4); });
    var dev = find("#desk > li > .dev"), shelf = dev ? box(dev).y - scrollY - s.top + wallOf(dev) : s.height;
    hang.style.height = shelf + "px";
    if (Math.abs(x - anchor) > 1 || Math.abs(low - 66 * small - rest) > 1) {
      anchor = x;
      rest = Math.max(4, low - 66 * small);
      if (!len || still.matches) len = rest;
      swing();
    }
    if (!swinging) drawLamp();
  }
  var moved = new ResizeObserver(hangLamp);
  every(".bar > *, #intro > *", scene).concat(scene).forEach(function (n) { moved.observe(n); });
  function swing() {
    if (swinging) return;
    if (still.matches) { angle = spin = vlen = 0; len = rest; drawLamp(); return; }
    var last = performance.now();
    swinging = true;
    (function step(now) {
      var dt = clamp((now - last) / 1000, 0.001, 0.024);
      last = now;
      if (hand) {
        var targetAngle = clamp(Math.atan2(hand.x - anchor, Math.max(20, hand.y)), -MAX_ANGLE, MAX_ANGLE);
        var targetLen = clamp(Math.hypot(hand.x - anchor, hand.y), rest * 0.7, rest + 44);
        var k = 1 - Math.exp(-dt * 26), was = angle;
        angle = clamp(angle + (targetAngle - angle) * k, -MAX_ANGLE, MAX_ANGLE);
        len = clamp(len + (targetLen - len) * k, Math.max(4, rest * 0.6), rest + 52);
        spin = clamp((angle - was) / dt * 0.45, -MAX_SPIN, MAX_SPIN);
        vlen = 0;
      } else {
        spin = clamp(spin + (-Math.sin(angle) * 34 - spin * 1.35) * dt, -MAX_SPIN, MAX_SPIN);
        angle += spin * dt;
        if (angle > MAX_ANGLE) { angle = MAX_ANGLE; if (spin > 0) spin = -spin * 0.35; }
        else if (angle < -MAX_ANGLE) { angle = -MAX_ANGLE; if (spin < 0) spin = -spin * 0.35; }
        vlen = clamp(vlen + ((rest - len) * 420 - vlen * 14) * dt, -MAX_VLEN, MAX_VLEN);
        len = clamp(len + vlen * dt, Math.max(4, rest * 0.55), rest + 56);
      }
      if (!isFinite(angle) || !isFinite(spin) || !isFinite(len) || !isFinite(vlen)) {
        angle = spin = vlen = 0;
        len = rest;
      }
      drawLamp();
      swinging = Boolean(hand) || Math.abs(spin) > 0.02 || Math.abs(angle) > 0.004 || Math.abs(vlen) > 3 || Math.abs(len - rest) > 0.5;
      if (swinging) requestAnimationFrame(step);
    })(last);
  }
  var tugged = 0;
  pull.addEventListener("pointerdown", function (e) {
    clearFlickTimer();
    var x = anchor + Math.sin(angle) * len, y = Math.cos(angle) * len;
    if (pull.setPointerCapture) { try { pull.setPointerCapture(e.pointerId); } catch (err) {} }
    tugged = 0;
    draggedFlick = false;
    hand = { x: x, y: y, dx: e.pageX - x, dy: e.pageY - y };
    swing();
  });
  pull.addEventListener("pointermove", function (e) {
    if (!hand) return;
    hand.x = e.pageX - hand.dx;
    hand.y = e.pageY - hand.dy;
    tugged = Math.max(tugged, Math.hypot(hand.x - anchor, hand.y) - rest);
  });
  ["pointerup", "pointercancel"].forEach(function (type) {
    pull.addEventListener(type, function () {
      if (!hand) return;
      hand = null;
      /* A pull can end off the button, where no click follows. */
      if (type === "pointerup" && tugged > 12) {
        draggedFlick = true;
        clearFlickTimer();
        flickTimer = setTimeout(function () { flickTimer = 0; flick(); }, 60);
      }
    });
  });
  pull.addEventListener("click", function (e) {
    if (e.detail && (draggedFlick || tugged > 12)) { draggedFlick = false; tugged = 0; return; }
    draggedFlick = false;
    tugged = 0;
    clearFlickTimer();
    if (!still.matches) { len = clamp(len + 14, Math.max(4, rest * 0.7), rest + 44); swing(); }
    flick();
  });
  /* Brushing past sets it swinging, without dodging a pointer aimed at the pull button. */
  scene.addEventListener("pointermove", function (e) {
    if (hand || hang.hidden || still.matches || e.pointerType !== "mouse" || !e.movementX) return;
    if (e.target === pull || (e.target && e.target.closest && e.target.closest("#pull"))) return;
    if (pull.matches && pull.matches(":hover")) return;
    var s = scene.getBoundingClientRect();
    if (Math.hypot(e.clientX - s.left - anchor - Math.sin(angle) * len, e.clientY - s.top - Math.cos(angle) * len - 24) > 46) return;
    spin = clamp(spin + clamp(e.movementX, -6, 6) * 0.025, -MAX_SPIN, MAX_SPIN);
    swing();
  });

  /* ---------- pick a machine up and throw it ---------- */

  var bodies = new Map();

  addEventListener("pointerdown", function (e) {
    var art = e.target.closest("#desk .art");
    if (!art || e.button || e.pointerType !== "mouse" || still.matches) return;
    var h = bodies.get(art) || { art: art, dev: art.closest(".dev"), x: 0, y: 0, vx: 0, vy: 0, tilt: 0, vtilt: 0, flat: 0, vflat: 0, moving: false };
    var dx = e.pageX - h.x, dy = e.pageY - h.y;
    h.held = true;
    h.tx = h.x;
    h.ty = h.y;
    function move(m) {
      var x = m.pageX - dx, y = m.pageY - dy;
      /* Less than this is a click with an unsteady hand. */
      if (!h.moving && Math.hypot(x, y) < 8) return;
      h.tx = x;
      h.ty = y > 0 ? y * 0.12 : y;
      if (h.moving) return;
      h.moving = true;
      bodies.set(art, h);
      airborne.add(h.dev);
      h.dev.classList.add("held");
      root.classList.add("holding");
      if (perch === h.dev && !leaping) { awake = Date.now() + 8000; var to = elsewhere(); if (to) leap(to); }
      toss(h);
    }
    function drop() {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", drop);
      removeEventListener("pointercancel", drop);
      root.classList.remove("holding");
      h.held = false;
      if (!h.moving) return;
      /* A throw is not a click. */
      function swallow(c) { c.stopImmediatePropagation(); c.preventDefault(); }
      addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(function () { removeEventListener("click", swallow, true); }, 0);
    }
    addEventListener("pointermove", move);
    addEventListener("pointerup", drop);
    addEventListener("pointercancel", drop);
  });

  function toss(h) {
    var last = performance.now(), w = weightOf(h.dev);
    (function step(now) {
      var dt = clamp((now - last) / 1000, 0.001, 0.032), lean = 0;
      last = now;
      if (h.held) {
        var x = h.x, y = h.y, k = 1 - Math.exp(-dt * 24);
        h.x += (h.tx - h.x) * k;
        h.y += (h.ty - h.y) * k;
        h.vx = h.vx * 0.6 + (h.x - x) / dt * 0.4;
        h.vy = h.vy * 0.6 + (h.y - y) / dt * 0.4;
        lean = clamp(h.vx * 0.03, -32, 32);
      } else {
        h.vy += 3400 * dt;
        h.y += h.vy * dt;
        h.vx += (-h.x * 46 - h.vx * 5) * dt;
        h.x += h.vx * dt;
        if (h.y >= 0) {
          var hit = h.vy;
          h.y = 0;
          h.vy = hit > 160 ? -hit * 0.4 : 0;
          if (hit > 160) {
            h.vflat += hit * 0.0042;
            h.vtilt += h.vx * 0.1;
            land(h.dev, hit > 600 ? w * Math.min(1.6, hit / 1300) : 0);
            if (hit > 1500) dizzy(h.art);
          }
        }
      }
      h.vtilt += ((lean - h.tilt) * 150 - h.vtilt * 11) * dt;
      h.tilt += h.vtilt * dt;
      h.vflat += (-h.flat * 520 - h.vflat * 20) * dt;
      h.flat += h.vflat * dt;
      h.art.style.transform = at(h.x, h.y) + turn(h.tilt) + size(1 + h.flat * 0.7, 1 - h.flat);
      var calm = !h.held && h.y === 0 && Math.abs(h.vy) < 60 && Math.abs(h.x) < 0.6 && Math.abs(h.vx) < 8 && Math.abs(h.tilt) < 0.4 && Math.abs(h.flat) < 0.01;
      if (!calm && h.art.isConnected) { requestAnimationFrame(step); return; }
      h.art.style.transform = "";
      h.dev.classList.remove("held");
      airborne.delete(h.dev);
      bodies.delete(h.art);
    })(last);
  }
  function dizzy(art) {
    var b = box(art);
    for (var i = 0; i < 4; i++) {
      var s = bit("star"), frames = [];
      s.textContent = "★";
      for (var k = 0; k <= 30; k++) {
        var a = k / 30 * Math.PI * 4 + i * Math.PI / 2, near = 0.8 + Math.sin(a) * 0.35;
        frames.push({ transform: at(b.cx - 7 + Math.cos(a) * 46, b.y - 22 + Math.sin(a) * 11) + size(near, near), opacity: Math.min(1, (30 - k) / 5) });
      }
      thenGone(s, play(s, frames, 1500));
    }
  }

  /* ---------- five clicks on the name: disco ---------- */

  var clicks = 0, clickedAt = 0, party = false;

  $("brand").addEventListener("click", function () {
    clicks = Date.now() - clickedAt < 700 ? clicks + 1 : 1;
    clickedAt = Date.now();
    if (clicks === 5 && !party && lively($("room"))) disco();
  });
  function disco() {
    var floor = document.createElement("div"), ball = toy("ball"), high = parseFloat(hang.style.height) || scene.clientHeight, tiles = "";
    party = true;
    clicks = 0;
    root.dataset.theme = "dark";
    floor.className = "disco";
    floor.style.height = high + "px";
    for (var i = 0; i < 50; i++) {
      var spot = bit("spot p" + (1 + i % 5), floor);
      spot.style.cssText = "left:" + rnd(-2, 100) + "%;top:" + rnd(-20, high) + "px;animation-duration:" + rnd(1.4, 2.8) + "s;animation-delay:" + -rnd(0, 3) + "s";
    }
    for (var y = 0; y < 10; y++) for (var x = -10; x < 10; x++) {
      tiles += '<rect x="' + x * 10 + '" y="' + (y * 9.4 + 1) + '" width="9" height="8.4" fill="var(--' + any(["paper", "paper-2", "paper-3", "party-4", "party-5"]) + ')"/>';
    }
    find("svg", ball).innerHTML = "<g>" + tiles + "</g>";
    scene.append(floor, ball);
    hang.style.opacity = 0;
    play(ball, [{ transform: at(0, -260) }, { transform: at(0, 14), offset: 0.6 }, { transform: at(0, -8), offset: 0.8 }, { transform: "none" }], 900, { easing: "ease-out" });
    play(find("g", ball), [{ transform: "none" }, { transform: at(100, 0) }], 1600, { iterations: Infinity });
    play(floor, [{ opacity: 0 }, { opacity: 1 }], 900);
    /* A machine that is down does not feel like dancing. */
    var dancers = devices().filter(function (d) { return !isDown(d); }).map(function (dev, n) {
      var side = n % 2 ? 7 : -7, down = { transform: size(1.06, 0.92), easing: "ease-out" };
      var scr = find(".scr", dev);
      if (scr) {
        var eq = scr.appendChild(document.createElement("span"));
        eq.className = "eq";
        for (var k = 0; k < (weightOf(dev) < 0.5 ? 4 : 7); k++) {
          var bar = bit("p" + (1 + k % 5), eq);
          bar.style.cssText = "animation-duration:" + rnd(0.35, 0.6) + "s;animation-delay:" + -rnd(0, 1) + "s";
        }
      }
      return play(artOf(dev), [down, { transform: at(0, -22) + turn(side), easing: "ease-in" }, down, { transform: at(0, -22) + turn(-side), easing: "ease-in" }, down], 960, { iterations: Infinity, delay: n % 2 * 240 });
    });
    setTimeout(confetti, 1200, 60);
    setTimeout(function () {
      dancers.forEach(function (a) { a.cancel(); });
      every(".eq").forEach(function (n) { n.remove(); });
      thenGone(ball, play(ball, [{ transform: "none" }, { transform: at(0, -280) }], 400, { easing: "ease-in", fill: "forwards" }));
      thenGone(floor, play(floor, [{ opacity: 1 }, { opacity: 0 }], 400, { fill: "forwards" }));
      setTimeout(function () {
        hang.style.opacity = "";
        showTheme(chosen());
        party = false;
      }, 400);
    }, 7500);
  }
  /* The theme from before the disco. */
  function chosen() {
    var m = document.cookie.match(new RegExp("(?:^|; )" + pull.dataset.cookie + "=(light|dark)"));
    return m ? m[1] : night.matches ? "dark" : "light";
  }

  /* ---------- each time the desk is drawn ---------- */

  var begun = false, quietUntil = 0;

  document.addEventListener("desk", function (e) {
    var wait = 0;
    weather();
    if (!begun && devices().length) {
      begun = true;
      if (lively($("room")) && firstToday()) wait = enter();
    }
    if (e.detail.ran.length) {
      e.preventDefault();
      if (deliver(e.detail.ran)) wait = Math.max(wait, 2200);
    }
    home = e.detail.warm;
    /* The cat waits until things have landed. */
    quietUntil = Math.max(quietUntil, Date.now() + wait);
    clearTimeout(settleTimer);
    settleTimer = setTimeout(settle, quietUntil - Date.now());
  });
})();
`;
