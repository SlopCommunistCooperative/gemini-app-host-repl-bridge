import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { DASHBOARD_CLIENT } from "../src/ui/dashboard-client.js";
import { pickLang } from "../src/ui/i18n.js";
import { MESSAGES, type MessageKey } from "../src/ui/messages.js";
import { PLAY_CLIENT } from "../src/ui/play-client.js";
import {
  type PagePrefs,
  pickPrefs,
  renderConsentPage,
  renderDashboardPage,
  renderLoginPage,
  renderMessagePage,
} from "../src/ui/templates.js";

const keys = Object.keys(MESSAGES) as MessageKey[];
const everyPage = (prefs: Partial<PagePrefs> = {}) => [
  renderDashboardPage(prefs),
  renderLoginPage(prefs),
  renderConsentPage({ ...prefs, clientName: "x", redirectUri: "x", fields: {} }),
  renderMessagePage({ ...prefs, kind: "auth_error" }),
];
const holes = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("page language", () => {
  it("follows the browser, unless the reader has chosen", () => {
    expect(pickLang("zh-CN,zh;q=0.9,en;q=0.8", undefined)).toBe("zh");
    expect(pickLang("en-GB,en;q=0.9,zh;q=0.1", undefined)).toBe("en");
    expect(pickLang("fr-FR,fr;q=0.9,zh;q=0.5,en;q=0.4", undefined)).toBe("zh");
    expect(pickLang("fr", undefined)).toBe("en");
    expect(pickLang(undefined, undefined)).toBe("en");
    expect(pickLang("zh-CN", "a=b; host_repl_lang=en")).toBe("en");
    expect(pickLang("en", "host_repl_lang=xx")).toBe("en");
  });

  it("marks the page with it", () => {
    expect(renderLoginPage({ lang: "zh" })).toContain('<html lang="zh-Hans">');
    expect(renderLoginPage()).toContain('<html lang="en">');
  });
});

describe("page theme", () => {
  it("follows the system, unless the reader has chosen", () => {
    expect(pickPrefs("zh", undefined)).toEqual({ lang: "zh", theme: undefined });
    expect(pickPrefs("en", "a=b; host_repl_theme=dark").theme).toBe("dark");
    expect(pickPrefs("en", "host_repl_theme=light; a=b").theme).toBe("light");
    expect(pickPrefs("en", "host_repl_theme=pink").theme).toBeUndefined();
  });

  it("is the same on every page", () => {
    for (const html of everyPage()) expect(html).toContain('<html lang="en">');
    for (const html of everyPage({ theme: "dark" })) {
      expect(html).toContain('<html lang="en" data-theme="dark">');
      expect(html).not.toContain('name="theme-color" content="#d3e6f5"');
    }
  });
});

