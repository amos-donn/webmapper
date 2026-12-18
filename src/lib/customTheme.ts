import { applyTheme, type Theme } from './theme';

export type FontId = 'inter' | 'system' | 'helvetica' | 'serif' | 'rounded' | 'mono';

export interface FontOption {
  id: FontId;
  label: string;
  stack: string;
}

/** Local and system fonts only. Webmapper makes no font network requests. */
export const FONT_OPTIONS: FontOption[] = [
  {
    id: 'inter',
    label: 'Inter',
    stack: "'Inter Variable', 'Inter', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif",
  },
  {
    id: 'system',
    label: 'System',
    stack: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  },
  {
    id: 'helvetica',
    label: 'Helvetica',
    stack: "'Helvetica Neue', Helvetica, Arial, sans-serif",
  },
  {
    id: 'serif',
    label: 'Serif',
    stack: "Georgia, 'Iowan Old Style', 'Palatino Linotype', 'Times New Roman', serif",
  },
  {
    id: 'rounded',
    label: 'Rounded',
    stack: "ui-rounded, 'SF Pro Rounded', 'Segoe UI', 'Trebuchet MS', sans-serif",
  },
  {
    id: 'mono',
    label: 'Mono',
    stack: "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace",
  },
];

export type ColorKey =
  | 'background'
  | 'canvas'
  | 'canvasDot'
  | 'card'
  | 'raised'
  | 'sunken'
  | 'field'
  | 'cardHeader'
  | 'cardHeaderSelected'
  | 'border'
  | 'borderStrong'
  | 'borderSoft'
  | 'text'
  | 'textSoft'
  | 'muted'
  | 'faint'
  | 'selection'
  | 'accent'
  | 'accentText'
  | 'internal'
  | 'external'
  | 'buttonBg'
  | 'buttonText'
  | 'buttonHover'
  | 'success'
  | 'danger'
  | 'warning'
  | 'shadow'
  | 'edgeStrip';

export type ThemeColors = Record<ColorKey, string>;

export interface TypographySettings {
  font: FontId;
  headingFont: FontId;
  bodyWeight: number;
  titleWeight: number;
  baseSize: number;
  titleSize: number;
}

export interface ThemeSettings {
  preset: string;
  mode: Theme;
  colors: ThemeColors;
  typography: TypographySettings;
  shadowStrength: number;
}

export interface ColorControl {
  key: ColorKey;
  label: string;
  group: 'Surfaces' | 'Lines & shadows' | 'Text' | 'Accent, links & buttons' | 'Status' | 'Presentation';
}

/** Understandable colour controls, grouped into a compact panel. */
export const COLOR_CONTROLS: ColorControl[] = [
  { key: 'background', label: 'App background', group: 'Surfaces' },
  { key: 'canvas', label: 'Canvas', group: 'Surfaces' },
  { key: 'canvasDot', label: 'Canvas dots', group: 'Surfaces' },
  { key: 'card', label: 'Cards', group: 'Surfaces' },
  { key: 'cardHeader', label: 'Card header', group: 'Surfaces' },
  { key: 'cardHeaderSelected', label: 'Card header selected', group: 'Surfaces' },
  { key: 'raised', label: 'Raised surface', group: 'Surfaces' },
  { key: 'sunken', label: 'Sunken surface', group: 'Surfaces' },
  { key: 'field', label: 'Input fields', group: 'Surfaces' },
  { key: 'border', label: 'Borders', group: 'Lines & shadows' },
  { key: 'borderStrong', label: 'Strong borders', group: 'Lines & shadows' },
  { key: 'borderSoft', label: 'Soft borders', group: 'Lines & shadows' },
  { key: 'shadow', label: 'Shadows', group: 'Lines & shadows' },
  { key: 'text', label: 'Text', group: 'Text' },
  { key: 'textSoft', label: 'Secondary text', group: 'Text' },
  { key: 'muted', label: 'Muted text', group: 'Text' },
  { key: 'faint', label: 'Faint text', group: 'Text' },
  { key: 'selection', label: 'Text selection', group: 'Text' },
  { key: 'accent', label: 'Accent', group: 'Accent, links & buttons' },
  { key: 'accentText', label: 'On accent', group: 'Accent, links & buttons' },
  { key: 'internal', label: 'Internal links', group: 'Accent, links & buttons' },
  { key: 'external', label: 'Cross-site links', group: 'Accent, links & buttons' },
  { key: 'buttonBg', label: 'Button background', group: 'Accent, links & buttons' },
  { key: 'buttonText', label: 'Button text', group: 'Accent, links & buttons' },
  { key: 'buttonHover', label: 'Button hover', group: 'Accent, links & buttons' },
  { key: 'success', label: 'Success', group: 'Status' },
  { key: 'danger', label: 'Error', group: 'Status' },
  { key: 'warning', label: 'Warning', group: 'Status' },
  { key: 'edgeStrip', label: 'Presentation edge', group: 'Presentation' },
];

