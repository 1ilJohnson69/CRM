import { useEffect, useId } from 'react';

/*
 * The LYFT mark and wordmark, redrawn from the brand file
 * (LYFT-primary-fullcolor-darkbg.pdf): seven rounded bars rising to a centre
 * bar that drops lower, in a warm gold gradient, over a widely tracked "LYFT."
 */

// Bar centres, tops and bottoms in the brand file's own units.
const BARS: [number, number, number][] = [
  [229, 399, 653], [330, 309, 653], [431, 212, 653], [532, 100, 698], [633, 212, 653], [734, 309, 653], [835, 399, 653],
];

export function LyftMark({ size = 28, className, glow }: { size?: number; className?: string; glow?: boolean }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg className={className} width={size} height={size} viewBox="190 80 684 640" aria-hidden="true" style={glow ? { filter: 'drop-shadow(0 0 18px rgba(242, 203, 138, 0.45))' } : undefined}>
      <defs>
        <linearGradient id={`lyft-g-${id}`} x1="0" y1="0" x2="0" y2="1" gradientUnits="objectBoundingBox">
          <stop offset="0" stopColor="#F4CF8E" />
          <stop offset="1" stopColor="#D6A052" />
        </linearGradient>
      </defs>
      {BARS.map(([x, top, bottom]) => (
        <rect key={x} x={x - 15} y={top - 15} width={30} height={bottom - top + 30} rx={15} fill={`url(#lyft-g-${id})`} />
      ))}
    </svg>
  );
}

/** "LYFT." drawn as strokes so it stays crisp at any size and takes the text colour. */
export function LyftWordmark({ height = 14, className }: { height?: number; className?: string }) {
  return (
    <svg className={className} height={height} viewBox="138 904 790 120" aria-label="LYFT" role="img" style={{ display: 'block' }}>
      <g fill="currentColor">
        <path d="M142 911h15v93h73v15h-88z" />
        <path d="M316 918l10-11 54 47 54-47 9 11-56 49v52h-15v-52z" />
        <path d="M553 911h91v15h-77v32h53v14h-53v47h-14z" />
        <path d="M748 911h107v15h-46v93h-15v-93h-46z" />
        <circle cx="912" cy="1009" r="10" />
      </g>
    </svg>
  );
}

/** Mark + wordmark lockup used in the sidebar and on the sign-in page. */
export function LyftLockup({ sub, compact }: { sub?: string; compact?: boolean }) {
  return (
    <div className="lyft-lockup">
      <span className="lyft-tile"><LyftMark size={compact ? 22 : 24} /></span>
      {!compact && (
        <span className="lyft-words">
          <LyftWordmark height={13} />
          {sub && <small>{sub}</small>}
        </span>
      )}
    </div>
  );
}

/**
 * The page backdrop.
 *  - Sign-in page and light mode: a real sky photo (blue sky over a cloud bank).
 *  - Dark mode: an aurora borealis over a mountain ridge, drawn and animated in CSS.
 * Glass panels sit on top and pick up its colour.
 */
// The colour at the top of the screen, for browsers that tint their bars with theme-color (Chrome on Android, older
// Safari): the sky photo's top edge on the sign-in page, the veiled sky in light mode, the aurora's top in dark mode.
// The same colours as the .edge strips in lyft.css, which are what Safari 26 on an iPhone reads.
const EDGE = { login: '#004480', light: '#ABC3D9', dark: '#02070D' };

function useThemeColor(variant: 'app' | 'login') {
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) return;
    const root = document.documentElement;
    const apply = () => { meta.content = variant === 'login' ? EDGE.login : root.dataset.theme === 'light' ? EDGE.light : EDGE.dark; };
    apply();
    const watch = new MutationObserver(apply);
    watch.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    return () => watch.disconnect();
  }, [variant]);
}

export function Backdrop({ variant = 'app' }: { variant?: 'app' | 'login' }) {
  useThemeColor(variant);
  return (
    <div className={`backdrop is-${variant}`} aria-hidden="true">
      <div className="sky-photo" />
      {variant === 'app' && (
        <div className="aurora">
          <div className="night" />
          <div className="stars" />
          <div className="curtain c1" />
          <div className="curtain c2" />
          <div className="curtain c3" />
          <div className="rays" />
          <svg className="ridge" viewBox="0 0 1440 220" preserveAspectRatio="none">
            <path d="M0 160 L90 120 L170 150 L260 92 L330 128 L420 70 L510 118 L600 96 L690 140 L780 84 L860 124 L950 60 L1040 112 L1130 90 L1220 132 L1310 100 L1440 140 L1440 220 L0 220 Z" />
            <path className="near" d="M0 190 L120 160 L230 182 L340 150 L470 178 L590 156 L720 186 L860 158 L990 184 L1120 162 L1260 188 L1440 166 L1440 220 L0 220 Z" />
          </svg>
          <div className="grain" />
        </div>
      )}
      {/* Safari on an iPhone paints its status bar and toolbar in the colour it finds at the top and bottom edges of
          the page's fixed layers. These thin strips give it the backdrop's own colour at each edge (see lyft.css). */}
      <i className="edge top" />
      <i className="edge bottom" />
    </div>
  );
}