describe("page strings", () => {
  it("are in both languages with the same placeholders", () => {
    for (const key of keys) {
      const { en, zh } = MESSAGES[key];
      expect(en.trim(), key).not.toBe("");
      expect(zh, key).toMatch(/[\u4e00-\u9fff]|^(SSH|HTTP|Shell)$/);
      expect(holes(zh), key).toEqual(holes(en));
    }
  });

  it("say machine and hub rather than node or fleet", () => {
    for (const key of keys) {
      const en = MESSAGES[key].en.replace(/\bNODES_CONFIG\b|\bnodes\.json\b/g, "");
      const zh = MESSAGES[key].zh.replace(/\bNODES_CONFIG\b|\bnodes\.json\b/g, "");
      expect(en, `${key}.en`).not.toMatch(/\b(nodes?|fleet)\b/i);
      expect(zh, `${key}.zh`).not.toMatch(/节点|集群|机群|\b(nodes?|fleet)\b/i);
    }
  });

  it("are all used, and nothing asks for one that does not exist", () => {
    const dir = path.resolve(__dirname, "../src/ui");
    const source = fs
      .readdirSync(dir)
      .filter((f) => f !== "messages.ts")
      .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
      .join("\n");
    // Keys built at run time, such as t("event_" + name) or t(`login_hint_${kind}`).
    const families = [
      /^event_/,
      /^connection_/,
      /^login_/,
      /^consent_/,
      /_(title|body|one|other)$/,
    ];
    const unused = keys.filter(
      (k) => !source.includes(`"${k}"`) && !families.some((f) => f.test(k)),
    );
    expect(unused).toEqual([]);

    const asked = [...DASHBOARD_CLIENT.matchAll(/\bt\("([a-z_]+)"[,)]/g)].map((m) => m[1]);
    expect(asked.length).toBeGreaterThan(20);
    expect(asked.filter((k) => !keys.includes(k as MessageKey))).toEqual([]);
    const plurals = [...DASHBOARD_CLIENT.matchAll(/\bcount\("([a-z_]+)"/g)].map((m) => m[1]);
    for (const p of plurals) {
      expect(keys).toContain(`${p}_one`);
      expect(keys).toContain(`${p}_other`);
    }
  });
});

describe("dashboard page", () => {
  const scripts = [DASHBOARD_CLIENT, PLAY_CLIENT];

  it("has browser scripts that parse and can be inlined", () => {
    for (const script of scripts) {
      expect(() => new vm.Script(script)).not.toThrow();
      expect(script).not.toMatch(/<\/script|`|\$\{/i);
    }
  });

  it("has every element its scripts look up", () => {
    const html = renderDashboardPage();
    const ids = [...scripts.join("\n").matchAll(/\$\("([a-z-]+)"\)/g)].map((m) => m[1]);
    for (const id of ids) expect(html).toContain(`id="${id}"`);

    const toybox = /<template id="toys">.*?<\/template>/s.exec(html)?.[0];
    const toys = [...PLAY_CLIENT.matchAll(/\btoy\("([a-z]+)"\)/g)].map((m) => m[1]);
    expect(toys.length).toBeGreaterThan(3);
    for (const toy of toys) expect(toybox).toMatch(new RegExp(`class="${toy}[ "]`));
  });

  it("carries the first data without letting it break out of its block", () => {
    const html = renderDashboardPage({
      initial: { audit: [{ args: { command: "echo '</script><script>alert(1)</script>'" } }] },
    });
    expect(html).not.toContain("<script>alert(1)");
    const boot = /id="boot">(.*?)<\/script>/s.exec(html)?.[1] ?? "";
    expect(JSON.parse(boot).initial.audit[0].args.command).toContain("</script>");
  });

  it("draws tablets as tablets even when tagged with android or phone", () => {
    const html = renderDashboardPage();
    expect(html).toContain(".tablet .scr");
    expect(html).toContain(".tablet .eq");
    expect(html).toContain(".tablet .cloud");

    const kindOfMatch = /var KINDS = \[.*?\];\s*function kindOf\(n\) \{.*?\n {2}\}/s.exec(
      DASHBOARD_CLIENT,
    );
    expect(kindOfMatch).not.toBeNull();
    const kindOf = vm.runInNewContext(`${kindOfMatch?.[0]}; kindOf`) as (n: {
      tags?: string[];
      platform?: string;
    }) => string;

    expect(
      kindOf({ tags: ["android", "xiaomi", "tablet", "phone", "mobile"], platform: "android" }),
    ).toBe("tablet");
    expect(kindOf({ tags: ["ipad"], platform: "ios" })).toBe("tablet");
    expect(kindOf({ tags: ["pad"], platform: "android" })).toBe("tablet");
    expect(kindOf({ tags: ["tablet"], platform: "win32" })).toBe("tablet");
    expect(kindOf({ platform: "ipados" })).toBe("tablet");
    expect(kindOf({ tags: ["android", "phone", "mobile"], platform: "android" })).toBe("phone");
  });

  it("asks for nothing outside the hub", () => {
    for (const html of everyPage()) {
      expect(html).not.toMatch(/(?:src|href)="(?:https?:)?\/\//);
      expect(html).not.toMatch(/url\(|@import/);
    }
  });

  it("includes enrollment copy and dynamic pending payloads in #boot", () => {
    const initial = {
      ok: true,
      now: Date.now(),
      hub: {
        features: { dynamic_nodes: true, enroll_enabled: true, enroll_auto_approve: false },
        pending_nodes: 1,
      },
      nodes: [{ id: "edge-1", type: "agent", online: false, source: "dynamic", status: "pending" }],
      audit: [],
    };
    const enHtml = renderDashboardPage({ lang: "en", initial });
    const enBoot = JSON.parse(/id="boot">(.*?)<\/script>/s.exec(enHtml)?.[1] ?? "{}");
    expect(enBoot.strings.status_pending).toBe("Waiting for approval");
    expect(enBoot.strings.action_approve).toBe("Approve");
    expect(enBoot.strings.event_node_registered).toContain("registered with the hub");
    expect(enBoot.initial.hub.features.dynamic_nodes).toBe(true);
    expect(enBoot.initial.nodes[0].status).toBe("pending");

    const zhHtml = renderDashboardPage({ lang: "zh", initial });
    const zhBoot = JSON.parse(/id="boot">(.*?)<\/script>/s.exec(zhHtml)?.[1] ?? "{}");
    expect(zhBoot.strings.status_pending).toBe("待审批");
    expect(zhBoot.strings.action_rotate_token).toBe("轮换令牌");
    expect(zhBoot.strings.event_default_node_changed).toContain("默认机器");
  });
});

interface MockElement {
  tag: string;
  id: string;
  className: string;
  classList: {
    add: (...names: string[]) => void;
    remove: (...names: string[]) => void;
    toggle: (name: string, force?: boolean) => boolean;
    contains: (name: string) => boolean;
  };
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  style: { setProperty: (k: string, v: string) => void };
  children: MockElement[];
  parent: MockElement | null;
  hidden: boolean;
  disabled: boolean;
  open: boolean;
  value: string;
  title: string;
  placeholder: string;
  maxLength: number;
  type: string;
  clientWidth: number;
  isConnected: boolean;
  textContent: string;
  listeners: Record<string, Array<(ev: Record<string, unknown>) => void>>;
  appendChild: (child: MockElement) => MockElement;
  insertBefore: (child: MockElement, ref: MockElement | null) => MockElement;
  remove: () => void;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  removeAttribute: (k: string) => void;
  addEventListener: (name: string, fn: (ev: Record<string, unknown>) => void) => void;
  click: () => void;
  focus: () => void;
  contains: (other: MockElement | null) => boolean;
  matches: () => boolean;
  getBoundingClientRect: () => { top: number; bottom: number };
  querySelector: (sel: string) => MockElement | null;
  querySelectorAll: (sel: string) => MockElement[];
  findAll: (pred: (el: MockElement) => boolean) => MockElement[];
  textAll: () => string;
}

function mountDashboard(
  initial: Record<string, unknown>,
  onFetch: (url: string, init?: RequestInit) => Promise<{ status: number; body?: unknown }>,
  hash = "",
) {
  const html = renderDashboardPage({ lang: "en", initial });
  const bootText = /id="boot">(.*?)<\/script>/s.exec(html)?.[1] ?? "{}";
  const byId = new Map<string, MockElement>();
  let activeEl: MockElement | null = null;
  const intervals: Array<() => void> = [];

  const makeEl = (tag: string, id = ""): MockElement => {
    let rawText = "";
    const classes = new Set<string>();
    const node: MockElement = {
      tag,
      id,
      get className() {
        return [...classes].join(" ");
      },
      set className(v: string) {
        classes.clear();
        for (const c of String(v || "")
          .split(/\s+/)
          .filter(Boolean)) {
          classes.add(c);
        }
      },
      classList: {
        add: (...names) => {
          for (const n of names) classes.add(n);
        },
        remove: (...names) => {
          for (const n of names) classes.delete(n);
        },
        toggle: (name, force) => {
          const on = force === undefined ? !classes.has(name) : Boolean(force);
          if (on) classes.add(name);
          else classes.delete(name);
          return on;
        },
        contains: (name) => classes.has(name),
      },
      dataset: {},
      attrs: {},
      style: { setProperty: () => {} },
      children: [],
      parent: null,
      hidden: false,
      disabled: false,
      open: false,
      value: "",
      title: "",
      placeholder: "",
      maxLength: 0,
      type: "",
      clientWidth: 1024,
      isConnected: true,
      get textContent() {
        return rawText;
      },
      set textContent(v: string) {
        rawText = String(v ?? "");
        if (rawText === "") {
          for (const c of node.children) c.parent = null;
          node.children = [];
        }
      },
      listeners: {},
      appendChild(child) {
        if (child.parent) child.remove();
        child.parent = node;
        node.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        if (child.parent) child.remove();
        child.parent = node;
        const idx = ref ? node.children.indexOf(ref) : -1;
        if (idx === -1) node.children.push(child);
        else node.children.splice(idx, 0, child);
        return child;
      },
      remove() {
        if (!node.parent) return;
        const i = node.parent.children.indexOf(node);
        if (i !== -1) node.parent.children.splice(i, 1);
        node.parent = null;
      },
      setAttribute(k, v) {
        node.attrs[k] = String(v);
      },
      getAttribute(k) {
        return k in node.attrs ? (node.attrs[k] ?? null) : null;
      },
      removeAttribute(k) {
        delete node.attrs[k];
      },
      addEventListener(name, fn) {
        const list = node.listeners[name] ?? [];
        list.push(fn);
        node.listeners[name] = list;
      },
      click() {
        if (node.disabled) return;
        for (const fn of node.listeners.click ?? []) fn.call(node, { target: node, detail: 1 });
      },
      focus() {
        activeEl = node;
      },
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === node) return true;
          cur = cur.parent;
        }
        return false;
      },
      matches: () => false,
      getBoundingClientRect: () => ({ top: 100, bottom: 140 }),
      querySelector(sel) {
        return node.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        if (sel === "[data-id]") return node.findAll((x) => "id" in x.dataset);
        if (sel.startsWith(".")) {
          const cls = sel.slice(1);
          return node.findAll((x) => x.classList.contains(cls));
        }
        return node.findAll((x) => x.tag === sel);
      },
      findAll(pred) {
        const out: MockElement[] = [];
        const walk = (cur: MockElement) => {
          for (const c of cur.children) {
            if (pred(c)) out.push(c);
            walk(c);
          }
        };
        walk(node);
        return out;
      },
      textAll() {
        if (!node.children.length) return rawText;
        return [rawText, ...node.children.map((c) => c.textAll())].filter(Boolean).join(" ");
      },
    };
    if (id) byId.set(id, node);
    return node;
  };

  for (const m of html.matchAll(/\bid="([a-z-]+)"/g)) {
    const id = m[1];
    if (id && !byId.has(id)) makeEl("div", id);
  }
  const bootEl = byId.get("boot");
  if (bootEl) bootEl.textContent = bootText;
  const menuEl = byId.get("menu");
  if (menuEl) menuEl.appendChild(makeEl("summary"));

  const loc = { origin: "https://hub.example", pathname: "/", search: "", hash, href: "/" };
  const doc = {
    hidden: false,
    documentElement: makeEl("html"),
    body: makeEl("body"),
    get activeElement() {
      return activeEl;
    },
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => makeEl(tag),
    addEventListener: () => {},
    dispatchEvent: () => true,
    execCommand: () => true,
  };
  const fetchCalls: Array<{ url: string; method: string; body?: string }> = [];
  const confirmCalls: string[] = [];
  const win = {
    isSecureContext: false,
    document: doc,
    location: loc,
    navigator: { languages: ["en-US"] },
    confirm: (msg: string) => {
      confirmCalls.push(msg);
      return true;
    },
    history: {
      replaceState: (_s: unknown, _t: string, nextUrl: string) => {
        const i = nextUrl.indexOf("#");
        loc.hash = i === -1 ? "" : nextUrl.slice(i);
      },
    },
    innerHeight: 900,
    scrollBy: () => {},
    getComputedStyle: () => ({ paddingLeft: "0", paddingRight: "0" }),
    matchMedia: () => ({ matches: false }),
    ResizeObserver: class {
      observe() {}
    },
    CustomEvent: class {
      type: string;
      detail: unknown;
      constructor(type: string, opts?: { detail?: unknown }) {
        this.type = type;
        this.detail = opts?.detail;
      }
    },
    AbortSignal: { timeout: () => undefined },
    URLSearchParams,
    Intl,
    setInterval: (fn: () => void) => {
      intervals.push(fn);
      return intervals.length;
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    addEventListener: () => {},
    getSelection: () => "",
    fetch: async (url: string, init?: RequestInit) => {
      fetchCalls.push({
        url,
        method: init?.method ?? "GET",
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      const res = await onFetch(url, init);
      return {
        status: res.status,
        ok: res.status >= 200 && res.status < 300,
        json: async () => res.body,
      };
    },
  };
  new vm.Script(DASHBOARD_CLIENT).runInContext(vm.createContext({ ...win, window: win }));

  const flush = async () => {
    for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
  };
  return {
    el: (id: string) => byId.get(id) as MockElement,
    loc,
    fetchCalls,
    confirmCalls,
    poll: async () => {
      for (const fn of intervals) fn();
      await flush();
    },
    flush,
    getActive: () => activeEl,
  };
}

describe("dashboard machine management UI", () => {
  it("renders zero management controls when dynamic_nodes is false or absent", async () => {
    const payload = {
      ok: true,
      now: Date.now(),
      hub: {
        features: { dynamic_nodes: false, enroll_enabled: false, enroll_auto_approve: false },
      },
      nodes: [{ id: "local", type: "local", online: true, is_default: true }],
      audit: [],
    };
    const app = mountDashboard(payload, async () => ({ status: 200, body: payload }));
    const dev = app.el("desk").findAll((x) => x.classList.contains("dev"))[0];
    dev?.click();
    await app.flush();

    const machine = app.el("machine");
    expect(machine.hidden).toBe(false);
    expect(machine.findAll((x) => x.classList.contains("machine-acts"))).toHaveLength(0);
    expect(machine.textAll()).not.toContain("Added by");
    expect(machine.textAll()).not.toContain("Rotate token");
    expect(machine.textAll()).not.toContain("Remove");
  });

  it("shows enroll empty-state copy when enroll_enabled is true", () => {
    const payload = {
      ok: true,
      now: Date.now(),
      hub: { features: { dynamic_nodes: true, enroll_enabled: true, enroll_auto_approve: false } },
      nodes: [],
      audit: [],
    };
    const app = mountDashboard(payload, async () => ({ status: 200, body: payload }));
    expect(app.el("headline").textContent).toBe("No machines set up yet");
    expect(app.el("sub").textContent).toBe(MESSAGES.headline_empty_enroll.en);
  });

  it("shows calm pending headline when only pending machines exist", () => {
    const payload = {
      ok: true,
      now: Date.now(),
      hub: { features: { dynamic_nodes: true, enroll_enabled: true, enroll_auto_approve: false } },
      nodes: [
        { id: "new-box", type: "agent", online: false, source: "dynamic", status: "pending" },
      ],
      audit: [],
    };
    const app = mountDashboard(payload, async () => ({ status: 200, body: payload }));
    expect(app.el("headline").textContent).toBe("1 machine waiting for approval.");
    const dev = app.el("desk").findAll((x) => x.classList.contains("dev"))[0];
    expect(dev?.classList.contains("pending")).toBe(true);
    expect(dev?.classList.contains("off")).toBe(false);
    expect(dev?.textAll()).toContain("Waiting for approval");
  });

  it("shows command output on device screens and inside expanded activity rows", () => {
    const app = mountDashboard(
      {
        hub: { default_node: "mac", active_sessions: 1, active_sse_streams: 0 },
        nodes: [
          {
            id: "mac",
            type: "agent",
            platform: "darwin",
            tags: ["laptop"],
            online: true,
            is_default: true,
          },
        ],
        audit: [
          {
            ts: "2026-12-08T10:06:00.000Z",
            tool: "shell_exec",
            node: "mac",
            args: { command: "git apply fix.patch && npm test" },
            ok: true,
            out: "RUN v3.2.7\n33 passed",
            duration_ms: 8200,
          },
          {
            ts: "2026-12-08T10:05:00.000Z",
            tool: "shell_exec",
            node: "mac",
            args: { command: "npm test" },
            ok: false,
            out: "1 failed, 32 passed",
            duration_ms: 4100,
          },
        ],
      },
      async () => ({ status: 200, body: {} }),
    );

    const glass = app.el("desk").findAll((n) => n.className === "glass")[0];
    expect(glass).toBeDefined();
    const lines = glass?.children.map((c) => ({ cls: c.className, text: c.textContent }));
    expect(lines).toEqual([
      { cls: "", text: "$ npm test" },
      { cls: "out bad", text: "1 failed, 32 passed" },
      { cls: "now", text: "$ git apply fix.patch && npm test" },
      { cls: "out", text: "33 passed" },
      { cls: "cur", text: "$ " },
    ]);

    const outs = app.el("rows").findAll((n) => n.className === "rec-out");
    expect(outs.map((o) => o.textContent)).toEqual([
      "RUN v3.2.7\n33 passed",
      "1 failed, 32 passed",
    ]);
  });

  it("handles approve, set-default, rotate-token across polls, remove, errors, and 401", async () => {
    let state = {
      ok: true,
      now: Date.now(),
      hub: { features: { dynamic_nodes: true, enroll_enabled: true, enroll_auto_approve: false } },
      nodes: [
        {
          id: "main",
          type: "agent",
          online: true,
          is_default: true,
          source: "static",
          status: "active",
        },
        {
          id: "backup",
          type: "agent",
          online: true,
          is_default: false,
          source: "static",
          status: "active",
        },
        {
          id: "edge.1",
          type: "agent",
          online: false,
          is_default: false,
          source: "dynamic",
          status: "pending",
        },
      ],
      audit: [
        {
          ts: new Date().toISOString(),
          event: "node_registered",
          node: "edge.1",
          status: "pending",
        },
        { ts: new Date().toISOString(), event: "node_approved", node: "edge.1" },
        { ts: new Date().toISOString(), event: "node_token_rotated", node: "edge.1" },
        { ts: new Date().toISOString(), event: "node_removed", node: "old-box" },
        { ts: new Date().toISOString(), event: "default_node_changed", node: "backup" },
      ],
    };
    let nextMode: "ok" | "fail" | "unauth" = "ok";

    const app = mountDashboard(state, async (url, init) => {
      if (url.startsWith("/api/fleet")) return { status: 200, body: state };
      if (nextMode === "unauth") return { status: 401, body: { ok: false, error: "unauthorized" } };
      if (nextMode === "fail") return { status: 409, body: { ok: false, error: "already active" } };
      if (url === "/api/nodes/edge.1/approve" && init?.method === "POST") {
        state = {
          ...state,
          nodes: state.nodes.map((n) => (n.id === "edge.1" ? { ...n, status: "active" } : n)),
        };
        return { status: 200, body: { ok: true, node_id: "edge.1", status: "active" } };
      }
      if (url === "/api/nodes/backup/default" && init?.method === "POST") {
        state = {
          ...state,
          nodes: state.nodes.map((n) => ({ ...n, is_default: n.id === "backup" })),
        };
        return { status: 200, body: { ok: true, default_node: "backup" } };
      }
      if (url === "/api/nodes/edge.1/rotate-token" && init?.method === "POST") {
        return {
          status: 200,
          body: { ok: true, node_id: "edge.1", node_token: "tok_once_secret" },
        };
      }
      if (url === "/api/nodes/edge.1" && init?.method === "DELETE") {
        state = { ...state, nodes: state.nodes.filter((n) => n.id !== "edge.1") };
        return { status: 200, body: { ok: true, node_id: "edge.1", removed: true } };
      }
      return { status: 404, body: { ok: false, error: "not found" } };
    });

    // Headline reflects only the 2 active machines; pending count is appended to sub.
    expect(app.el("headline").textContent).toBe("All 2 machines are reachable");
    expect(app.el("sub").textContent).toContain("1 machine waiting for approval.");
    const rowsText = app.el("rows").textAll();
    expect(rowsText).toContain("edge.1 registered with the hub.");
    expect(rowsText).toContain("edge.1 was approved.");
    expect(rowsText).toContain("Access token rotated for edge.1.");
    expect(rowsText).toContain("old-box was removed from the hub.");
    expect(rowsText).toContain("backup became the default machine.");

    const selectDev = async (id: string) => {
      const btn = app
        .el("desk")
        .findAll((x) => x.classList.contains("dev") && x.dataset.id === id)[0];
      btn?.click();
      await app.flush();
    };
    const actById = (id: string) => app.el("machine").findAll((x) => x.dataset.id === id)[0];

    // Static default machine shows origin fact and no action bar.
    await selectDev("main");
    expect(app.el("machine").textAll()).toContain("Hub config");
    expect(app.el("machine").findAll((x) => x.classList.contains("machine-acts"))).toHaveLength(0);

    // Static non-default machine shows only Set as default.
    await selectDev("backup");
    expect(actById("act:default")?.textContent).toBe("Set as default");
    expect(actById("act:rotate")).toBeUndefined();
    expect(actById("act:remove")).toBeUndefined();
    actById("act:default")?.click();
    await app.flush();
    expect(app.el("said").textContent).toBe("backup is now the default machine.");
    expect(actById("act:default")).toBeUndefined();

    // Pending dynamic machine shows status fact, Approve, Rotate token, Remove (no Set as default).
    await selectDev("edge.1");
    expect(app.el("machine").textAll()).toContain("Registered automatically");
    expect(app.el("machine").textAll()).toContain("Waiting for approval");
    expect(app.el("machine").textAll()).not.toContain("Problem");
    expect(actById("act:approve")?.classList.contains("primary")).toBe(true);
    expect(actById("act:default")).toBeUndefined();
    expect(actById("act:remove")?.classList.contains("danger")).toBe(true);

    // Failed action renders role=alert error without breaking state.
    nextMode = "fail";
    actById("act:approve")?.click();
    await app.flush();
    const alert = app.el("machine").findAll((x) => x.attrs.role === "alert")[0];
    expect(alert?.textContent).toBe("Action failed: already active");

    // Successful approve clears error and transitions machine to active.
    nextMode = "ok";
    actById("act:approve")?.click();
    await app.flush();
    expect(app.el("said").textContent).toBe("edge.1 approved.");
    expect(actById("act:approve")).toBeUndefined();
    expect(actById("act:default")).toBeDefined();

    // Rotate token uses two-step inline confirmation that survives a 5s poll and Escape cancels.
    actById("act:rotate")?.click();
    await app.poll();
    expect(actById("act:rotate-confirm")).toBeDefined();
    for (const fn of app.el("machine").listeners.keydown ?? []) fn({ key: "Escape" });
    expect(actById("act:rotate")).toBeDefined();

    // Confirming rotate reveals one-time token box across polls until dismissed.
    actById("act:rotate")?.click();
    actById("act:rotate-confirm")?.click();
    await app.flush();
    await app.poll();
    const tokenBox = app.el("machine").findAll((x) => x.classList.contains("token-box"))[0];
    expect(tokenBox?.textAll()).toContain("tok_once_secret");
    expect(actById("act:copy-token")).toBeDefined();
    actById("act:dismiss-token")?.click();
    expect(app.el("machine").findAll((x) => x.classList.contains("token-box"))).toHaveLength(0);

    // Switching machines clears a revealed one-time token.
    actById("act:rotate")?.click();
    actById("act:rotate-confirm")?.click();
    await app.flush();
    await selectDev("backup");
    await selectDev("edge.1");
    expect(app.el("machine").findAll((x) => x.classList.contains("token-box"))).toHaveLength(0);

    // Cancel dismisses inline remove confirmation; confirming sends DELETE and clears selection.
    actById("act:remove")?.click();
    actById("act:cancel")?.click();
    expect(actById("act:remove")).toBeDefined();
    actById("act:remove")?.click();
    actById("act:remove-confirm")?.click();
    await app.flush();
    expect(app.el("machine").hidden).toBe(true);
    expect(app.el("said").textContent).toBe("edge.1 removed.");
    expect(app.fetchCalls).toContainEqual({ url: "/api/nodes/edge.1", method: "DELETE" });

    // 401 on an action redirects to /login.
    nextMode = "unauth";
    await selectDev("main");
    actById("act:default")?.click();
    await app.flush();
    expect(app.loc.href).toBe("/login");
  });
  it("pins active PTY, background jobs, and JS REPL sessions and filters by machine", async () => {
    const now = Date.now();
    const fleet = {
      ok: true,
      now,
      hub: {
        enabled: true,
        default_node: "alpha",
        total_nodes: 2,
        online_nodes: 2,
        pending_nodes: 0,
        hostname: "hub",
        platform: "linux",
        arch: "x64",
        node_version: "v22.0.0",
        uptime_ms: 60_000,
        features: { dynamic_nodes: false, enroll_enabled: false, enroll_auto_approve: false },
      },
      nodes: [
        {
          id: "alpha",
          type: "agent",
          source: "static",
          status: "active",
          online: true,
          is_default: true,
        },
        {
          id: "beta",
          type: "agent",
          source: "static",
          status: "active",
          online: true,
          is_default: false,
        },
      ],
      live: {
        bg_jobs: [
          {
            node: "alpha",
            job_id: "bg_pty_1",
            command: "htop",
            cwd: "/home/dev",
            pid: 4242,
            pty: true,
            started_at: now - 120_000,
            tail: "CPU 12%",
          },
        ],
        js_sessions: [
          {
            node: "beta",
            session_id: "analysis",
            cwd: "/srv/app",
            eval_count: 3,
            created_at: now - 300_000,
            updated_at: now - 15_000,
            last_code: "1 + 2",
            last_output: "3",
            last_ok: true,
          },
        ],
      },
      audit: [],
    };

    const app = mountDashboard(fleet, async () => ({ status: 200, body: fleet }));
    const pinned = app.el("pinned");
    const grid = app.el("pinned-grid");
    expect(pinned.hidden).toBe(false);
    expect(app.el("pinned-count").textContent).toBe("2");
    const textOf = (
      node:
        | { textContent: string; findAll: (fn: () => boolean) => Array<{ textContent: string }> }
        | undefined,
    ) =>
      node
        ? [node.textContent, ...node.findAll(() => true).map((c) => c.textContent)].join(" ")
        : "";
    const cards = grid.findAll((x) => x.classList.contains("pin-card"));
    expect(cards).toHaveLength(2);
    expect(textOf(cards[0])).toContain("PTY");
    expect(textOf(cards[0])).toContain("bg_pty_1");
    expect(textOf(cards[0])).toContain("CPU 12%");
    expect(textOf(cards[1])).toContain("JS REPL");
    expect(textOf(cards[1])).toContain("analysis");
    expect(textOf(cards[1])).toContain("3 evals");

    // Selecting alpha filters pinned cards to alpha only.
    const alphaBtn = app
      .el("desk")
      .findAll((x) => x.classList.contains("dev"))
      .find((x) => textOf(x).includes("alpha"));
    alphaBtn?.click();
    await app.flush();
    expect(app.el("pinned-count").textContent).toBe("1");
    expect(grid.classList.contains("one")).toBe(true);
    expect(grid.findAll((x) => x.classList.contains("pin-card"))).toHaveLength(1);
    expect(textOf(grid)).toContain("bg_pty_1");
    expect(textOf(grid)).not.toContain("analysis");

    // Repeated polls with updated tail/timestamps replace cards in place without duplicating.
    alphaBtn?.click();
    await app.flush();
    fleet.now = now + 20_000;
    fleet.live.bg_jobs[0].tail = "CPU 25%";
    await app.poll();
    fleet.now = now + 40_000;
    fleet.live.bg_jobs[0].tail = "CPU 38%";
    await app.poll();
    expect(grid.findAll((x) => x.classList.contains("pin-card"))).toHaveLength(2);
    expect(textOf(grid)).toContain("CPU 38%");
    expect(textOf(grid)).not.toContain("CPU 12%");
  });

  it("shows caller attribution in activity logs and manages OAuth aliases, revoke/clear, and cleanup", async () => {
    const now = Date.now();
    const dcrActive = "mcp_active_1234567890abcdef";
    const dcrUnused = "mcp_unused_0987654321fedcba";
    let clients = [
      {
        client_id: dcrActive,
        client_name: "Antigravity",
        alias: "MacBook Pro",
        redirect_uris: ["https://antigravity.google/oauth-callback?mode=prod"],
        created_at: now - 3600_000,
        last_used_at: now - 120_000,
        request_count: 7,
        is_static: false,
        active_tokens: 2,
      },
      {
        client_id: dcrUnused,
        client_name: "Antigravity",
        alias: null,
        redirect_uris: ["https://antigravity.google/old-callback"],
        created_at: now - 7200_000,
        last_used_at: null,
        request_count: 0,
        is_static: false,
        active_tokens: 0,
      },
      {
        client_id: "static-env-client",
        client_name: "Configured Static Client",
        alias: null,
        redirect_uris: ["https://static.example/callback"],
        created_at: now - 86400_000,
        last_used_at: null,
        request_count: 0,
        is_static: true,
        active_tokens: 1,
      },
    ];
    const fleet = {
      ok: true,
      now,
      hub: {
        enabled: true,
        default_node: "mac",
        oauth: { enabled: true, registered_clients: 3, active_access_tokens: 2 },
      },
      nodes: [{ id: "mac", type: "agent", online: true, is_default: true }],
      audit: [
        {
          ts: new Date(now - 60_000).toISOString(),
          tool: "shell_exec",
          node: "mac",
          args: { command: "uname -a" },
          ok: true,
          duration_ms: 120,
          auth_type: "oauth",
          client_id: dcrActive,
          client_name: "Antigravity",
          client_alias: "MacBook Pro",
        },
        {
          ts: new Date(now - 30_000).toISOString(),
          tool: "shell_exec",
          node: "mac",
          args: { command: "whoami" },
          ok: true,
          duration_ms: 80,
          auth_type: "static_token",
        },
      ],
    };

    const app = mountDashboard(fleet, async (url, init) => {
      if (url.startsWith("/api/fleet")) return { status: 200, body: fleet };
      if (url === "/api/oauth/clients" && (!init?.method || init.method === "GET")) {
        return { status: 200, body: { ok: true, enabled: true, clients } };
      }
      if (
        url === `/api/oauth/clients/${encodeURIComponent(dcrUnused)}` &&
        init?.method === "PATCH"
      ) {
        const parsed = JSON.parse(String(init.body || "{}")) as { alias: string | null };
        clients = clients.map((c) =>
          c.client_id === dcrUnused ? { ...c, alias: parsed.alias } : c,
        );
        return {
          status: 200,
          body: { ok: true, client_id: dcrUnused, client_name: "Antigravity", alias: parsed.alias },
        };
      }
      if (url === "/api/oauth/clients/cleanup" && init?.method === "POST") {
        clients = clients.filter((c) => c.is_static || c.active_tokens > 0);
        return {
          status: 200,
          body: { ok: true, removed_count: 1, removed_client_ids: [dcrUnused] },
        };
      }
      if (url.startsWith("/api/oauth/clients/") && init?.method === "DELETE") {
        const id = decodeURIComponent(url.slice("/api/oauth/clients/".length));
        clients = clients.map((c) =>
          c.client_id === id && c.is_static ? { ...c, active_tokens: 0 } : c,
        );
        return { status: 200, body: { ok: true, client_id: id } };
      }
      return { status: 404, body: { ok: false } };
    });

    // Activity rows display request caller summary and full detail.
    const callers = app.el("rows").findAll((n) => n.classList.contains("rec-caller"));
    expect(callers.map((c) => c.textContent)).toEqual([
      "MacBook Pro (mcp_active…cdef)",
      "Fixed token",
    ]);
    expect(callers[0]?.title).toContain("MacBook Pro (Antigravity)");
    expect(callers[0]?.title).toContain(dcrActive);
    expect(app.el("rows").textAll()).toContain("Caller");

    // Open menu to trigger loadOAuthApps().
    const menu = app.el("menu");
    menu.open = true;
    for (const fn of menu.listeners.toggle ?? []) fn({ target: menu });
    await app.flush();

    const listEl = app.el("oauth-apps-list");
    const items = listEl.findAll((n) => n.classList.contains("oauth-app"));
    expect(items).toHaveLength(3);

    // First item (aliased active DCR): alias, short ID + full ID title, full redirect_uri title, last_used_at, Revoke & delete.
    expect(items[0]?.textAll()).toContain("MacBook Pro");
    expect(items[0]?.textAll()).toContain("(Antigravity)");
    expect(items[0]?.textAll()).toContain("mcp_active…cdef");
    expect(items[0]?.textAll()).toContain("7 reqs");
    expect(items[0]?.textAll()).toContain("Last used");
    expect(items[0]?.textAll()).toContain("Registered");
    expect(items[0]?.textAll()).toContain("Revoke & delete");
    const activeIdBtn = items[0]?.findAll((n) => n.classList.contains("oauth-app-id"))[0];
    expect(activeIdBtn?.title).toContain(dcrActive);
    const activeMeta = items[0]?.findAll((n) => n.classList.contains("oauth-app-meta"))[0];
    expect(activeMeta?.title).toBe("https://antigravity.google/oauth-callback?mode=prod");

    // Static item shows Clear tokens and mentions OAUTH_CLIENT_ID on confirm.
    expect(items[2]?.textAll()).toContain("Clear tokens");
    const clearBtn = items[2]?.findAll(
      (n) => n.tag === "button" && n.textContent === "Clear tokens",
    )[0];
    clearBtn?.click();
    await app.flush();
    expect(app.confirmCalls.at(-1)).toContain("OAUTH_CLIENT_ID");
    expect(app.el("said").textContent).toContain("Cleared tokens");

    // Edit alias for unused DCR client.
    const unusedItem = app
      .el("oauth-apps-list")
      .findAll((n) => n.classList.contains("oauth-app"))[1];
    unusedItem?.findAll((n) => n.tag === "button" && n.textContent === "Alias")[0]?.click();
    const input = app
      .el("oauth-apps-list")
      .findAll((n) => n.classList.contains("oauth-alias-input"))[0];
    expect(input).toBeDefined();
    if (input) input.value = "Old Desktop";
    app
      .el("oauth-apps-list")
      .findAll((n) => n.tag === "button" && n.textContent === "Save")[0]
      ?.click();
    await app.flush();
    expect(app.fetchCalls).toContainEqual({
      url: `/api/oauth/clients/${encodeURIComponent(dcrUnused)}`,
      method: "PATCH",
      body: JSON.stringify({ alias: "Old Desktop" }),
    });
    expect(app.el("oauth-apps-list").textAll()).toContain("Old Desktop");

    // Clean up unused button removes the 0-token DCR app only.
    const cleanupBtn = app.el("oauth-apps-cleanup");
    expect(cleanupBtn.hidden).toBe(false);
    expect(cleanupBtn.textContent).toBe("Clean up unused (1)");
    cleanupBtn.click();
    await app.flush();
    expect(app.fetchCalls).toContainEqual({
      url: "/api/oauth/clients/cleanup",
      method: "POST",
    });
    expect(app.el("said").textContent).toBe("Removed 1 unused app(s).");
    expect(
      app.el("oauth-apps-list").findAll((n) => n.classList.contains("oauth-app")),
    ).toHaveLength(2);
    expect(cleanupBtn.hidden).toBe(true);
  });
});

describe("consent page", () => {
  const html = renderConsentPage({
    clientName: '<img src=x onerror="alert(1)">',
    redirectUri: "https://app.example/callback?a=1&b=2",
    fields: { csrf: 'tok"en' },
  });

  it("needs no script, which its Content-Security-Policy would block", () => {
    expect(html).not.toMatch(/<script|\son\w+="(?!alert)/);
  });

  it("escapes what the app says about itself", () => {
    expect(html).not.toContain("<img");
    expect(html).toContain("https://app.example/callback?a=1&amp;b=2");
    expect(html).toContain('name="csrf" value="tok&quot;en"');
  });

  it("allows on Enter and denies without the password", () => {
    const buttons = [...html.matchAll(/<button[^>]*>/g)].map((m) => m[0]);
    expect(buttons[0]).toContain('value="approve"');
    expect(buttons[1]).toContain('value="deny"');
    expect(buttons[1]).toContain("formnovalidate");
  });
});

describe("message page", () => {
  it("shows the reason as text", () => {
    const html = renderMessagePage({ kind: "callback_failed", reason: "<b>expired</b>" });
    expect(html).toContain("&lt;b&gt;expired&lt;/b&gt;");
  });
});

describe("ceiling lamp interaction & dashboard UI polish", () => {
  it("enlarges the ceiling lamp hit area and styles active sessions & activity cleanly", () => {
    const html = renderDashboardPage();
    expect(html).toContain("width: 84px; height: 96px;");
    expect(html).toContain("transform-origin: 42px 12px;");
    expect(html).toContain(".pull:hover");
    expect(html).toContain(".pull:focus-visible");
    expect(html).toContain(".pinned {");
    expect(html).toContain(".pin-card {");
    expect(html).toContain(".pin-badge {");
    expect(html).toContain(".pin-meta {");
    expect(html).toContain(".pin-out {");
    expect(html).toContain(".log-head {");
    expect(html).toContain(".tools {");
    expect(html).toContain(".pill {");
    expect(html).toContain(".rec[open] > summary");
    expect(html).toContain(".rec.bad .rec-out");
  });

  it("clamps rapid lamp yanks, avoids cursor dodging over #pull, and dedupes flick()", async () => {
    interface LampEl {
      id: string;
      tagName: string;
      className: string;
      hidden: boolean;
      dataset: Record<string, string>;
      attrs: Record<string, string>;
      style: Record<string, string>;
      listeners: Record<string, Array<(ev: Record<string, unknown>) => void>>;
      addEventListener: (type: string, fn: (ev: Record<string, unknown>) => void) => void;
      emit: (type: string, ev?: Record<string, unknown>) => void;
      setAttribute: (k: string, v: string) => void;
      getAttribute: (k: string) => string | null;
      getBoundingClientRect: () => {
        left: number;
        top: number;
        right: number;
        bottom: number;
        width: number;
        height: number;
      };
      getClientRects: () => Array<{ left: number; top: number; right: number; bottom: number }>;
      querySelector: (sel: string) => LampEl | null;
      querySelectorAll: (sel: string) => LampEl[];
      appendChild: (c: unknown) => unknown;
      cloneNode: () => LampEl;
      setPointerCapture: () => void;
      matches: (sel: string) => boolean;
      closest: (sel: string) => LampEl | null;
      animate: () => { onfinish: null };
      classList: {
        add: () => void;
        remove: () => void;
        contains: () => boolean;
        toggle: () => boolean;
      };
    }

    const mk = (id: string, tagName = "DIV"): LampEl => {
      const el: LampEl = {
        id,
        tagName,
        className: "",
        hidden: false,
        dataset: id === "pull" ? { cookie: "host_repl_theme" } : {},
        attrs: {},
        style: {},
        listeners: {},
        addEventListener(type, fn) {
          const list = el.listeners[type] ?? [];
          list.push(fn);
          el.listeners[type] = list;
        },
        emit(type, ev = {}) {
          for (const fn of el.listeners[type] ?? []) fn({ target: el, ...ev });
        },
        setAttribute(k, v) {
          el.attrs[k] = String(v);
        },
        getAttribute(k) {
          return el.attrs[k] ?? null;
        },
        getBoundingClientRect: () => ({
          left: 0,
          top: 0,
          right: 1000,
          bottom: 300,
          width: 1000,
          height: 300,
        }),
        getClientRects: () => [],
        querySelector: () => null,
        querySelectorAll: () => [],
        appendChild: (c) => c,
        cloneNode: () => el,
        setPointerCapture: () => {},
        matches: () => false,
        closest: (sel) => (sel === "#pull" && id === "pull" ? el : null),
        animate: () => ({ onfinish: null }),
        classList: {
          add: () => {},
          remove: () => {},
          contains: () => false,
          toggle: () => false,
        },
      };
      return el;
    };

    const scene = mk("scene", "SECTION");
    const hang = mk("hang", "DIV");
    const pull = mk("pull", "BUTTON");
    const cord = mk("cord", "PATH");
    const unit = mk("unit", "G");
    const brand = mk("brand", "SPAN");
    const room = mk("room", "DIV");
    const cat = mk("cat", "SPAN");
    const toys = { content: { querySelector: () => cat } };
    hang.querySelector = (sel) => (sel === ".cord" ? cord : sel === ".unit" ? unit : null);

    let nowMs = 1000;
    const rafQueue: Array<(t: number) => void> = [];
    const timers = new Map<number, () => void>();
    let nextTimerId = 1;

    let transitionCalls = 0;
    let resolveFinished: (() => void) | null = null;
    const doc = {
      hidden: false,
      cookie: "",
      documentElement: mk("html", "HTML"),
      body: mk("body", "BODY"),
      getElementById: (id: string) =>
        (({ hang, pull, brand, room, toys }) as Record<string, unknown>)[id] ?? null,
      querySelector: (sel: string) => (sel === ".scene" ? scene : null),
      querySelectorAll: () => [],
      createElement: (tag: string) => mk("", tag.toUpperCase()),
      createRange: () => ({
        selectNodeContents: () => {},
        getClientRects: () => [],
      }),
      addEventListener: () => {},
      startViewTransition: (cb: () => void) => {
        transitionCalls++;
        cb();
        return {
          ready: Promise.resolve(),
          finished: new Promise<void>((r) => {
            resolveFinished = r;
          }),
        };
      },
    };

    let resizeCb: (() => void) | null = null;
    const win = {
      document: doc,
      innerWidth: 1200,
      innerHeight: 900,
      scrollX: 0,
      scrollY: 0,
      Date: { now: () => nowMs },
      performance: { now: () => nowMs },
      requestAnimationFrame: (fn: (t: number) => void) => {
        rafQueue.push(fn);
        return rafQueue.length;
      },
      setTimeout: (fn: () => void) => {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimeout: (id: number) => {
        timers.delete(id);
      },
      getComputedStyle: () => ({
        getPropertyValue: () => "#d3e6f5",
        gridTemplateRows: "200px",
        fontSize: "10px",
      }),
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
      }),
      ResizeObserver: class {
        constructor(cb: () => void) {
          resizeCb = cb;
        }
        observe() {}
      },
      addEventListener: () => {},
    };

    new vm.Script(PLAY_CLIENT).runInContext(vm.createContext({ ...win, window: win }));

    // Trigger initial layout so hang is visible (simulate bar gap via empty words -> hang hidden false when gap exists)
    // Even if hang.hidden is true initially, set it false to test brush + drag behavior directly.
    if (resizeCb) resizeCb();
    hang.hidden = false;
    pull.hidden = false;

    const runFrames = (count: number, dtMs = 16) => {
      for (let i = 0; i < count; i++) {
        nowMs += dtMs;
        const batch = rafQueue.splice(0, rafQueue.length);
        for (const fn of batch) fn(nowMs);
      }
    };

    // 1. Hovering/moving pointer over #pull does not start swinging (no cursor dodge).
    scene.emit("pointermove", {
      target: pull,
      pointerType: "mouse",
      movementX: 25,
      clientX: 0,
      clientY: 20,
    });
    expect(rafQueue).toHaveLength(0);

    // 2. Rapid yank stays clamped, finite, and never wraps past ±90deg.
    pull.emit("pointerdown", { pointerId: 1, pageX: 0, pageY: 40 });
    pull.emit("pointermove", { pointerId: 1, pageX: 5000, pageY: -4000 });
    runFrames(4, 2);
    pull.emit("pointerup", { pointerId: 1, pageX: 5000, pageY: -4000 });
    runFrames(20, 16);

    expect(cord.attrs.d).toBeDefined();
    expect(cord.attrs.d).not.toContain("NaN");
    expect(unit.style.transform).not.toContain("NaN");
    expect(pull.style.transform).not.toContain("NaN");
    const rotMatch = /rotate\(([-\d.]+)deg\)/.exec(unit.style.transform || "");
    expect(rotMatch).not.toBeNull();
    expect(Math.abs(Number(rotMatch?.[1]))).toBeLessThan(95);

    // 3. Drag-release >12px + trailing click does NOT double-fire flick().
    pull.emit("click", { detail: 1 });
    for (const fn of [...timers.values()]) fn();
    timers.clear();
    expect(transitionCalls).toBe(1);

    // 4. Rapid click while transition is still in-flight is ignored.
    nowMs += 500;
    pull.emit("click", { detail: 1 });
    expect(transitionCalls).toBe(1);

    // 5. Once finished settles and cooldown passes, next click toggles cleanly.
    resolveFinished?.();
    await new Promise<void>((r) => setImmediate(r));
    nowMs += 500;
    pull.emit("click", { detail: 1 });
    expect(transitionCalls).toBe(2);
  });
});