const DEFAULT_TYPOGRAPHY: TypographySettings = {
  font: 'inter',
  headingFont: 'inter',
  bodyWeight: 400,
  titleWeight: 600,
  baseSize: 13,
  titleSize: 15,
};

function makeTheme(
  preset: string,
  mode: Theme,
  colors: ThemeColors,
  typography: Partial<TypographySettings> = {},
  shadowStrength = 100,
): ThemeSettings {
  return {
    preset,
    mode,
    colors,
    typography: { ...DEFAULT_TYPOGRAPHY, ...typography },
    shadowStrength,
  };
}

export const LIGHT_PRESET = makeTheme(
  'light',
  'light',
  {
    background: '#faf9f6',
    canvas: '#efede8',
    canvasDot: '#d4d0c7',
    card: '#ffffff',
    raised: '#f4f2ee',
    sunken: '#eae7e1',
    field: '#ffffff',
    cardHeader: '#f5f3ee',
    cardHeaderSelected: '#eae6de',
    border: '#dfdbd3',
    borderStrong: '#c9c4ba',
    borderSoft: '#ece9e3',
    text: '#171613',
    textSoft: '#3c3a34',
    muted: '#625e56',
    faint: '#6f6a61',
    selection: '#d7dff2',
    accent: '#1f5ad6',
    accentText: '#ffffff',
    internal: '#1f5ad6',
    external: '#b4532a',
    buttonBg: '#1a1916',
    buttonText: '#ffffff',
    buttonHover: '#2f2d28',
    success: '#2c6b4f',
    danger: '#963c1f',
    warning: '#7a5600',
    shadow: '#181610',
    edgeStrip: '#1f5ad6',
  },
  { font: 'inter', headingFont: 'inter', bodyWeight: 400, titleWeight: 600, baseSize: 13, titleSize: 15 },
  70,
);

export const DARK_PRESET = makeTheme(
  'dark',
  'dark',
  {
    background: '#181817',
    canvas: '#111110',
    canvasDot: '#2c2b28',
    card: '#1f1f1d',
    raised: '#222220',
    sunken: '#2b2a27',
    field: '#151514',
    cardHeader: '#282725',
    cardHeaderSelected: '#34322f',
    border: '#34332f',
    borderStrong: '#4c4a44',
    borderSoft: '#282724',
    text: '#f4f2ed',
    textSoft: '#d5d1c8',
    muted: '#aaa49a',
    faint: '#928c82',
    selection: '#3b4557',
    accent: '#8bb0ff',
    accentText: '#0c111a',
    internal: '#8bb0ff',
    external: '#f29b6c',
    buttonBg: '#f0ede4',
    buttonText: '#1e1e1b',
    buttonHover: '#ffffff',
    success: '#83cfa6',
    danger: '#f3947e',
    warning: '#f0c36d',
    shadow: '#000000',
    edgeStrip: '#8bb0ff',
  },
  { font: 'inter', headingFont: 'inter', bodyWeight: 400, titleWeight: 600, baseSize: 13, titleSize: 15 },
  55,
);

