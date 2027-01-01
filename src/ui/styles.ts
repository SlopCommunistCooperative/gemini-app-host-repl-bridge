/**
 * The "desk" design system. See DESIGN.md for the reasoning behind it.
 *
 * Every colour, size and easing used by a page is a custom property declared in TOKENS. Pages are
 * self-contained HTML, so these strings are inlined: no web font, no external request.
 *
 * The documentation site uses what is exported here too (docs/src/lib/desk.ts).
 */

const DARK = `
  --wall: #182b3a;
  --wall-press: #22394b;
  --desk: #0d151c;
  --ink: #e9f0f6;
  --ink-2: #9fb0be;
  --ink-wall: #a9bfd1;
  --line: #21303c;
  --edge: #657789;
  --field: #18252f;
  --field-press: #22323f;
  --accent: #7db8f5;
  --accent-soft: #17324a;
  --warn: #ff9d6b;
  --warn-soft: #37221a;

  --bezel: #04080c;
  --screen: #14466f;
  --screen-ink: #c9e6fd;
  --screen-off: #1b232b;
  --metal: #5c6a77;
  --metal-2: #465461;
  --rack: #3a4753;
  --rack-bay: #4a5966;
  --rack-slot: #2c3741;
  --rack-off: #2b3742;
  --rack-bay-off: #35434f;
  --rack-slot-off: #2b3742;
  --led-off: #4d5c69;
  --lamp: #ffd98a;
  --beam: rgb(255 217 138 / .16);
  --fur: #8c99a7;
  --fur-2: #a0acb8;
  --cloud: #8da2b5;
  --drop: #7db8f5;
  --puff: #40566a;
  --leaf: #2f6b51;
  --leaf-2: #3f8264;
  --pot: #a86a4a;
  --pot-2: #93593b;
  --shadow: rgb(0 0 0 / .5);
`;

export const TOKENS = `
:root {
  color-scheme: light dark;

  --wall: #d3e6f5;
  --wall-press: #c0d9ec;
  --desk: #ffffff;
  --ink: #14202b;
  --ink-2: #4d5d6b;
  --ink-wall: #3a5165;
  --line: #dfe7ee;
  --edge: #77858f;
  --field: #eef4f9;
  --field-press: #e0eaf2;
  --accent: #1459b8;
  --accent-soft: #e0edfb;
  --warn: #b3400c;
  --warn-soft: #fdeee4;

  --bezel: #1a1d21;
  --screen: #0f2a44;
  --screen-ink: #bfe0fb;
  --screen-now: #ffffff;
  --screen-bad: #ffb48f;
  --screen-off: #2a2f35;
  --metal: #aebac5;
  --metal-2: #8a98a5;
  --rack: #2c343c;
  --rack-bay: #3d4852;
  --rack-slot: #252c33;
  --led: #58d68d;
  --rack-off: #8e9aa5;
  --rack-bay-off: #a3aeb8;
  --rack-slot-off: #939fa9;
  --led-off: #7b8792;
  --lamp: #f0b94a;
  --beam: transparent;
  --fur: #39414c;
  --fur-2: #4a5461;
  --cloud: #7f90a0;
  --drop: #4f8cc2;
  --puff: #ffffff;
  --paper: #ffffff;
  --paper-2: #d3e0ea;
  --paper-3: #8fa8bd;
  --iris: #f3d25c;
  --nose: #f0a6a0;
  --party-1: #e2725b;
  --party-2: #f0b94a;
  --party-3: #57a883;
  --party-4: #4a90d9;
  --party-5: #a27fd6;
  --leaf: #3f8f6a;
  --leaf-2: #57a883;
  --pot: #d98e66;
  --pot-2: #c57a53;
  --shadow: rgb(20 32 43 / .16);

  --sans: system-ui, -apple-system, "Segoe UI", Roboto, "PingFang SC", "Noto Sans CJK SC",
    "Noto Sans SC", "Microsoft YaHei", sans-serif;
  --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, "Cascadia Mono", Consolas,
    "DejaVu Sans Mono", "Noto Sans CJK SC", monospace;

  --t-sm: .875rem;
  --t-md: .9375rem;
  --t-lg: 1.0625rem;
  --t-xl: 1.375rem;
  --t-2xl: clamp(1.75rem, 1.2rem + 2.2vw, 2.5rem);

  --page: 71rem;
  --desk-max: var(--page);
  --gutter: clamp(1rem, 5vw, 4.5rem);
  --ease: cubic-bezier(.23, 1, .32, 1);
}

/* The system's choice, unless the reader has made one by pulling the lamp. */
:root[data-theme="light"] { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark; ${DARK}}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { ${DARK}} }
`;

