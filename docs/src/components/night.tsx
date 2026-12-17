"use client";

import { CEILING_LAMP } from "@hub/props";
import { useParams } from "next/navigation";
import { useTheme } from "fumadocs-ui/provider/base";
import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { still } from "@/lib/play";

const noop = () => () => {};

function useNight() {
  const { resolvedTheme, systemTheme, setTheme } = useTheme();
  const { lang } = useParams<{ lang?: string }>();
  const mounted = useSyncExternalStore(
    noop,
    () => true,
    () => false,
  );

  /** Changes the theme. Night, or day, spreads from that point in the window. */
  function flick(x: number, y: number) {
    const next = resolvedTheme === "dark" ? "light" : "dark";
    /* Back to what the system wants: forget the choice, and follow the system again. */
    const choose = () => setTheme(next === systemTheme ? "system" : next);
    if (!document.startViewTransition || still()) {
      choose();
      return;
    }
    const R = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    document
      .startViewTransition(() => flushSync(choose))
      .ready.then(
        () =>
          document.documentElement.animate(
            { clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${R}px at ${x}px ${y}px)`] },
            { duration: 650, easing: "cubic-bezier(.5,0,.2,1)", pseudoElement: "::view-transition-new(root)" },
          ),
        () => {},
      );
  }

  return {
    flick,
    label: lang === "zh" ? "深色主题" : "Dark theme",
    /* Until the page has woken up, nobody knows which theme it is in. */
    pressed: mounted ? resolvedTheme === "dark" : undefined,
  };
}

/** The theme switch of the bars: a small lamp, on at night. */
export function NightSwitch() {
  const { flick, label, pressed } = useNight();
  return (
    <button
      type="button"
      className="night"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      onClick={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        flick(r.left + r.width / 2, r.top + r.height / 2);
      }}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path className="cord" d="M12 1v5" />
        <path className="shade" d="M3 16C3 10 7.5 6 12 6s9 4 9 10z" />
        <circle className="bulb" cx="12" cy="18" r="3.5" />
      </svg>
    </button>
  );
}

/**
 * The hub's theme switch: a lamp that hangs from the top of the wall, and can be pulled. `.hook` in
 * theme.css says where it hangs and how low (--len). Here it is a toy beside NightSwitch, which is the
 * one for keyboards and screen readers.
 */
export function CeilingLamp() {
  const hook = useRef<HTMLDivElement>(null);
  const { flick, label } = useNight();
  const pulled = useEffectEvent(flick);

  useEffect(() => hook.current ? hang(hook.current, (x, y) => pulled(x, y)) : undefined, []);

  return (
    <div className="ceiling" aria-hidden="true">
      <div className="hook" ref={hook}>
        <div className="hang" dangerouslySetInnerHTML={{ __html: CEILING_LAMP }} />
        <button type="button" className="pull" title={label} tabIndex={-1} />
      </div>
    </div>
  );
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** Swings the lamp: the same pendulum as in the hub's play-client.ts. */
function hang(hook: HTMLElement, pulled: (x: number, y: number) => void): () => void {
  const cord = hook.querySelector(".cord") as SVGPathElement;
  const unit = hook.querySelector(".unit") as SVGGElement;
  const pull = hook.querySelector(".pull") as HTMLButtonElement;
  const gone = new AbortController();
  const until = { signal: gone.signal };
  let rest = 0;
  let len = 0;
  let vlen = 0;
  let angle = 0;
  let spin = 0;
  let tugged = 0;
  let swinging = false;
  let flickTimer: ReturnType<typeof setTimeout> | null = null;
  let lastFlickAt = 0;
  let hand: { x: number; y: number; dx: number; dy: number } | null = null;

  const tip = () => ({ x: Math.sin(angle) * len, y: Math.cos(angle) * len });

  function clearFlickTimer() {
    if (flickTimer !== null) {
      clearTimeout(flickTimer);
      flickTimer = null;
    }
  }
  function draw() {
    const { x, y } = tip();
    const to = `translate(${x}px,${y}px) rotate(${-angle * 57.3 - spin * 2}deg) scale(var(--lamp-size, 1))`;
    cord.setAttribute("d", `M0 -4Q${x / 2 - spin * 5} ${y / 2} ${x} ${y}`);
    unit.style.transform = to;
    pull.style.transform = to;
  }
  function measure() {
    const low = parseFloat(getComputedStyle(hook).getPropertyValue("--len")) || 0;
    if (low === rest) return;
    rest = low;
    len = low;
    if (!swinging) draw();
  }
  function swing() {
    if (swinging) return;
    if (still()) {
      angle = spin = vlen = 0;
      len = rest;
      draw();
      return;
    }
    let last = performance.now();
    swinging = true;
    const step = (now: number) => {
      if (gone.signal.aborted) return;
      const dt = Math.max(0.001, Math.min(0.024, (now - last) / 1000));
      last = now;
      if (hand) {
        const k = 1 - Math.exp(-dt * 26);
        const was = angle;
        const target = clamp(Math.atan2(hand.x, Math.max(20, hand.y)), -1.25, 1.25);
        angle = clamp(angle + (target - angle) * k, -1.25, 1.25);
        len += (Math.max(rest * 0.7, Math.min(rest + 44, Math.hypot(hand.x, hand.y))) - len) * k;
        spin = clamp(((angle - was) / dt) * 0.5, -8, 8);
        vlen = 0;
      } else {
        spin = clamp(spin + (-Math.sin(angle) * 34 - spin * 1.1) * dt, -8, 8);
        angle = clamp(angle + spin * dt, -1.25, 1.25);
        vlen = clamp(vlen + ((rest - len) * 420 - vlen * 13) * dt, -900, 900);
        len = clamp(len + vlen * dt, rest * 0.5, rest + 60);
      }
      draw();
      swinging =
        hand !== null ||
        Math.abs(spin) > 0.02 ||
        Math.abs(angle) > 0.004 ||
        Math.abs(vlen) > 3 ||
        Math.abs(len - rest) > 0.5;
      if (swinging) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  function flick() {
    clearFlickTimer();
    const now = performance.now();
    if (now - lastFlickAt < 180) return;
    lastFlickAt = now;
    const r = hook.getBoundingClientRect();
    const { x, y } = tip();
    pulled(r.left + x, r.top + y + 30);
  }

  pull.addEventListener(
    "pointerdown",
    (e) => {
      clearFlickTimer();
      const { x, y } = tip();
      pull.setPointerCapture(e.pointerId);
      tugged = 0;
      hand = { x, y, dx: e.pageX - x, dy: e.pageY - y };
      swing();
    },
    until,
  );
  pull.addEventListener(
    "pointermove",
    (e) => {
      if (!hand) return;
      hand.x = e.pageX - hand.dx;
      hand.y = e.pageY - hand.dy;
      tugged = Math.max(tugged, Math.hypot(hand.x, hand.y) - rest);
    },
    until,
  );
  for (const type of ["pointerup", "pointercancel"] as const) {
    pull.addEventListener(
      type,
      () => {
        hand = null;
        /* A pull can end off the button, where no click follows. */
        if (type === "pointerup" && tugged > 12) {
          clearFlickTimer();
          flickTimer = setTimeout(flick, 60);
        }
      },
      until,
    );
  }
  pull.addEventListener(
    "click",
    (e) => {
      if (e.detail && tugged > 12) return;
      if (!still()) {
        len += 14;
        swing();
      }
      flick();
    },
    until,
  );
  /* Brushing past sets it swinging. */
  addEventListener(
    "pointermove",
    (e) => {
      if (hand || still() || e.pointerType !== "mouse" || !e.movementX) return;
      if (e.target === pull || (e.target instanceof Node && pull.contains(e.target)) || pull.matches(":hover")) {
        return;
      }
      const r = hook.getBoundingClientRect();
      const { x, y } = tip();
      if (Math.hypot(e.clientX - r.left - x, e.clientY - r.top - y - 24) > 46) return;
      spin = clamp(spin + Math.max(-9, Math.min(9, e.movementX)) * 0.05, -8, 8);
      swing();
    },
    until,
  );
  const resized = new ResizeObserver(measure);
  resized.observe(document.documentElement);
  measure();
  draw();
  hook.classList.add("live");

  return () => {
    clearFlickTimer();
    gone.abort();
    resized.disconnect();
  };
}