const XCODE_LIGHT_PRESET = makeTheme(
  'xcode-light',
  'light',
  {
    background: '#f5f5f7',
    canvas: '#e8e8ed',
    canvasDot: '#c7c7cc',
    card: '#ffffff',
    raised: '#f2f2f7',
    sunken: '#e5e5ea',
    field: '#ffffff',
    cardHeader: '#f2f2f7',
    cardHeaderSelected: '#e5e5ea',
    border: '#d1d1d6',
    borderStrong: '#aeaeb2',
    borderSoft: '#e5e5ea',
    text: '#1c1c1e',
    textSoft: '#3a3a3c',
    muted: '#5f5f63',
    faint: '#6c6c70',
    selection: '#d1d1d6',
    accent: '#0066cc',
    accentText: '#ffffff',
    internal: '#0066cc',
    external: '#b25000',
    buttonBg: '#0066cc',
    buttonText: '#ffffff',
    buttonHover: '#0057b3',
    success: '#1f7a3d',
    danger: '#c4271e',
    warning: '#9a5b00',
    shadow: '#000000',
    edgeStrip: '#0066cc',
  },
  { font: 'system', headingFont: 'system', bodyWeight: 400, titleWeight: 600, baseSize: 13, titleSize: 15 },
  35,
);

const XCODE_DARK_PRESET = makeTheme(
  'xcode-dark',
  'dark',
  {
    background: '#1f1f24',
    canvas: '#17171b',
    canvasDot: '#3a3a40',
    card: '#25252a',
    raised: '#2a2a30',
    sunken: '#323238',
    field: '#1b1b20',
    cardHeader: '#2e2e33',
    cardHeaderSelected: '#38383f',
    border: '#3c3c43',
    borderStrong: '#5a5a63',
    borderSoft: '#2f2f35',
    text: '#f2f2f7',
    textSoft: '#d1d1d6',
    muted: '#a1a1a6',
    faint: '#8e8e93',
    selection: '#3f3f4a',
    accent: '#0a84ff',
    accentText: '#00101e',
    internal: '#64b0ff',
    external: '#ff9f6b',
    buttonBg: '#0a84ff',
    buttonText: '#00101e',
    buttonHover: '#3a9bff',
    success: '#6fd58a',
    danger: '#ff8a80',
    warning: '#ffd479',
    shadow: '#000000',
    edgeStrip: '#0a84ff',
  },
  { font: 'system', headingFont: 'system', bodyWeight: 400, titleWeight: 600, baseSize: 13, titleSize: 15 },
  35,
);

const GRAPHITE_PRESET = makeTheme(
  'graphite',
  'dark',
  {
    background: '#17191e',
    canvas: '#121418',
    canvasDot: '#353b46',
    card: '#1e2127',
    raised: '#252932',
    sunken: '#2b303a',
    field: '#171a20',
    cardHeader: '#242830',
    cardHeaderSelected: '#303744',
    border: '#333a45',
    borderStrong: '#4d5867',
    borderSoft: '#272c35',
    text: '#f2f4f8',
    textSoft: '#cfd5df',
    muted: '#9fa9b8',
    faint: '#8d98a8',
    selection: '#344966',
    accent: '#6aa8ff',
    accentText: '#06111f',
    internal: '#7db4ff',
    external: '#f2aa6b',
    buttonBg: '#6aa8ff',
    buttonText: '#06111f',
    buttonHover: '#8abbff',
    success: '#7fcca1',
    danger: '#f59b87',
    warning: '#f4c66f',
    shadow: '#000000',
    edgeStrip: '#6aa8ff',
  },
  { font: 'inter', headingFont: 'system', bodyWeight: 400, titleWeight: 600, baseSize: 13, titleSize: 15 },
  45,
);

