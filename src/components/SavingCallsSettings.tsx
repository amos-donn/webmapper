import { formatNumber } from '../../shared/url';
import { DAILY_CALL_LIMIT, useCallCounts } from '../lib/callCounter';
import type { AppSettings } from '../lib/settings';

interface SavingCallsSettingsProps {
  settings: AppSettings;
  onSettingsChange: (patch: Partial<AppSettings>) => void;
  /** Interact: Scripts off and Iframes off need a reload or Repack on the current page. */
  showRepackNote?: boolean;
}

/** The Saving API calls group from Settings, shared by Map and Interact. */
export function SavingCallsSettings({
  settings,
  onSettingsChange,
  showRepackNote = false,
}: SavingCallsSettingsProps) {
  const callState = useCallCounts();
  const dailyPercent = Math.max(0, Math.min(100, (callState.dailyCalls / DAILY_CALL_LIMIT) * 100));
  return (
    <div className="settings-calls" data-settings-calls="true">
      <div className="tool-title">Saving API calls</div>
      {showRepackNote ? (
        <p className="setting-hint saving-calls-repack" data-saving-calls-repack="true">
          Scripts off and Iframes off apply after the next load or Repack. Nothing is fetched
          again automatically.
        </p>
      ) : null}
      <div className="setting-field">
        <label className="setting-row">
          <span className="setting-label">Light mode</span>
          <input
            type="checkbox"
            className="setting-input"
            checked={settings.lightMode}
            onChange={(event) => {
              const on = event.target.checked;
              onSettingsChange({
                lightMode: on,
                iframesOff: on,
                externalFilesOff: on,
                scriptsOff: on,
              });
            }}
            data-setting="lightMode"
          />
          <span className="setting-switch" aria-hidden="true">
            <span className="setting-knob" />
          </span>
        </label>
        <p className="setting-hint">
          One master switch. Turns Iframes off, External files off and Scripts off on together.
        </p>
      </div>

      <div className="setting-field">
        <label className="setting-row">
          <span className="setting-label">Iframes off</span>
          <input
            type="checkbox"
            className="setting-input"
            checked={settings.iframesOff}
            onChange={(event) => {
              const next = event.target.checked;
              onSettingsChange({
                iframesOff: next,
                ...(settings.lightMode ? { lightMode: false } : {}),
              });
            }}
            data-setting="iframesOff"
          />
          <span className="setting-switch" aria-hidden="true">
            <span className="setting-knob" />
          </span>
        </label>
        <p className="setting-hint">
          Skip embedded frames and the files they need. A plain placeholder shows where the frame
          was.
        </p>
      </div>

      <div className="setting-field">
        <label className="setting-row">
          <span className="setting-label">External files off</span>
          <input
            type="checkbox"
            className="setting-input"
            checked={settings.externalFilesOff}
            onChange={(event) => {
              const next = event.target.checked;
              onSettingsChange({
                externalFilesOff: next,
                ...(settings.lightMode ? { lightMode: false } : {}),
              });
            }}
            data-setting="externalFilesOff"
          />
          <span className="setting-switch" aria-hidden="true">
            <span className="setting-knob" />
          </span>
        </label>
        <p className="setting-hint">
          Load only CSS, JS, fonts and images from the page&rsquo;s own domain. Skip files from
          other domains.
        </p>
      </div>

      <div className="setting-field">
        <label className="setting-row">
          <span className="setting-label">Scripts off</span>
          <input
            type="checkbox"
            className="setting-input"
            checked={settings.scriptsOff}
            onChange={(event) => {
              const next = event.target.checked;
              onSettingsChange({
                scriptsOff: next,
                ...(settings.lightMode ? { lightMode: false } : {}),
              });
            }}
            data-setting="scriptsOff"
          />
          <span className="setting-switch" aria-hidden="true">
            <span className="setting-knob" />
          </span>
        </label>
        <p className="setting-hint">
          Show pages as a reader view from the HTML and the site&rsquo;s own styles. Skip live API
          calls, WebSockets and script chunks.
        </p>
      </div>

      <div className="setting-field">
        <label className="setting-row">
          <span className="setting-label">Offline</span>
          <input
            type="checkbox"
            className="setting-input"
            checked={settings.offline}
            onChange={(event) => onSettingsChange({ offline: event.target.checked })}
            data-setting="offline"
          />
          <span className="setting-switch" aria-hidden="true">
            <span className="setting-knob" />
          </span>
        </label>
        <p className="setting-hint">
          Make zero Worker API calls. Only pages already saved in this browser open. Anything else
          shows a card that says it is not saved.
        </p>
      </div>

      <div className="calls-box" data-calls-box="true">
        <div className="calls-row">
          <span className="setting-label">This session</span>
          <span className="calls-value" data-session-calls={callState.sessionCalls}>
            {formatNumber(callState.sessionCalls)} {callState.sessionCalls === 1 ? 'call' : 'calls'}{' '}
            used
          </span>
        </div>
        <div className="calls-daily" data-daily-calls={callState.dailyCalls}>
          <div className="calls-daily-head">
            <span>Rough Webmapper calls today</span>
            <span className="calls-daily-value">
              {formatNumber(callState.dailyCalls)} / {formatNumber(DAILY_CALL_LIMIT)}
            </span>
          </div>
          <div
            className="calls-daily-track"
            role="img"
            aria-label={`Rough estimate: ${formatNumber(callState.dailyCalls)} of ${formatNumber(DAILY_CALL_LIMIT)} Webmapper calls today`}
          >
            <span
              className="calls-daily-fill"
              style={{ width: callState.dailyCalls > 0 ? `max(2px, ${dailyPercent}%)` : '0%' }}
            />
          </div>
          <p className="setting-hint">
            Rough estimate only, counted in this browser. Webmapper cannot read Cloudflare&rsquo;s
            real remaining quota. The 100,000 daily limit is shared by all of amos-donn&rsquo;s
            Workers. Resets at 00:00 UTC (19:00 ET).
          </p>
        </div>
      </div>
    </div>
  );
}