const BASE = `
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; scrollbar-color: var(--metal) transparent; }
html, body { overflow-x: clip; }
body {
  margin: 0; background: var(--desk); color: var(--ink);
  font: 400 var(--t-md)/1.5 var(--sans);
  overflow-wrap: break-word;
}
h1, h2, h3, p, dl, dd, ul, pre { margin: 0; }
h1, h2, h3 { font-weight: 600; text-wrap: balance; }
h1 { font-size: var(--t-2xl); line-height: 1.2; letter-spacing: -.022em; }
h2 { font-size: var(--t-xl); line-height: 1.3; letter-spacing: -.012em; }
:lang(zh) h1, :lang(zh) h2 { letter-spacing: 0; }
ul { padding: 0; list-style: none; }
code, pre { font-family: var(--mono); font-size: .93em; }
button, input, select { font: inherit; color: inherit; }
[hidden] { display: none !important; }
::selection { background: var(--accent); color: var(--desk); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.wrap { width: 100%; max-width: calc(var(--page) + 2 * var(--gutter)); margin-inline: auto; padding-inline: var(--gutter); }
.bar { display: flex; align-items: center; gap: .25rem 1rem; padding-block: 1rem; min-height: 4.25rem; }
.brand { font-size: var(--t-lg); font-weight: 600; margin-inline-end: auto; }

.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: .375rem;
  min-height: 2.5rem; padding: .375rem 1.125rem; border: 0; border-radius: 1.25rem;
  background: var(--field); color: var(--ink); font-weight: 500; text-align: center;
  cursor: pointer; transition: transform .14s var(--ease), background-color .14s ease;
  -webkit-tap-highlight-color: transparent;
}
.btn:active { transform: scale(.97); }
.btn.fill, .btn.primary { background: var(--ink); color: var(--desk); }
.btn.danger { background: var(--warn-soft); color: var(--warn); }
.btn.danger.confirm { background: var(--warn); color: var(--desk); }
.btn:disabled { opacity: .55; cursor: not-allowed; }
.btn:disabled:active { transform: none; }
.btn.bare { background: transparent; padding-inline: .75rem; }
.btn.onwall { background: transparent; padding-inline: .875rem; }
.bar > :last-child { margin-inline-end: -.875rem; }
.btn[aria-pressed="true"] { background: var(--ink); color: var(--desk); }
.btn svg { flex: none; }
@media (hover: hover) {
  .btn:not(:disabled):hover { background: var(--field-press); }
  .btn.fill:not(:disabled):hover, .btn.primary:not(:disabled):hover, .btn[aria-pressed="true"]:not(:disabled):hover { background: color-mix(in srgb, var(--ink) 86%, var(--desk)); }
  .btn.danger:not(:disabled):hover { background: color-mix(in srgb, var(--warn-soft) 80%, var(--warn)); }
  .btn.danger.confirm:not(:disabled):hover { background: color-mix(in srgb, var(--warn) 86%, var(--desk)); }
  .btn.onwall:not(:disabled):hover { background: var(--wall-press); }
}

.input {
  width: 100%; min-height: 2.75rem; padding: .5rem .875rem; border-radius: .625rem;
  border: 1px solid var(--edge); background: var(--desk); color: var(--ink); font-size: 1rem;
  caret-color: var(--accent);
}
.input:focus-visible { outline-offset: -1px; border-color: var(--accent); }
.input::placeholder { color: var(--ink-2); opacity: 1; }

.facts { display: grid; gap: .625rem 2rem; }
.facts dt { color: var(--ink-2); font-size: var(--t-sm); }
.facts dd { overflow-wrap: anywhere; }

.note { color: var(--ink-2); font-size: var(--t-sm); }
.alert { padding: .625rem .875rem; border-radius: .625rem; background: var(--warn-soft); color: var(--ink); }
.alert.bad { color: var(--warn); font-weight: 500; }

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; }
}
@media (forced-colors: active) {
  .btn, .dev, .mini, .rec > summary { border: 1px solid ButtonBorder; }
}
`;

/** The plant and the desk lamp of props.ts. */
export const PROPS = `
.prop { display: none; position: absolute; overflow: visible; pointer-events: none; width: calc(120px * var(--u, 1)); height: calc(170px * var(--u, 1)); }
.arm { fill: none; stroke: var(--metal-2); stroke-width: 7; stroke-linejoin: round; }
.stand { fill: var(--metal-2); }
.shade { fill: var(--lamp); }
.beam { fill: var(--beam); }
.leaf { fill: var(--leaf); }
.leaf.b { fill: var(--leaf-2); }
.pot { fill: var(--pot); }
.rim { fill: var(--pot-2); }
`;