const NORD_PRESET = makeTheme(
  'nord',
  'dark',
  {
    background: '#2e3440',
    canvas: '#242933',
    canvasDot: '#3b4252',
    card: '#2b313c',
    raised: '#343b48',
    sunken: '#3b4252',
    field: '#252b35',
    cardHeader: '#303744',
    cardHeaderSelected: '#3b4352',
    border: '#434c5e',
    borderStrong: '#5b667b',
    borderSoft: '#363e4c',
    text: '#eceff4',
    textSoft: '#d8dee9',
    muted: '#b0bac9',
    faint: '#9aa5b6',
    selection: '#4c566a',
    accent: '#88c0d0',
    accentText: '#102026',
    internal: '#8fbcbb',
    external: '#e8a87c',
    buttonBg: '#88c0d0',
    buttonText: '#102026',
    buttonHover: '#9fd0dd',
    success: '#a3be8c',
    danger: '#f08a93',
    warning: '#ebcb8b',
    shadow: '#000000',
    edgeStrip: '#88c0d0',
  },
  { font: 'system', headingFont: 'system', bodyWeight: 400, titleWeight: 600, baseSize: 13, titleSize: 15 },
  35,
);

const PAPER_PRESET = makeTheme(
  'paper',
  'light',
  {
    background: '#f6f0e2',
    canvas: '#ebe1cc',
    canvasDot: '#d3c5a8',
    card: '#fffbf2',
    raised: '#f0e7d5',
    sunken: '#e8ddc7',
    field: '#fffdf8',
    cardHeader: '#f3ebda',
    cardHeaderSelected: '#e7dcc7',
    border: '#d4c6ab',
    borderStrong: '#b7a687',
    borderSoft: '#e5dbc6',
    text: '#27231c',
    textSoft: '#433f35',
    muted: '#655d4e',
    faint: '#6b6353',
    selection: '#d8ccb0',
    accent: '#2c5d4f',
    accentText: '#fffbf2',
    internal: '#1f5b87',
    external: '#9a4a22',
    buttonBg: '#2c5d4f',
    buttonText: '#fffbf2',
    buttonHover: '#386d5e',
    success: '#266044',
    danger: '#923527',
    warning: '#7a5600',
    shadow: '#3a2f1e',
    edgeStrip: '#2c5d4f',
  },
  { font: 'inter', headingFont: 'serif', bodyWeight: 400, titleWeight: 600, baseSize: 13, titleSize: 16 },
  50,
);

const EMBER_PRESET = makeTheme(
  'ember',
  'dark',
  {
    background: '#1c1512',
    canvas: '#231a16',
    canvasDot: '#44352d',
    card: '#2a1f1a',
    raised: '#342720',
    sunken: '#3c2d25',
    field: '#211915',
    cardHeader: '#30231d',
    cardHeaderSelected: '#3f2e26',
    border: '#4a392f',
    borderStrong: '#684f42',
    borderSoft: '#392c25',
    text: '#f8ede2',
    textSoft: '#dfcfc0',
    muted: '#bca795',
    faint: '#a89482',
    selection: '#5a4132',
    accent: '#ff9a6b',
    accentText: '#24120a',
    internal: '#ffb894',
    external: '#ffd166',
    buttonBg: '#ff9a6b',
    buttonText: '#24120a',
    buttonHover: '#ffb38d',
    success: '#91d3aa',
    danger: '#ff9f8d',
    warning: '#ffd166',
    shadow: '#000000',
    edgeStrip: '#ff9a6b',
  },
  { font: 'inter', headingFont: 'inter', bodyWeight: 400, titleWeight: 600, baseSize: 13, titleSize: 15 },
  50,
);

export const THEME_PRESETS: ThemeSettings[] = [
  LIGHT_PRESET,
  DARK_PRESET,
  XCODE_LIGHT_PRESET,
  XCODE_DARK_PRESET,
  GRAPHITE_PRESET,
  NORD_PRESET,
  PAPER_PRESET,
  EMBER_PRESET,
];

export const PRESET_LABELS: Record<string, string> = {
  light: 'Light',
  dark: 'Dark',
  'xcode-light': 'Xcode Light',
  'xcode-dark': 'Xcode Dark',
  graphite: 'Graphite',
  nord: 'Nord',
  paper: 'Paper',
  ember: 'Ember',
  custom: 'Custom',
};

