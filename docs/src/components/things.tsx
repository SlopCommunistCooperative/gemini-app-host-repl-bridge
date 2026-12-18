import type { ReactNode } from "react";

/** What can stand on a desk or a shelf. The devices are the hub's; the rest is drawn here to match. */
export type Kind = "laptop" | "monitor" | "phone" | "server" | "cabinet" | "consent" | "toolbox" | "globe" | "books" | "plant";

function Bays({ n }: { n: number }) {
  return (
    <span className="rack">
      {Array.from({ length: n }, (_, i) => (
        <span className="bay" key={i} />
      ))}
    </span>
  );
}

function Screen({ children }: { children?: ReactNode }) {
  return (
    <span className="scr">
      <span className="glass">{children ?? <i className="cur">$ </i>}</span>
    </span>
  );
}

const DRAWINGS: Record<Kind, (children?: ReactNode) => ReactNode> = {
  laptop: (children) => (
    <>
      <Screen>{children}</Screen>
      <span className="base" />
    </>
  ),
  monitor: (children) => (
    <>
      <Screen>{children}</Screen>
      <span className="leg" />
      <span className="foot" />
    </>
  ),
  /* The hub's own question, on the monitor it is asked on. */
  consent: () => (
    <>
      <span className="scr">
        <span className="glass">
          <span className="line" />
          <span className="line" />
          <span className="pills">
            <span />
            <span />
          </span>
        </span>
      </span>
      <span className="leg" />
      <span className="foot" />
    </>
  ),
  phone: (children) => <Screen>{children}</Screen>,
  server: () => <Bays n={3} />,
  cabinet: () => <Bays n={8} />,
  toolbox: () => (
    <svg viewBox="0 0 220 156">
      <g className="tools">
        <path className="metal" d="M52 70V30a17 17 0 1 1 18 0v40z" />
        <path className="wall" d="M54 2h14v17a7 7 0 0 1-14 0z" />
        <path className="yellow" d="M147 4a9 9 0 0 1 18 0v32h-18z" />
        <path className="metal" d="M152 36h8v36h-8z" />
      </g>
      <path className="handle" d="M84 58V44a12 12 0 0 1 12-12h28a12 12 0 0 1 12 12v14" />
      <path className="box" d="M12 70h196v74a12 12 0 0 1-12 12H24a12 12 0 0 1-12-12z" />
      <rect className="lid" x="4" y="54" width="212" height="32" rx="8" />
      <rect className="metal" x="97" y="72" width="26" height="28" rx="4" />
    </svg>
  ),
  globe: () => (
    <svg viewBox="0 0 160 196">
      <clipPath id="globe">
        <circle cx="76" cy="82" r="60" />
      </clipPath>
      <path className="arc" d="M52 10a76 76 0 1 1 22 148" />
      <path className="metal2" d="M70 156h12v24H70zM36 196a40 20 0 0 1 80 0z" />
      <circle className="sea" cx="76" cy="82" r="60" />
      <g clipPath="url(#globe)">
        <g className="land">
          {[0, 160].map((x) => (
            <path
              key={x}
              transform={`translate(${x} 0)`}
              d="M18 44c14-14 34-18 46-8s2 20-8 26-4 18-16 20-32-24-22-38zM62 96c12-6 28 0 30 12s-12 34-20 34-12-12-14-22-6-18 4-24zM100 40c12-10 34-6 40 6s-4 22-14 24-8 12-18 10-20-30-8-40zM112 104c8-4 20 0 20 8s-8 14-16 12-12-16-4-20z"
            />
          ))}
        </g>
      </g>
    </svg>
  ),
  books: () => (
    <svg viewBox="0 0 190 108">
      <rect className="b1" x="8" y="72" width="174" height="36" rx="6" />
      <path className="page" d="M26 80h156v20H26a10 10 0 0 1 0-20z" />
      <rect className="b2" x="22" y="32" width="150" height="40" rx="6" />
      <path className="page" d="M40 40h132v24H40a12 12 0 0 1 0-24z" />
      <rect className="b3" x="4" y="0" width="160" height="32" rx="6" />
      <path className="page" d="M22 7h142v18H22a9 9 0 0 1 0-18z" />
      <path className="b2" d="M120 7h14v40l-7-7-7 7z" />
    </svg>
  ),
  plant: () => (
    <svg viewBox="0 0 120 170">
      <path className="leaf" d="M58 116C30 108 14 84 16 52c24 8 40 30 42 64z" />
      <path className="leaf" d="M62 116c28-8 44-32 42-64-24 8-40 30-42 64z" />
      <path className="leaf b" d="M60 118C44 88 44 48 60 18c16 30 16 70 0 100z" />
      <path className="pot" d="M34 112h52l-6 58H40z" />
      <path className="rim" d="M30 106h60v14H30z" />
    </svg>
  ),
};

interface ThingProps {
  kind: Kind;
  className?: string;
  /** What is on its screen, if it has one. */
  children?: ReactNode;
}

/** A drawing. It says nothing: whatever it stands for is in words next to it. */
export function Thing({ kind, className = "", children }: ThingProps) {
  const device = kind === "consent" ? "monitor consent" : kind;
  return (
    <span className={`art ${device} ${className}`} aria-hidden="true">
      {DRAWINGS[kind](children)}
      <span className="perch" />
    </span>
  );
}
