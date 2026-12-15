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
  | 'arrowRight';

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
};

interface IconProps {
  name: IconName;
  size?: number;
  className?: string;
  strokeWidth?: number;
}

export function Icon({ name, size = 16, className, strokeWidth = 1.5 }: IconProps) {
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
      <rect x="0.75" y="0.75" width="26.5" height="26.5" rx="7" fill="#FBFAF7" stroke="#C7C2B6" strokeWidth="1.2" />
      <path
        d="M8 18.5c3.6 0 2.7-9.5 7.3-9.5 3.6 0 3.3 6.6 5.5 6.6"
        stroke="#1E1F1B"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="18.5" r="2.1" fill="#1E1F1B" />
      <circle cx="15.4" cy="9" r="2.2" fill="#1F5AD6" stroke="#FBFAF7" strokeWidth="1" />
      <circle cx="20.8" cy="15.6" r="2.2" fill="#BC5328" stroke="#FBFAF7" strokeWidth="1" />
    </svg>
  );
}