export const PRESET_NOTES: Record<string, string> = {
  light: 'Soft stone paper, crisp white cards and cobalt links. Inter with calm weights.',
  dark: 'Deep graphite, soft white text and cool blue links. Inter with calm weights.',
  'xcode-light': 'Cool Apple-style greys, white cards and Xcode blue. System font.',
  'xcode-dark': 'Deep graphite, cool grey panels and Xcode blue. System font.',
  graphite: 'Cool slate surfaces with a bright blue accent. Inter text, system headings.',
  nord: 'Polar blue-grey palette with frost accents. System font.',
  paper: 'Warm parchment with a green accent and serif headings. Inter text.',
  ember: 'Deep warm brown with an amber accent and cream text. Inter.',
  custom: 'Your own colours, fonts and weights, saved in this browser.',
};

export const THEME_STORAGE_KEY = 'webmapper.customTheme';
export const THEME_VARS_KEY = 'webmapper.customThemeVars';
export const THEME_MODE_KEY = 'webmapper.customThemeMode';
export const THEME_ID_KEY = 'webmapper.customThemeId';

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

export function normalizeHex(value: string): string | null {
  const raw = value.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    return `#${raw
      .split('')
      .map((char) => char + char)
      .join('')
      .toLowerCase()}`;
  }
  if (/^[0-9a-fA-F]{6}$/.test(raw)) return `#${raw.toLowerCase()}`;
  return null;
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const normalized = normalizeHex(hex) ?? '#000000';
  const value = parseInt(normalized.slice(1), 16);
  return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

export function rgba(hex: string, alpha: number): string {
  const { r, g, b } = hexToRgb(hex);
  const a = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 1));
  return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
}

export function mixHex(from: string, to: string, amount: number): string {
  const a = hexToRgb(from);
  const b = hexToRgb(to);
  const t = Math.max(0, Math.min(1, amount));
  return `#${[a.r + (b.r - a.r) * t, a.g + (b.g - a.g) * t, a.b + (b.b - a.b) * t]
    .map((v) => clampByte(v).toString(16).padStart(2, '0'))
    .join('')}`;
}