/** The devices. 1em is 10px at scale 1; whatever holds them sets the scale as `--u`. */
export const DEVICES = `
.art { font-size: calc(10px * var(--u, 1)); line-height: 1; }
.scr { display: block; background: var(--bezel); }
.glass {
  display: flex; flex-direction: column; gap: .62em; height: 100%; padding: 1.1em 1.2em; overflow: hidden;
  background: var(--screen); color: var(--screen-ink); font-family: var(--mono); text-align: start;
}
.glass i { font-style: normal; font-size: 1.15em; line-height: 1.3; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: none; }
.glass i.now { color: var(--screen-now); }
.glass i.bad { color: var(--screen-bad); }
.glass i.cur::after { content: ""; display: inline-block; width: .6em; height: 1.1em; vertical-align: -.15em; background: var(--screen-ink); }
.dev.off .glass, .dev.pending .glass { background: var(--screen-off); }
.dev.off .glass i, .dev.pending .glass i { visibility: hidden; }
.laptop .scr { width: 28em; height: 18.2em; margin-inline: auto; padding: .9em; border-radius: 1.3em 1.3em 0 0; }
.laptop .glass { border-radius: .6em; }
.laptop .base { display: block; position: relative; width: 33em; height: 1.5em; border-radius: .3em .3em 1.2em 1.2em; background: var(--metal); }
.laptop .base::after { content: ""; position: absolute; left: 13.8em; top: 0; width: 5.4em; height: .5em; border-radius: 0 0 .5em .5em; background: var(--metal-2); }
.monitor .scr { width: 28em; height: 17em; padding: .9em; border-radius: 1.1em; }
.monitor .glass { border-radius: .4em; }
.monitor .leg { display: block; width: 5.4em; height: 3.4em; margin-inline: auto; background: var(--metal); }
.monitor .foot { display: block; width: 11.8em; height: .8em; margin-inline: auto; border-radius: .5em .5em 0 0; background: var(--metal-2); }
.tablet .scr { width: 22em; height: 15.4em; padding: .8em; border-radius: 1.5em; }
.tablet .glass { border-radius: .8em; padding: 1em 1.15em; }
.tablet .glass i { font-size: 1.05em; }
.phone .scr { width: 9.6em; height: 18.6em; padding: .6em; border-radius: 1.7em; }
.phone .glass { border-radius: 1.2em; padding: 1.5em .9em; }
.phone .glass i { font-size: .95em; white-space: normal; overflow-wrap: anywhere; flex: 0 1 auto; }
.server .rack { display: grid; gap: .6em; width: 15em; padding: .9em; border-radius: 1em 1em .4em .4em; background: var(--rack); }
.server .bay { display: flex; align-items: center; justify-content: space-between; height: 3.6em; padding-inline: 1em; border-radius: .5em; background: var(--rack-bay); }
.server .bay::before { content: ""; width: .7em; height: .7em; border-radius: 50%; background: var(--led); }
.server .bay::after { content: ""; width: 4.4em; height: .8em; border-radius: .2em; background: var(--rack-slot); }
.off .rack, .pending .rack { background: var(--rack-off); }
.off .bay, .pending .bay { background: var(--rack-bay-off); }
.off .bay::before, .pending .bay::before { background: var(--led-off); }
.off .bay::after, .pending .bay::after { background: var(--rack-slot-off); }
.ping .glass i.now { animation: typed .5s steps(24) both; }
.ping .glass i.now + i.out { animation: appear .01s .55s both; }
.ping .bay::before { animation: blink .18s steps(2) 4; }
@keyframes typed { from { clip-path: inset(0 100% 0 0); } to { clip-path: inset(0); } }
@keyframes appear { from { visibility: hidden; } to { visibility: visible; } }
@keyframes blink { 50% { opacity: .25; } }

.cabinet { padding-bottom: .7em; }
.cabinet .rack { position: relative; display: grid; gap: .45em; width: 17em; padding: 1.1em 1em; border-radius: .8em .8em .3em .3em; background: var(--rack); }
.cabinet .rack::after { content: ""; position: absolute; inset: auto 1.4em -.7em; height: .7em; border-inline: 1.6em solid var(--rack); }
.cabinet .bay { display: flex; align-items: center; justify-content: space-between; height: 1.75em; padding-inline: .8em; border-radius: .35em; background: var(--rack-bay); }
.cabinet .bay::before { content: ""; width: .6em; height: .6em; border-radius: 50%; background: var(--led); }
.cabinet .bay::after { content: ""; width: 7em; height: .5em; border-radius: .2em; background: var(--rack-slot); }
.cabinet .bay.lost::before { background: var(--screen-bad); }
`;

