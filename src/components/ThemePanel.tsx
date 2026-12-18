import {
  COLOR_CONTROLS,
  FONT_OPTIONS,
  PRESET_LABELS,
  PRESET_NOTES,
  THEME_PRESETS,
  cloneTheme,
  contrastIssues,
  fixContrast,
  presetForMode,
  themeWithChange,
  type ColorKey,
  type FontId,
  type ThemeSettings,
} from '../lib/customTheme';
import type { Theme } from '../lib/theme';
import { Icon } from './Icons';

interface ThemePanelProps {
  theme: Theme;
  settings: ThemeSettings | null;
  onChange: (next: ThemeSettings) => void;
  onBuiltIn: (mode: Theme) => void;
}

const COLOR_GROUPS = [
  'Surfaces',
  'Lines & shadows',
  'Text',
  'Accent, links & buttons',
  'Status',
  'Presentation',
] as const;

export function ThemePanel({ theme, settings, onChange, onBuiltIn }: ThemePanelProps) {
  const base = settings ?? presetForMode(theme);
  const activeId = settings ? settings.preset : theme;
  const activeNote = PRESET_NOTES[activeId] ?? PRESET_NOTES.custom;
  const issues = contrastIssues(base);
  const colors = base.colors;
  const typography = base.typography;

  const pickPreset = (presetId: string) => {
    const preset = THEME_PRESETS.find((item) => item.preset === presetId);
    if (!preset) return;
    if (presetId === 'light' || presetId === 'dark') {
      onBuiltIn(preset.mode);
      return;
    }
    onChange(cloneTheme(preset));
  };

  const setColor = (key: ColorKey, value: string) => {
    onChange(themeWithChange(base, { colors: { [key]: value } }));
  };

  const setType = (
    change: Partial<ThemeSettings['typography']>,
  ) => {
    onChange(themeWithChange(base, { typography: change }));
  };

  return (
    <div
      className="theme-panel is-embedded"
      role="region"
      aria-label="Theme"
      data-theme-panel="true"
      data-theme-panel-embedded="true"
    >

      <div className="theme-panel-scroll">
        <section className="theme-section">
          <div className="theme-section-label">Presets</div>
          <div className="theme-preset-row" role="group" aria-label="Theme presets">
            {THEME_PRESETS.map((preset) => (
              <button
                key={preset.preset}
                type="button"
                className={`theme-preset${activeId === preset.preset ? ' is-active' : ''}`}
                aria-pressed={activeId === preset.preset}
                data-theme-preset={preset.preset}
                onClick={() => pickPreset(preset.preset)}
                title={`Use the ${PRESET_LABELS[preset.preset]} theme. ${PRESET_NOTES[preset.preset] ?? ''}`}
              >
                <span className="theme-preset-swatch" aria-hidden="true">
                  <span style={{ background: preset.colors.background }} />
                  <span style={{ background: preset.colors.canvas }} />
                  <span style={{ background: preset.colors.card }} />
                  <span style={{ background: preset.colors.accent }} />
                  <span style={{ background: preset.colors.internal }} />
                  <span style={{ background: preset.colors.external }} />
                </span>
                <span>{PRESET_LABELS[preset.preset]}</span>
              </button>
            ))}
          </div>
          <p className="theme-preset-note" data-theme-preset-note="true">
            {activeNote}
          </p>
          <p className="theme-hint">
            Each preset sets colours, fonts and weights. Editing any value makes a custom theme. It is saved in this browser.
          </p>
        </section>

        {issues.length > 0 ? (
          <div className="theme-contrast-warning" role="status" data-theme-contrast-warning="true">
            <div className="theme-contrast-text">
              <strong>Low contrast</strong>
              <span>
                {issues[0].label} ({issues[0].ratio.toFixed(1)}:1).
                {issues.length > 1 ? ` ${issues.length - 1} more.` : ''}
              </span>
            </div>
            <button
              type="button"
              className="theme-fix-btn"
              data-theme-fix-contrast="true"
              onClick={() => onChange(fixContrast(base))}
              title="Adjust the failing text and link colours to readable values"
            >
              Fix contrast
            </button>
          </div>
        ) : null}

        <section className="theme-section theme-preview-section">
          <div className="theme-section-label">Live preview</div>
          <div className="theme-preview" aria-hidden="true">
            <div className="theme-preview-card">
              <div className="theme-preview-head">
                <span className="theme-preview-dot" />
                <span className="theme-preview-title">Page title</span>
                <span className="theme-preview-pill">3 links</span>
              </div>
              <div className="theme-preview-body">
                <span className="theme-preview-line is-strong" />
                <span className="theme-preview-line" />
                <span className="theme-preview-line is-short" />
                <div className="theme-preview-links">
                  <span className="theme-preview-link is-internal">Internal link</span>
                  <span className="theme-preview-link is-external">Cross-site link</span>
                </div>
              </div>
            </div>
            <div className="theme-preview-actions">
              <span className="theme-preview-btn">Map page</span>
              <span className="theme-preview-muted">Muted note</span>
              <span className="theme-preview-edge" title="Presentation edge" />
            </div>
          </div>
        </section>

        <section className="theme-section">
          <div className="theme-section-label">Fonts, weights and sizes</div>
          <div className="theme-type-grid">
            <label className="theme-field">
              <span>Text font</span>
              <select
                value={typography.font}
                data-theme-font="true"
                onChange={(event) => setType({ font: event.target.value as FontId })}
              >
                {FONT_OPTIONS.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="theme-field">
              <span>Heading font</span>
              <select
                value={typography.headingFont}
                data-theme-heading-font="true"
                onChange={(event) => setType({ headingFont: event.target.value as FontId })}
              >
                {FONT_OPTIONS.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="theme-field">
              <span>
                Text weight <em>{typography.bodyWeight}</em>
              </span>
              <input
                type="range"
                min={300}
                max={700}
                step={50}
                value={typography.bodyWeight}
                data-theme-body-weight="true"
                onChange={(event) => setType({ bodyWeight: Number(event.target.value) })}
              />
            </label>
            <label className="theme-field">
              <span>
                Heading weight <em>{typography.titleWeight}</em>
              </span>
              <input
                type="range"
                min={400}
                max={800}
                step={50}
                value={typography.titleWeight}
                data-theme-title-weight="true"
                onChange={(event) => setType({ titleWeight: Number(event.target.value) })}
              />
            </label>
            <label className="theme-field">
              <span>
                Text size <em>{typography.baseSize} px</em>
              </span>
              <input
                type="range"
                min={11}
                max={18}
                step={1}
                value={typography.baseSize}
                data-theme-base-size="true"
                onChange={(event) => setType({ baseSize: Number(event.target.value) })}
              />
            </label>
            <label className="theme-field">
              <span>
                Heading size <em>{typography.titleSize} px</em>
              </span>
              <input
                type="range"
                min={12}
                max={24}
                step={1}
                value={typography.titleSize}
                data-theme-title-size="true"
                onChange={(event) => setType({ titleSize: Number(event.target.value) })}
              />
            </label>
          </div>
          <label className="theme-field theme-shadow-strength">
            <span>
              Shadow strength <em>{base.shadowStrength}%</em>
            </span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={base.shadowStrength}
              data-theme-shadow-strength="true"
              onChange={(event) =>
                onChange(
                  themeWithChange(base, { shadowStrength: Number(event.target.value) }),
                )
              }
            />
          </label>
        </section>

        {COLOR_GROUPS.map((group) => (
          <section className="theme-section" key={group}>
            <div className="theme-section-label">{group}</div>
            <div className="theme-color-grid">
              {COLOR_CONTROLS.filter((control) => control.group === group).map((control) => (
                <label className="theme-color-field" key={control.key}>
                  <input
                    type="color"
                    value={colors[control.key]}
                    data-theme-color={control.key}
                    aria-label={control.label}
                    onChange={(event) => setColor(control.key, event.target.value)}
                  />
                  <span className="theme-color-name">{control.label}</span>
                </label>
              ))}
            </div>
          </section>
        ))}

        <div className="theme-panel-foot">
          {settings ? (
            <button
              type="button"
              className="theme-reset-btn"
              onClick={() => onBuiltIn(theme)}
              title={`Switch back to the built-in ${PRESET_LABELS[theme]} theme`}
            >
              Use built-in {PRESET_LABELS[theme]}
            </button>
          ) : (
            <span className="theme-panel-saved">
              <Icon name="check" size={12} /> Saved in this browser
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
