/** The toys: what play-client.ts puts on the desk and moves about. Sizes in em follow --u. */
export const TOY_CSS = `
.scene, .art, .scr { position: relative; }
#fx { position: absolute; z-index: 6; inset: 0 0 auto; height: 0; pointer-events: none; }
#fx > * { position: absolute; left: 0; top: 0; }
.dust { width: 12px; height: 12px; margin: -6px; border-radius: 50%; background: var(--puff); }
.dust.spark { background: var(--lamp); }
.dust.smoke { background: var(--metal-2); }
.dot { width: 3px; height: 3px; margin: -1.5px; border-radius: 50%; background: var(--ink-wall); }
.scrap { width: 8px; height: 12px; border-radius: 1px; }
.star { color: var(--lamp); font: 15px/1 var(--sans); }
.p1 { --p: var(--party-1); } .p2 { --p: var(--party-2); } .p3 { --p: var(--party-3); } .p4 { --p: var(--party-4); } .p5 { --p: var(--party-5); }
.scrap { background: var(--p); }

.plane { width: 46px; height: 34px; overflow: visible; }
.plane .top { fill: var(--paper); } .plane .side { fill: var(--paper-2); } .plane .keel { fill: var(--paper-3); }
.due .glass i.now, .due .glass i.now + i.out { visibility: hidden; }

.cloud { position: absolute; z-index: 2; left: 50%; bottom: calc(100% + 1.8em); width: 14em; margin-left: -7em; pointer-events: none; }
.cloud svg { display: block; width: 100%; overflow: visible; fill: var(--cloud); animation: drift 2.4s ease-in-out infinite alternate; }
.cloud u { --i: 0; position: absolute; top: 88%; left: calc(16% + var(--i) * 13.5%); width: .34em; height: 1.7em; border-radius: 1em; background: var(--drop); animation: rain .75s linear infinite; animation-delay: calc(var(--i) * -.29s); }
.cloud u:nth-of-type(2) { --i: 1; } .cloud u:nth-of-type(3) { --i: 2; } .cloud u:nth-of-type(4) { --i: 3; } .cloud u:nth-of-type(5) { --i: 4; } .cloud u:nth-of-type(6) { --i: 5; }
.laptop .cloud, .monitor .cloud, .tablet .cloud, .phone .cloud { bottom: auto; top: -1.4em; }
.phone .cloud { width: 10.6em; margin-left: -5.3em; }
@keyframes drift { from { transform: translateX(-.6em); } to { transform: translateX(.6em); } }
@keyframes rain { 0% { transform: translateY(-1em); opacity: 0; } 20%, 70% { opacity: 1; } 100% { transform: translateY(5em); opacity: 0; } }
.bolt { width: 34px; height: 60px; fill: var(--lamp); overflow: visible; }
.bow { position: absolute; overflow: visible; pointer-events: none; fill: none; stroke-width: 9; }
.bow path { stroke: var(--p); stroke-dasharray: 1; }

.cat { position: absolute; z-index: 3; left: 50%; bottom: 100%; width: 8em; margin: 0 0 -.48em -4em; line-height: 0; cursor: pointer; pointer-events: auto; transform-origin: 50% 93%; -webkit-tap-highlight-color: transparent; }
#fx .cat { bottom: auto; margin: 0; transform-origin: 0 0; }
.cat svg { width: 100%; overflow: visible; fill: var(--bezel); }
.cat .pose { display: none; }
.cat.sit .sit, .cat.nap .nap, .cat.fly .fly { display: block; }
.cat .fur { fill: var(--fur); } .cat .fur.b { fill: var(--fur-2); } .cat .white { fill: var(--paper); } .cat .nose { fill: var(--nose); } .cat .iris { fill: var(--iris); }
.cat .tail { fill: none; stroke: var(--fur); stroke-width: 8; stroke-linecap: round; }
.cat .tail.curled { stroke: var(--fur-2); }
.cat .lid { fill: none; stroke: var(--paper); stroke-width: 2.2; stroke-linecap: round; }
.cat .z { display: none; position: absolute; left: 20%; top: 18%; color: var(--ink-wall); font: 600 1.6em/1 var(--sans); opacity: 0; animation: snore 2.4s ease-out infinite; }
.cat.nap .z { display: block; }
.cat .z + .z { animation-delay: 1.2s; }
.cat.sit .sit .tail { transform-box: view-box; transform-origin: 66px 78px; animation: wag 1.1s ease-in-out infinite alternate; }
.cat.sit .eyes { transform-box: view-box; transform-origin: 50px 28px; animation: wink 4.3s infinite; }
.cat.nap svg { transform-origin: 50% 93%; animation: breathe 1.6s ease-in-out infinite alternate; }
@keyframes wag { from { transform: rotate(14deg); } to { transform: rotate(-26deg); } }
@keyframes wink { 0%, 94%, 100% { transform: none; } 97% { transform: scaleY(.1); } }
@keyframes breathe { to { transform: scale(1.01, 1.06); } }
@keyframes snore { 0% { transform: translate(0, .6em); opacity: 0; } 30% { opacity: 1; } 100% { transform: translate(-1.4em, -1.4em); opacity: 0; } }

/* What would go on and on stops when the reader pauses the page (WCAG 2.2.2). */
.paused .cat *, .paused .cloud * { animation-play-state: paused !important; }

.hang { position: absolute; z-index: 2; inset: 0 0 auto; overflow: clip; pointer-events: none; }
.hang svg { display: block; width: 100%; height: 100%; }
.hang .cord { fill: none; stroke: var(--metal-2); stroke-width: 2.5; }
.hang .chain { stroke: var(--metal-2); stroke-width: 1.5; }
.hang .bulb { fill: var(--paper); }
.hang .shade, .hang .stand { transition: filter .16s ease, fill .16s ease; }
.pull { position: absolute; z-index: 3; left: -42px; top: -12px; width: 84px; height: 96px; padding: 0; border: 0; border-radius: 1.25rem; background: none; cursor: grab; touch-action: none; transform-origin: 42px 12px; transition: background-color .16s ease; -webkit-tap-highlight-color: transparent; }
.pull:active { cursor: grabbing; }
.pull:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; background: color-mix(in srgb, var(--wall-press) 55%, transparent); }
@media (hover: hover) {
  .pull:hover { background: color-mix(in srgb, var(--wall-press) 45%, transparent); }
  .hang:has(+ .pull:hover) .shade, .hang:has(+ .pull:focus-visible) .shade { filter: brightness(1.06); }
  .hang:has(+ .pull:hover) .stand, .hang:has(+ .pull:focus-visible) .stand { fill: var(--ink-wall); }
}
::view-transition-old(root), ::view-transition-new(root) { animation: none; mix-blend-mode: normal; }

.holding, .holding * { cursor: grabbing !important; user-select: none; -webkit-user-select: none; }
.dev.held .art { z-index: 5; transition: none; }
`;