/** Wall, desk and what is written on them. */
const DASHBOARD = `
.scene { background: var(--wall); }
.intro { padding-block: clamp(.5rem, 2vw, 1.25rem) 1rem; }
.intro h1 { max-width: 34ch; }
.sub { margin-top: .5rem; color: var(--ink-wall); font-size: var(--t-lg); max-width: 48rem; }
.updated { color: var(--ink-wall); font-size: var(--t-sm); font-variant-numeric: tabular-nums; }
.stale { display: flex; gap: .5rem; width: fit-content; margin-bottom: 1rem; }

.room {
  --u: 1; --cols: 1; --min: 8.5rem; --span: 0px; --cap: 5.25rem; --h: calc(212px * var(--u) + 3rem);
  position: relative;
  background:
    linear-gradient(var(--desk) 0 0) bottom / 100% 2px no-repeat,
    repeating-linear-gradient(var(--wall) 0 var(--h), var(--desk) var(--h) calc(var(--h) + var(--cap)));
}
.room:has(> .desk[hidden]) { height: calc(var(--h) + 1px); }
.room > .prop { bottom: var(--cap); }
.room > .desk[hidden] ~ .prop { bottom: 1px; }
.lamp { right: calc(50% + var(--span) / 2 + 72px); }
.plant { left: calc(50% + var(--span) / 2 + 72px); }
.desk {
  display: grid; grid-template-columns: repeat(var(--cols), auto); justify-content: space-around; column-gap: 8px;
  padding-inline: max(var(--gutter), calc((100% - var(--desk-max)) / 2));
}
@media (min-width: 90rem) { .room { --desk-max: 84rem; } }
@media (min-width: 115rem) { .room { --desk-max: 96rem; } }
[data-few="true"] > .desk { justify-content: center; column-gap: 72px; }
@media (min-width: 60rem) { [data-few="true"] > .prop { display: block; } }
.desk > li { min-width: max(var(--min), var(--w) * var(--u)); }
.dev {
  display: grid; grid-template: var(--h) var(--cap) / minmax(0, 1fr); justify-items: center;
  width: 100%; min-width: var(--min); padding: 0; border: 0; background: none;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
}
.dev:focus-visible { outline: none; }
.dev:focus-visible .tag { outline: 2px solid var(--accent); outline-offset: 2px; }
.art { align-self: end; transform-origin: bottom; transition: transform .22s var(--ease); }
.dev:active .art { transform: scale(.98); }
.tag {
  align-self: start; display: grid; max-width: min(100%, 16rem); margin-top: .5rem; padding: .375rem .875rem;
  border-radius: .75rem; line-height: 1.35; transition: background-color .14s ease;
}
.tag b { font-size: var(--t-lg); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tag span { color: var(--ink-2); font-size: var(--t-sm); }
.dev.off .tag span, .dev.pending .tag span, .cab.some-off .tag span { color: var(--warn); }
.dev.pending .art, .mini.pending .art { opacity: .72; }
.dev[aria-pressed="true"] .tag { background: var(--ink); color: var(--desk); }
.dev[aria-pressed="true"] .tag span { color: inherit; }
@media (hover: hover) {
  .dev:hover .art { transform: translateY(-4px); }
  .dev:hover .tag { background: var(--field); }
  .dev[aria-pressed="true"]:hover .tag { background: var(--ink); }
}

.cab .tag b { white-space: normal; text-wrap: balance; }
.cab[aria-expanded="true"] .tag { background: var(--field); }

.down { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .875rem; }
.down .btn { min-height: 2.25rem; padding-inline: 1rem; background: var(--desk); font-weight: 400; }
.down .btn b { font-weight: 600; overflow-wrap: anywhere; }
.down .btn span { color: var(--warn); }

.list { padding-top: 1rem; }
.panel { padding: 1.25rem; border-radius: 1rem; background: var(--field); }
.panel .pill, .panel .btn:not([aria-pressed="true"]) { background: var(--desk); }
.minis { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(14rem, 45%), 1fr)); gap: .125rem .5rem; margin-inline: -.5rem; }
.mini {
  display: grid; grid-template-columns: 4.25rem minmax(0, 1fr); gap: .75rem; align-items: center;
  width: 100%; min-height: 4rem; padding: .5rem; border: 0; border-radius: .75rem; background: none;
  line-height: 1.35; text-align: start; cursor: pointer; transition: background-color .14s ease;
  -webkit-tap-highlight-color: transparent;
}
.mini .art { --u: .2; justify-self: center; align-self: center; }
.mini .who { display: grid; min-width: 0; }
.mini b { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mini .who span { color: var(--ink-2); font-size: var(--t-sm); }
.mini.off .who span, .mini.pending .who span { color: var(--warn); }
.mini.off .glass, .mini.pending .glass { background: var(--screen-off); }
.mini[aria-current] { background: var(--ink); color: var(--desk); }
.mini[aria-current] .who span { color: inherit; }
@media (hover: hover) {
  .down .btn:hover { background: var(--field); }
  .mini:not([aria-current]):hover { background: var(--desk); }
}

.menu { position: relative; }
.menu > summary { list-style: none; }
.menu > summary::-webkit-details-marker { display: none; }
.menu[open] > summary { background: var(--wall-press); }
.menu-body {
  position: absolute; z-index: 5; inset-inline-end: 0; top: calc(100% + .5rem); width: min(26rem, calc(100vw - 2 * var(--gutter)));
  padding: 1.25rem; border-radius: 1rem; background: var(--desk); box-shadow: 0 1px 2px var(--shadow), 0 12px 32px var(--shadow);
}
.menu-acts { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: 1.25rem; }
.oauth-apps { margin-top: 1rem; padding-top: .875rem; border-top: 1px solid var(--line); }
.oauth-apps-head { display: flex; align-items: center; justify-content: space-between; gap: .5rem; margin-bottom: .5rem; }
.oauth-apps-head h3 { margin: 0; font-size: .8125rem; font-weight: 600; color: var(--ink-2); }
.oauth-cleanup-btn { min-height: 0; padding: .2rem .55rem; font-size: .72rem; border-radius: .75rem; background: var(--warn-soft); color: var(--warn); flex-shrink: 0; }
.oauth-apps-list { list-style: none; margin: 0; padding: 0; max-height: 18rem; overflow-y: auto; display: flex; flex-direction: column; gap: .5rem; }
.oauth-app { display: flex; flex-direction: column; gap: .375rem; padding: .55rem .625rem; border-radius: .625rem; background: var(--wall-soft, rgba(127, 127, 127, .08)); }
.oauth-app-info { min-width: 0; }
.oauth-app-head { display: flex; align-items: baseline; flex-wrap: wrap; gap: .25rem .45rem; min-width: 0; }
.oauth-app-name { font-size: .8125rem; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.oauth-app-orig { font-size: .7rem; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.oauth-app-id { padding: .05rem .35rem; border: 0; border-radius: .35rem; background: var(--field); color: var(--ink-2); font: 500 .68rem/1.3 var(--mono); cursor: pointer; flex-shrink: 0; }
.oauth-app-id:hover { background: var(--field-press); color: var(--ink); }
.oauth-app-meta, .oauth-app-dates { display: block; font-size: .72rem; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: .125rem; font-variant-numeric: tabular-nums; }
.oauth-app-acts { display: flex; flex-wrap: wrap; gap: .375rem; align-items: center; }
.oauth-app-acts .btn { min-height: 0; padding: .22rem .55rem; font-size: .72rem; flex-shrink: 0; }
.oauth-app-acts .btn.danger { background: var(--warn-soft); color: var(--warn); }
.oauth-app-edit { display: flex; flex-wrap: wrap; align-items: center; gap: .375rem; margin-top: .25rem; }
.oauth-alias-input { flex: 1 1 8rem; min-width: 0; min-height: 0; padding: .25rem .55rem; font-size: .75rem; border-radius: .5rem; }
.oauth-apps-note { margin: 0 0 .375rem; font-size: .78rem; color: var(--ink-2); }


.pinned { padding-block: 1.5rem 1.25rem; border-bottom: 1px solid var(--line); }
.pinned .log-head { margin-bottom: .875rem; }
.pin-count { display: inline-flex; align-items: center; justify-content: center; min-width: 1.5rem; height: 1.5rem; padding-inline: .5rem; border-radius: 999px; background: var(--field); color: var(--ink-2); font-size: var(--t-sm); font-weight: 600; font-variant-numeric: tabular-nums; }
.pin-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(21rem, 100%), 1fr)); gap: .875rem; align-items: stretch; }
.pin-card { display: flex; flex-direction: column; gap: .5rem; padding: 1rem 1.125rem; border-radius: 1rem; border: 1px solid var(--line); background: var(--field); min-width: 0; transition: border-color .14s ease, background-color .14s ease; }
.pin-card.bad { border-color: color-mix(in srgb, var(--warn) 45%, var(--line)); background: color-mix(in srgb, var(--warn-soft) 35%, var(--field)); }
.pin-head { display: flex; align-items: center; gap: .5rem; min-width: 0; }
.pin-badge { display: inline-flex; align-items: center; gap: .375rem; padding: .1875rem .5625rem; border-radius: 999px; font-size: .75rem; font-weight: 600; letter-spacing: .02em; line-height: 1.2; background: var(--accent-soft); color: var(--accent); border: 1px solid transparent; flex-shrink: 0; }
.pin-badge.pty::before, .pin-badge.bg::before { content: ""; width: .4375rem; height: .4375rem; border-radius: 50%; background: var(--led); }
.pin-badge.js { background: var(--desk); color: var(--ink); border-color: var(--line); }
.pin-card.bad .pin-badge.js { background: var(--warn-soft); color: var(--warn); border-color: color-mix(in srgb, var(--warn) 30%, transparent); }
.pin-id { font: 600 var(--t-sm)/1.3 var(--mono); color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.pin-where { margin-inline-start: auto; padding: .125rem .5rem; border-radius: 999px; background: var(--desk); color: var(--ink-2); font-size: .75rem; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 0; max-width: 9rem; }
.pin-grid.one .pin-where { display: none; }
.pin-cmd { margin: 0; font: 500 var(--t-sm)/1.45 var(--mono); color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pin-meta { display: flex; flex-wrap: wrap; align-items: baseline; gap: .25rem .75rem; color: var(--ink-2); font-size: .8125rem; line-height: 1.4; font-variant-numeric: tabular-nums; min-width: 0; }
.pin-cwd { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; font-family: var(--mono); font-size: .8125rem; }
.pin-out { margin: auto 0 0; padding: .625rem .75rem; border-radius: .625rem; border: 1px solid var(--line); background: var(--desk); color: var(--ink); font: .8125rem/1.5 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 7.5rem; overflow: auto; scrollbar-width: thin; }
.pin-card.bad .pin-out { border-color: color-mix(in srgb, var(--warn) 35%, var(--line)); background: var(--warn-soft); color: var(--warn); }
@media (hover: hover) {
  .pin-card:hover { border-color: color-mix(in srgb, var(--edge) 45%, var(--line)); }
  .pin-card.bad:hover { border-color: color-mix(in srgb, var(--warn) 65%, var(--line)); }
}

.log { padding-block: 1.5rem 4rem; }
.log-head { display: flex; flex-wrap: wrap; align-items: center; gap: .75rem 1rem; margin-bottom: 1rem; }
.log-head h2 { overflow-wrap: anywhere; }
.tools { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; margin-inline-start: auto; }
.pill { min-height: 2.5rem; padding: .375rem 1rem; border: 0; border-radius: 1.25rem; background: var(--field); font-size: var(--t-md); caret-color: var(--accent); transition: background-color .14s ease; }
.pill::placeholder { color: var(--ink-2); opacity: 1; }
.pill:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
#q { width: 15rem; }
#list-q { width: 17rem; }
select.pill { max-width: 12rem; border-inline-end: .75rem solid transparent; cursor: pointer; }
@media (hover: hover) {
  .log .pill:hover { background: var(--field-press); }
}

.machine { margin-block: .25rem 1.25rem; padding: 1.25rem; border-radius: 1rem; background: var(--field); }
.machine .facts { grid-template-columns: repeat(auto-fill, minmax(min(13rem, 100%), 1fr)); }
.machine-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem 1rem; margin-bottom: .75rem; }
.machine .facts .wide { grid-column: 1 / -1; }
.machine .trouble { color: var(--warn); }
.machine .btn { background: var(--desk); }
.machine .btn.primary { background: var(--ink); color: var(--desk); }
.machine .btn.danger { background: var(--warn-soft); color: var(--warn); }
.machine .btn.danger.confirm { background: var(--warn); color: var(--desk); }
.machine-acts { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; margin-top: 1rem; padding-top: .875rem; border-top: 1px solid var(--line); }
.machine > .alert { margin-top: .75rem; }
.token-box { display: grid; gap: .5rem; margin-top: .875rem; padding: 1rem; border-radius: .75rem; border: 1px solid var(--line); background: var(--desk); }
.token-box strong { font-weight: 600; overflow-wrap: anywhere; }
.token-row { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem .75rem; min-width: 0; }
.token-box .cmd { flex: 1 1 12rem; min-width: 0; padding: .5rem .75rem; border-radius: .5rem; background: var(--field); overflow-wrap: anywhere; user-select: all; }
.token-acts { display: flex; flex-wrap: wrap; gap: .5rem; }
.machine .token-box .btn { background: var(--field); }
.machine .token-box .btn.primary { background: var(--ink); color: var(--desk); }
@media (hover: hover) {
  .machine .btn:not(.primary):not(.danger):not(:disabled):hover { background: var(--field-press); }
  .machine .btn.primary:not(:disabled):hover { background: color-mix(in srgb, var(--ink) 86%, var(--desk)); }
  .machine .btn.danger:not(.confirm):not(:disabled):hover { background: color-mix(in srgb, var(--warn-soft) 80%, var(--warn)); }
  .machine .btn.danger.confirm:not(:disabled):hover { background: color-mix(in srgb, var(--warn) 86%, var(--desk)); }
}
.machine .chips { display: flex; flex-wrap: wrap; gap: .375rem; margin-top: .25rem; }
.machine .chips .btn { min-height: 1.875rem; padding: .125rem .75rem; font-weight: 400; font-size: var(--t-sm); }

.day { padding: 1.5rem 0 .5rem; border-bottom: 1px solid var(--line); color: var(--ink-2); font-size: var(--t-sm); font-weight: 600; }
.day:first-child { padding-top: .25rem; }
.rec { border-bottom: 1px solid var(--line); }
.rec > summary, .rec > .line {
  display: grid; grid-template-columns: 3.75rem minmax(0, 1fr) minmax(0, 8.5rem) 5.5rem; column-gap: 1rem;
  align-items: baseline; margin-inline: -.75rem; padding: .875rem .75rem; border-radius: .5rem;
  transition: background-color .14s ease;
}
.rec > summary { list-style: none; cursor: pointer; }
.rec > summary::-webkit-details-marker { display: none; }
.rec > summary:focus-visible { outline-offset: -2px; }
.rec[open] > summary { background: color-mix(in srgb, var(--field) 65%, transparent); }
.rec time, .rec .where, .rec .took { color: var(--ink-2); font-size: var(--t-sm); font-variant-numeric: tabular-nums; }
.rec .where { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rec .took { text-align: end; }
.rec .cmd { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rec .rec-caller { display: block; margin-top: .125rem; color: var(--ink-2); font-size: .78rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rec .why { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; margin-top: .1875rem; color: var(--warn); font-size: var(--t-sm); }
.rec[open] .cmd { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.6; }
.rec[open] .why { display: block; white-space: pre-wrap; overflow-wrap: anywhere; }
.rec[open] .cmd, .rec[open] .why { cursor: text; user-select: text; }
.rec.bad .took { color: var(--warn); font-weight: 600; }
.rec .said { color: var(--ink-2); }
.rec.bad .said { color: var(--warn); }
.one .rec > summary, .one .rec > .line { grid-template-columns: 3.75rem minmax(0, 1fr) 5.5rem; }
.one .rec .where { display: none; }
.rec.new > summary, .rec.new > .line { animation: landed 1.6s ease-out; }
@keyframes landed { from { background: var(--accent-soft); } }
@media (hover: hover) { .rec > summary:hover { background: var(--field); } }
.rec-body { display: grid; gap: 1rem; padding: .5rem 0 1.25rem 4.75rem; }
.rec-body .facts { grid-template-columns: repeat(auto-fill, minmax(min(12rem, 100%), 1fr)); }
.rec-out { margin: 0; padding: .625rem .875rem; border-radius: .625rem; border: 1px solid var(--line); background: var(--field); color: var(--ink); font: var(--t-sm)/1.5 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 12rem; overflow: auto; scrollbar-width: thin; }
.rec.bad .rec-out { border-color: color-mix(in srgb, var(--warn) 35%, var(--line)); background: var(--warn-soft); color: var(--warn); }

.empty { padding: 2rem 0 1rem; max-width: 36rem; }
.empty h3 { font-size: var(--t-lg); }
.empty p { color: var(--ink-2); margin-bottom: 1rem; }
.addr { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem .75rem; }
.addr code { padding: .5rem .875rem; border-radius: .625rem; background: var(--field); overflow-wrap: anywhere; }
.log > .note { margin-top: 1.25rem; }
body { overflow-anchor: none; }

@media (max-width: 47.9375rem) {
  .room { --h: calc(212px * var(--u) + 1.75rem); }
  .desk, [data-few="true"] > .desk { column-gap: 6px; }
  .tag { padding-inline: .375rem; }
  .tag b { font-size: var(--t-md); }
  .cab .tag { padding-inline: .125rem; }
  .bar { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 1rem; padding-block: .5rem; position: relative; }
  .bar .menu { grid-area: 1 / 2; position: static; margin-inline-end: -.875rem; justify-self: end; }
  .bar .updated { grid-area: 2 / 1; }
  .bar #pause { grid-area: 2 / 2; margin-inline-end: -.875rem; justify-self: end; }
  .menu-body { inset-inline: var(--gutter); top: 3.5rem; width: auto; }
  .sub { font-size: var(--t-md); }
  .pinned { padding-block: 1.25rem 1rem; }
  .pin-card { padding: .875rem; border-radius: .875rem; }
  .pin-out { max-height: 6rem; font-size: .75rem; }
  .tools { margin: 0; width: 100%; }
  #q, #list-q { flex: 1 1 100%; font-size: 1rem; }
  select.pill { flex: 1 1 8rem; max-width: none; }
  .down .btn b { color: var(--warn); }
  .down .btn span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .panel { padding: 1rem; }
  .mini { grid-template-columns: 2.75rem minmax(0, 1fr); gap: .5rem; }
  .mini .art { --u: .13; }
  .rec > summary, .rec > .line, .one .rec > summary, .one .rec > .line {
    grid-template-columns: auto minmax(0, 1fr) auto; gap: .25rem .75rem; padding-block: .75rem;
  }
  .rec .main { grid-column: 1 / -1; grid-row: 1; }
  .rec .took { grid-column: 3; }
  .machine { padding: 1rem; }
  .machine .facts { grid-template-columns: repeat(auto-fill, minmax(min(8rem, 100%), 1fr)); gap: .625rem 1rem; }
  .machine-acts .btn, .token-acts .btn { max-width: 100%; }
  .token-box { padding: .875rem; }
  .rec:not([open]) .cmd { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; white-space: normal; overflow-wrap: anywhere; }
  .rec time, .rec .where, .rec .took { font-size: var(--t-sm); }
  .rec-body { padding: .375rem 0 1rem; }
}
`;

