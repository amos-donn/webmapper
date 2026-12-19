import type { ReactNode } from 'react';

export type IconName =
  | 'globe'
  | 'close'
  | 'search'
  | 'play'
  | 'pause'
  | 'plus'
  | 'minus'
  | 'fit'
  | 'external'
  | 'internal'
  | 'check'
  | 'clock'
  | 'alert'
  | 'info'
  | 'chevronDown'
  | 'image'
  | 'lock'
  | 'ban'
  | 'file'
  | 'loader'
  | 'arrowRight'
  | 'retry'
  | 'expand'
  | 'shrink'
  | 'grid'
  | 'sitemap'
  | 'list'
  | 'sliders'
  | 'bookmark'
  | 'copy'
  | 'trash'
  | 'sun'
  | 'moon'
  | 'palette'
  | 'compass'
  | 'scroll'
  | 'arrowLeft'
  | 'dots';

const ICONS: Record<IconName, ReactNode> = {
  globe: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3c2.4 2.5 3.7 5.5 3.7 9s-1.3 6.5-3.7 9c-2.4-2.5-3.7-5.5-3.7-9S9.6 5.5 12 3Z" />
    </>
  ),
  close: <path d="M6 6l12 12M18 6L6 18" />,
  search: (
    <>
      <circle cx="10.8" cy="10.8" r="6.3" />
      <path d="M15.6 15.6L20 20" />
    </>
  ),
  play: <path d="M8 5.4v13.2L19 12 8 5.4Z" />,
  pause: (
    <>
      <rect x="7.2" y="5.2" width="3.2" height="13.6" rx="0.8" />
      <rect x="13.6" y="5.2" width="3.2" height="13.6" rx="0.8" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  fit: <path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" />,
  external: <path d="M7.5 16.5L16.5 7.5M9 7.5h7.5V15" />,
  internal: <path d="M4.5 12h14M12.5 6l6 6-6 6" />,
  check: <path d="M5 12.5l4.4 4.4L19 7.2" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="8.4" />
      <path d="M12 7.6V12l3 2" />
    </>
  ),
  alert: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.6v5.2" />
      <circle cx="12" cy="16.2" r="0.7" fill="currentColor" stroke="none" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5" />
      <circle cx="12" cy="7.9" r="0.7" fill="currentColor" stroke="none" />
    </>
  ),
  chevronDown: <path d="M6.5 9.2l5.5 5.6 5.5-5.6" />,
  image: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.2" />
      <circle cx="8.7" cy="9.4" r="1.5" />
      <path d="M4.2 16.8l4.8-4.8 3.9 3.9 2.8-2.8 4.1 4.1" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10.4" width="14" height="9.6" rx="2" />
      <path d="M8.2 10.4V8a3.8 3.8 0 017.6 0v2.4" />
    </>
  ),
  ban: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M6.2 6.2l11.6 11.6" />
    </>
  ),
  file: <path d="M7 3.5h7l4 4v13H7v-17ZM14 3.5v4h4" />,
  loader: <path d="M12 3a9 9 0 109 9" />,
  arrowRight: <path d="M4.5 12h14M12.5 6l6 6-6 6" />,
  retry: (
    <>
      <path d="M20 11a8 8 0 10-2.3 5.7" />
      <path d="M20 4v7h-7" />
    </>
  ),
  expand: <path d="M9 4H4v5M15 4h5v5M20 15v5h-5M9 20H4v-5M4 4l5.5 5.5M20 4l-5.5 5.5M20 20l-5.5-5.5M4 20l5.5-5.5" />,
  shrink: <path d="M4 9h5V4M20 9h-5V4M20 15h-5v5M4 15h5v5M9.5 9.5L4 4M14.5 9.5L20 4M14.5 14.5L20 20M9.5 14.5L4 20" />,
  grid: (
    <>
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.2" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.2" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.2" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.2" />
    </>
  ),
  sitemap: (
    <>
      <rect x="9" y="3.5" width="6" height="4.5" rx="1.1" />
      <rect x="3" y="16" width="6" height="4.5" rx="1.1" />
      <rect x="15" y="16" width="6" height="4.5" rx="1.1" />
      <path d="M12 8v3.2M6 16v-2.4a1.8 1.8 0 011.8-1.8h8.4a1.8 1.8 0 011.8 1.8V16" />
    </>
  ),
  list: (
    <>
      <path d="M8.5 7h11M8.5 12h11M8.5 17h11" />
      <circle cx="4.8" cy="7" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="4.8" cy="12" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="4.8" cy="17" r="0.9" fill="currentColor" stroke="none" />
    </>
  ),
  sliders: (
    <>
      <path d="M5 7h8M17 7h2M5 17h2M11 17h8" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </>
  ),
  bookmark: <path d="M6.5 4h11v16l-5.5-3.8L6.5 20V4Z" />,
  copy: (
    <>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 8.5V6.5a2 2 0 00-2-2h-7a2 2 0 00-2 2v7a2 2 0 002 2h2" />
    </>
  ),
  trash: (
    <>
      <path d="M5 7h14M10 4h4M7 7l1 12h8l1-12M10 11v5M14 11v5" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="3.8" />
      <path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6" />
    </>
  ),
  moon: <path d="M20 14.6A8.4 8.4 0 0 1 9.4 4 8.5 8.5 0 1 0 20 14.6Z" />,
  compass: (
    <>
      <circle cx="12" cy="12" r="8.6" />
      <path d="M15.4 8.6l-2 4.8-4.8 2 2-4.8 4.8-2Z" />
    </>
  ),
  scroll: (
    <>
      <rect x="7" y="3.5" width="10" height="17" rx="5" />
      <path d="M12 8v6M9.8 12l2.2 2.2 2.2-2.2" />
    </>
  ),
  arrowLeft: <path d="M19.5 12h-14M11.5 6l-6 6 6 6" />,
  dots: (
    <>
      <circle cx="5.5" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </>
  ),
  palette: (
    <>
      <path d="M12 3.6a8.4 8.4 0 100 16.8c1.3 0 1.9-.8 1.9-1.7 0-.7-.4-1.1-.4-1.7 0-.8.6-1.4 1.5-1.4h1.8A3.6 3.6 0 0020.4 12 8.4 8.4 0 0012 3.6Z" />
      <circle cx="7.8" cy="11.2" r="1" fill="currentColor" stroke="none" />
      <circle cx="10.1" cy="7.7" r="1" fill="currentColor" stroke="none" />
      <circle cx="14.2" cy="7.4" r="1" fill="currentColor" stroke="none" />
    </>
  ),
};