/** The disco, behind five clicks on the name. */
const DISCO = `
.spot, .eq i { background: var(--p); }
.brand { user-select: none; -webkit-user-select: none; }
.disco { position: absolute; z-index: 2; inset: 0 0 auto; overflow: clip; pointer-events: none; mix-blend-mode: screen; }
.spot { position: absolute; width: 40px; height: 28px; border-radius: 50%; opacity: .6; animation: sweep 2s ease-in-out infinite alternate; }
@keyframes sweep { from { transform: translate(-90px, -30px) rotate(-12deg); } to { transform: translate(90px, 40px) rotate(12deg); } }
.ball { position: absolute; z-index: 3; left: 64%; top: 5.5rem; width: 92px; margin-left: -46px; pointer-events: none; }
.ball::before { content: ""; position: absolute; left: calc(50% - 1px); bottom: 100%; width: 2px; height: 25rem; background: var(--metal-2); }
.ball svg { display: block; border-radius: 50%; background: var(--rack); overflow: hidden; }
.eq { position: absolute; z-index: 2; inset: .9em; display: flex; align-items: end; gap: .5em; padding: 1em 1.2em; border-radius: .5em; background: var(--screen); overflow: hidden; }
.tablet .eq { inset: .8em; padding: 1em 1.15em; border-radius: .8em; }
.phone .eq { inset: .6em; padding: 1.4em .8em; border-radius: 1.2em; gap: .3em; }
.eq i { flex: 1; height: 100%; border-radius: .2em .2em 0 0; transform-origin: bottom; animation: eq .5s ease-in-out infinite alternate; }
@keyframes eq { from { transform: scaleY(.12); } to { transform: scaleY(.95); } }
`;

export const PLAY_CSS = TOY_CSS + DISCO;