export function contrastRatio(a: string, b: string): number {
  const lum = (hex: string) => {
    const { r, g, b: blue } = hexToRgb(hex);
    const channel = (value: number) => {
      const s = value / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(blue);
  };
  const la = lum(a);
  const lb = lum(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

interface ContrastPair {
  label: string;
  fg: ColorKey;
  bg: ColorKey;
  min: number;
}

const CONTRAST_PAIRS: ContrastPair[] = [
  { label: 'Main text on app background', fg: 'text', bg: 'background', min: 4.5 },
  { label: 'Main text on cards', fg: 'text', bg: 'card', min: 4.5 },
  { label: 'Main text on the canvas', fg: 'text', bg: 'canvas', min: 4.5 },
  { label: 'Card header text', fg: 'text', bg: 'cardHeader', min: 4.5 },
  { label: 'Secondary text on cards', fg: 'textSoft', bg: 'card', min: 4.5 },
  { label: 'Secondary text on app background', fg: 'textSoft', bg: 'background', min: 4.5 },
  { label: 'Secondary text on raised surfaces', fg: 'textSoft', bg: 'raised', min: 4.5 },
  { label: 'Muted text on cards', fg: 'muted', bg: 'card', min: 4.0 },
  { label: 'Muted text on app background', fg: 'muted', bg: 'background', min: 4.0 },
  { label: 'Muted text on raised surfaces', fg: 'muted', bg: 'raised', min: 4.0 },
  { label: 'Muted text on card headers', fg: 'muted', bg: 'cardHeader', min: 4.0 },
  { label: 'Faint text on app background', fg: 'faint', bg: 'background', min: 4.0 },
  { label: 'Faint text on cards', fg: 'faint', bg: 'card', min: 4.0 },
  { label: 'Faint text on the canvas', fg: 'faint', bg: 'canvas', min: 4.0 },
  { label: 'Faint text on card headers', fg: 'faint', bg: 'cardHeader', min: 4.0 },
  { label: 'Button text on button background', fg: 'buttonText', bg: 'buttonBg', min: 4.5 },
  { label: 'Button text on button hover', fg: 'buttonText', bg: 'buttonHover', min: 4.5 },
  { label: 'Internal links on cards', fg: 'internal', bg: 'card', min: 4.0 },
  { label: 'Internal links on app background', fg: 'internal', bg: 'background', min: 4.0 },
  { label: 'Cross-site links on cards', fg: 'external', bg: 'card', min: 4.0 },
  { label: 'Cross-site links on app background', fg: 'external', bg: 'background', min: 4.0 },
  { label: 'Accent on app background', fg: 'accent', bg: 'background', min: 4.0 },
  { label: 'Accent on cards', fg: 'accent', bg: 'card', min: 4.0 },
  { label: 'Success text on cards', fg: 'success', bg: 'card', min: 4.0 },
  { label: 'Error text on cards', fg: 'danger', bg: 'card', min: 4.0 },
  { label: 'Warning text on cards', fg: 'warning', bg: 'card', min: 4.0 },
  { label: 'Text on accent', fg: 'accentText', bg: 'accent', min: 4.0 },
];

export interface ContrastIssue {
  label: string;
  fg: ColorKey;
  bg: ColorKey;
  ratio: number;
  min: number;
}

export function contrastIssues(settings: ThemeSettings): ContrastIssue[] {
  const issues: ContrastIssue[] = [];
  const seen = new Set<string>();
  for (const pair of CONTRAST_PAIRS) {
    const ratio = contrastRatio(settings.colors[pair.fg], settings.colors[pair.bg]);
    if (ratio + 0.01 >= pair.min) continue;
    const key = `${pair.fg}|${pair.bg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push({
      label: pair.label,
      fg: pair.fg,
      bg: pair.bg,
      ratio,
      min: pair.min,
    });
  }
  return issues;
}

/** Move one foreground colour toward black or white until it is readable. */
export function ensureContrast(fg: string, bg: string, minRatio: number): string {
  if (contrastRatio(fg, bg) + 0.01 >= minRatio) return fg;
  const bgLum = contrastRatio(bg, '#000000') > 2.2;
  const target = bgLum ? '#000000' : '#ffffff';
  let low = 0;
  let high = 1;
  for (let i = 0; i < 18; i += 1) {
    const mid = (low + high) / 2;
    const candidate = mixHex(fg, target, mid);
    if (contrastRatio(candidate, bg) >= minRatio) high = mid;
    else low = mid;
  }
  return mixHex(fg, target, high);
}

export function fixContrast(settings: ThemeSettings): ThemeSettings {
  const colors = { ...settings.colors };
  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false;
    for (const pair of CONTRAST_PAIRS) {
      if (contrastRatio(colors[pair.fg], colors[pair.bg]) + 0.01 >= pair.min) continue;
      // When one foreground colour fails on only some of its surfaces, the
      // outlier surface is the problem: move it toward readable, not every
      // piece of text in the app. If every surface fails, fix the text colour.
      const passingPeer = CONTRAST_PAIRS.find(
        (other) =>
          other.fg === pair.fg &&
          other.bg !== pair.bg &&
          contrastRatio(colors[other.fg], colors[other.bg]) + 0.01 >= pair.min,
      );
      if (passingPeer) {
        // Bring the outlier surface into the same family as a surface where
        // this text already reads well, for a clean one-click repair.
        if (colors[pair.bg] !== colors[passingPeer.bg]) {
          colors[pair.bg] = colors[passingPeer.bg];
          changed = true;
        }
      } else {
        const nextFg = ensureContrast(colors[pair.fg], colors[pair.bg], pair.min);
        if (nextFg !== colors[pair.fg]) {
          colors[pair.fg] = nextFg;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return { ...settings, preset: 'custom', colors };
}

function fontStack(id: FontId): string {
  return (FONT_OPTIONS.find((option) => option.id === id) ?? FONT_OPTIONS[0]).stack;
}

export function cssVarsFor(settings: ThemeSettings): Record<string, string> {
  const c = settings.colors;
  const t = settings.typography;
  const strength = Math.max(0, Math.min(100, settings.shadowStrength)) / 100;
  const shadow = c.shadow;
  const vars: Record<string, string> = {
    '--canvas': c.canvas,
    '--canvas-dot': c.canvasDot,
    '--surface': c.background,
    '--surface-2': c.raised,
    '--surface-3': c.sunken,
    '--paper': c.card,
    '--field': c.field,
    '--ink': c.text,
    '--ink-2': c.textSoft,
    '--muted': c.muted,
    '--faint': c.faint,
    '--line': c.border,
    '--line-strong': c.borderStrong,
    '--line-soft': c.borderSoft,
    '--internal': c.internal,
    '--internal-soft': rgba(c.internal, 0.12),
    '--internal-line': rgba(c.internal, 0.48),
    '--external': c.external,
    '--external-soft': rgba(c.external, 0.12),
    '--external-line': rgba(c.external, 0.48),
    '--accent': c.accent,
    '--accent-ink': c.accentText,
    '--button-bg': c.buttonBg,
    '--button-text': c.buttonText,
    '--button-hover': c.buttonHover,
    '--ok': c.success,
    '--danger': c.danger,
    '--warn': c.warning,
    '--health-ok': c.success,
    '--health-ok-soft': rgba(c.success, settings.mode === 'dark' ? 0.14 : 0.09),
    '--health-ok-line': rgba(c.success, settings.mode === 'dark' ? 0.5 : 0.42),
    '--health-broken': c.danger,
    '--health-broken-soft': rgba(c.danger, settings.mode === 'dark' ? 0.14 : 0.09),
    '--health-broken-line': rgba(c.danger, settings.mode === 'dark' ? 0.5 : 0.42),
    '--selection': c.selection,
    '--chrome': c.cardHeader,
    '--chrome-hover': mixHex(c.cardHeader, c.text, 0.05),
    '--chrome-selected': c.cardHeaderSelected,
    '--hover-bg': c.raised,
    '--action-hover': c.buttonHover,
    '--shadow-color': c.shadow,
    '--shadow-panel': `0 1px 2px ${rgba(shadow, 0.05 * strength)}, 0 10px 28px ${rgba(shadow, 0.065 * strength)}, 0 30px 60px ${rgba(shadow, 0.035 * strength)}`,
    '--shadow-panel-selected': `0 0 0 1px ${rgba(c.accent, 0.55)}, 0 18px 46px ${rgba(shadow, 0.12 * strength)}, 0 44px 84px ${rgba(shadow, 0.06 * strength)}`,
    '--shadow-tag': `0 1px 2px ${rgba(shadow, 0.06 * strength)}`,
    '--present-edge': c.edgeStrip,
    '--present-edge-ink':
      contrastRatio(c.edgeStrip, '#ffffff') >= contrastRatio(c.edgeStrip, '#000000')
        ? '#ffffff'
        : '#000000',
    '--font': fontStack(t.font),
    '--font-heading': fontStack(t.headingFont),
    '--weight-body': String(t.bodyWeight),
    '--weight-title': String(t.titleWeight),
    '--size-base': `${t.baseSize}px`,
    '--size-title': `${t.titleSize}px`,
    '--font-size-base': `${t.baseSize}px`,
    '--font-size-title': `${t.titleSize}px`,
  };
  if (settings.mode === 'dark') {
    vars['--hover-bg'] = mixHex(c.background, c.text, 0.06);
  }
  return vars;
}

export function normalizeThemeSettings(raw: unknown): ThemeSettings | null {
  if (!raw || typeof raw !== 'object') return null;
  const input = raw as Record<string, unknown>;
  const base = input.mode === 'dark' ? DARK_PRESET : LIGHT_PRESET;
  const palette = input.colors && typeof input.colors === 'object' ? (input.colors as Record<string, unknown>) : {};
  const colors = { ...base.colors };
  for (const control of COLOR_CONTROLS) {
    const value = palette[control.key];
    if (typeof value === 'string') {
      const normalized = normalizeHex(value);
      if (normalized) colors[control.key] = normalized;
    }
  }
  const rawType =
    input.typography && typeof input.typography === 'object'
      ? (input.typography as Record<string, unknown>)
      : {};
  const fontIds = new Set(FONT_OPTIONS.map((option) => option.id));
  const font = fontIds.has(rawType.font as FontId) ? (rawType.font as FontId) : base.typography.font;
  const headingFont = fontIds.has(rawType.headingFont as FontId)
    ? (rawType.headingFont as FontId)
    : font;
  const clampNumber = (value: unknown, fallback: number, min: number, max: number) => {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
  };
  const typography: TypographySettings = {
    font,
    headingFont,
    bodyWeight: clampNumber(rawType.bodyWeight, base.typography.bodyWeight, 300, 700),
    titleWeight: clampNumber(rawType.titleWeight, base.typography.titleWeight, 400, 800),
    baseSize: clampNumber(rawType.baseSize, base.typography.baseSize, 11, 18),
    titleSize: clampNumber(rawType.titleSize, base.typography.titleSize, 12, 24),
  };
  const preset = typeof input.preset === 'string' && input.preset ? input.preset : 'custom';
  const shadowStrength = clampNumber(input.shadowStrength, base.shadowStrength, 0, 100);
  return { preset, mode: input.mode === 'dark' ? 'dark' : 'light', colors, typography, shadowStrength };
}

export function readCustomTheme(): ThemeSettings | null {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (!raw) return null;
    return normalizeThemeSettings(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveCustomTheme(settings: ThemeSettings | null): void {
  try {
    if (!settings) {
      window.localStorage.removeItem(THEME_STORAGE_KEY);
      window.localStorage.removeItem(THEME_VARS_KEY);
      window.localStorage.removeItem(THEME_MODE_KEY);
      window.localStorage.removeItem(THEME_ID_KEY);
      return;
    }
    window.localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(settings));
    window.localStorage.setItem(THEME_VARS_KEY, JSON.stringify(cssVarsFor(settings)));
    window.localStorage.setItem(THEME_MODE_KEY, settings.mode);
    window.localStorage.setItem(THEME_ID_KEY, settings.preset);
  } catch {
    // Storage can be unavailable; the theme still applies for this visit.
  }
}

let appliedVarKeys: string[] = [];

export function applyCustomTheme(settings: ThemeSettings | null): void {
  const root = document.documentElement;
  for (const key of appliedVarKeys) root.style.removeProperty(key);
  appliedVarKeys = [];
  if (!settings) {
    delete root.dataset.customTheme;
    delete root.dataset.themeActive;
    applyTheme(resolveThemeFromDocument(root.dataset.theme));
    return;
  }
  const vars = cssVarsFor(settings);
  for (const [key, value] of Object.entries(vars)) root.style.setProperty(key, value);
  appliedVarKeys = Object.keys(vars);
  root.dataset.theme = settings.mode;
  root.dataset.customTheme = settings.preset;
  root.dataset.themeActive = 'custom';
  root.style.colorScheme = settings.mode;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = settings.colors.background;
}

function resolveThemeFromDocument(value: string | undefined): Theme {
  return value === 'dark' ? 'dark' : 'light';
}

export function presetForMode(mode: Theme): ThemeSettings {
  return mode === 'dark' ? DARK_PRESET : LIGHT_PRESET;
}

export function cloneTheme(settings: ThemeSettings): ThemeSettings {
  return {
    ...settings,
    colors: { ...settings.colors },
    typography: { ...settings.typography },
  };
}

export function themeWithChange(
  base: ThemeSettings,
  change: Partial<Omit<ThemeSettings, 'preset' | 'colors' | 'typography'>> & {
    colors?: Partial<ThemeColors>;
    typography?: Partial<TypographySettings>;
  },
): ThemeSettings {
  return {
    ...base,
    ...change,
    preset: 'custom',
    colors: { ...base.colors, ...(change.colors ?? {}) },
    typography: { ...base.typography, ...(change.typography ?? {}) },
  };
}