interface IconProps {
  name: IconName;
  size?: number;
  className?: string;
  strokeWidth?: number;
}

export function Icon({ name, size = 16, className, strokeWidth = 1.65 }: IconProps) {
  const filled = name === 'play' || name === 'pause';
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke={filled ? 'none' : 'currentColor'}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      {ICONS[name]}
    </svg>
  );
}

export function Spinner({ size = 14, className = '' }: { size?: number; className?: string }) {
  return <Icon name="loader" size={size} className={`spin ${className}`.trim()} />;
}

export function MapCardMark({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true" focusable="false">
      <rect x="2" y="2" width="28" height="28" rx="8" fill="#FBFAF7" />
      <rect x="6.5" y="7.5" width="9" height="7.5" rx="2" fill="#1F5AD6" />
      <rect x="17" y="17" width="8.5" height="7.5" rx="2" fill="#BC5328" />
      <path d="M11 15v3.2c0 2.4 1.9 3.8 4.2 3.8h2" stroke="#1E1F1B" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="23" cy="10.2" r="2.5" fill="#1E1F1B" />
      <path d="M9 11.2h3.8" stroke="#FBFAF7" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M19.8 20.8h3" stroke="#FBFAF7" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="8" cy="23.3" r="2.1" fill="#1F5AD6" />
    </svg>
  );
}

export function InteractCardMark({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true" focusable="false">
      <rect x="2" y="2" width="28" height="28" rx="8" fill="#FBFAF7" />
      <rect x="6.5" y="7" width="19" height="18" rx="5" fill="#1F5AD6" />
      <path d="M14 11.8v8.4c0 .8.9 1.3 1.6.9l6.6-4.2c.6-.4.6-1.4 0-1.8l-6.6-4.2c-.7-.4-1.6.1-1.6.9Z" fill="#FBFAF7" />
      <circle cx="24" cy="8.2" r="2.8" fill="#BC5328" />
      <path d="M7.5 24.5c2.2.9 4.7.7 6.6-.5" stroke="#1E1F1B" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="7" cy="8" r="1.8" fill="#BC5328" />
    </svg>
  );
}

export function BrandMark({ size = 28 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 28 28"
      fill="none"
      aria-hidden="true"
      focusable="false"
      className="brand-mark-svg"
    >
      <rect className="brand-mark-bg" x="0.75" y="0.75" width="26.5" height="26.5" rx="8" fill="#FBFAF7" stroke="#C7C2B6" strokeWidth="1" />
      <path
        className="brand-mark-line"
        d="M8 18.5c3.6 0 2.7-9.5 7.3-9.5 3.6 0 3.3 6.6 5.5 6.6"
        stroke="#1E1F1B"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle className="brand-mark-dot" cx="8" cy="18.5" r="2.1" fill="#1E1F1B" />
      <circle className="brand-mark-internal" cx="15.4" cy="9" r="2.2" fill="#1F5AD6" stroke="#FBFAF7" strokeWidth="1" />
      <circle className="brand-mark-external" cx="20.8" cy="15.6" r="2.2" fill="#BC5328" stroke="#FBFAF7" strokeWidth="1" />
    </svg>
  );
}