/** Sign-in, consent and message pages: one device on the desk, its screen holding the content. */
const SOLO = `
body {
  --floor: max(4rem, 21svh);
  display: grid; grid-template-rows: auto 1fr; min-height: 100svh;
  background: linear-gradient(var(--wall) calc(100% - var(--floor)), var(--desk) calc(100% - var(--floor)));
}
.stage { display: grid; align-items: end; justify-items: center; padding: 1rem var(--gutter) var(--floor); }
.solo { position: relative; width: min(100%, 31rem); }
.solo .prop { bottom: 0; }
.solo .lamp { right: calc(100% + 5rem); }
.solo .plant { left: calc(100% + 5rem); }
@media (min-width: 60rem) { .solo .prop { display: block; } }
.solo .scr { padding: .75rem; border-radius: 1.25rem 1.25rem 0 0; background: var(--bezel); }
.sheet { display: grid; align-content: center; min-height: 15rem; padding: clamp(1.5rem, 5vw, 2.5rem); border-radius: .625rem; background: var(--desk); }
.sheet h1 { font-size: var(--t-xl); line-height: 1.35; letter-spacing: -.012em; overflow-wrap: anywhere; }
.sheet > * + *, .sheet form > * + * { margin-top: 1rem; }
.sheet h1 + p:not(.alert) { margin-top: .5rem; color: var(--ink-2); }
.solo .base { position: relative; height: 1.125rem; margin-inline: -2rem; border-radius: .25rem .25rem 1rem 1rem; background: var(--metal); }
.solo .base::after { content: ""; position: absolute; left: calc(50% - 2.5rem); width: 5rem; height: .5rem; border-radius: 0 0 .5rem .5rem; background: var(--metal-2); }
.solo.monitor { width: min(100%, 39rem); }
.solo.monitor .scr { border-radius: 1.25rem; }
.solo .leg { width: 5rem; height: 2.75rem; margin-inline: auto; background: var(--metal); }
.solo .foot { width: 12rem; height: .625rem; margin-inline: auto; border-radius: .5rem .5rem 0 0; background: var(--metal-2); }
.field label { display: block; margin-bottom: .375rem; font-weight: 500; }
.pw { position: relative; }
.pw .input { padding-inline-end: 5.5rem; }
.pw .btn { position: absolute; inset-block: .25rem; inset-inline-end: .25rem; min-height: 0; border-radius: .5rem; font-size: var(--t-sm); }
.acts { display: flex; flex-wrap: wrap; gap: .625rem; }
.acts .btn { flex: 1 1 8rem; min-height: 2.75rem; text-decoration: none; }
.sep { display: flex; align-items: center; gap: .75rem; color: var(--ink-2); font-size: var(--t-sm); }
.sep::before, .sep::after { content: ""; flex: 1; height: 1px; background: var(--line); }
.sheet .facts { gap: .75rem; }
.sheet .facts .note { margin-top: .125rem; }
.sheet .reason { overflow-wrap: anywhere; }
@media (max-width: 37.5rem), (max-height: 40rem) {
  body { --floor: 1rem; background: var(--wall); }
  .stage { align-items: start; }
  .solo .scr, .solo.monitor .scr { padding: 0; background: none; border-radius: 0; }
  .sheet { border-radius: 1rem; min-height: 0; }
  .solo .base, .solo .leg, .solo .foot, .solo .prop { display: none; }
}
`;

export const DASHBOARD_CSS = TOKENS + BASE + PROPS + DEVICES + DASHBOARD;
export const SOLO_CSS = TOKENS + BASE + PROPS + SOLO;
