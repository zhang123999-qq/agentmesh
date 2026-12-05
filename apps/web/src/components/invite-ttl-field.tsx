import {
  INVITE_TTL_DEFAULT_HOURS,
  INVITE_TTL_MAX_HOURS,
  INVITE_TTL_MIN_HOURS,
  INVITE_TTL_PRESETS,
  INVITE_TTL_STEP_HOURS,
} from '../lib/invite-ttl';

interface InviteTtlFieldProps {
  value: number;
  onChange: (hours: number) => void;
  disabled?: boolean;
}

/**
 * Whole-hour TTL input. `min` must stay an integer with `step=1`: a fractional
 * `min` (e.g. 0.02) makes the native number input reject 24 as "not a valid
 * value" because HTML counts steps from `min`.
 */
export function InviteTtlField({ value, onChange, disabled = false }: InviteTtlFieldProps) {
  return (
    <div className="form-group" style={{ flex: 1 }}>
      <label
        htmlFor="invite-ttl-hours"
        style={{ display: 'block', marginBottom: 4, fontSize: 12, fontWeight: 500 }}
      >
        有效期（小时）
      </label>
      <input
        id="invite-ttl-hours"
        type="number"
        min={INVITE_TTL_MIN_HOURS}
        max={INVITE_TTL_MAX_HOURS}
        step={INVITE_TTL_STEP_HOURS}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value) || INVITE_TTL_DEFAULT_HOURS)}
        style={{ width: '100%', padding: '8px 12px', fontSize: 14 }}
      />
      <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
        {INVITE_TTL_PRESETS.map((preset) => (
          <button
            key={preset.hours}
            type="button"
            className="btn btn-ghost"
            style={{ fontSize: 11, padding: '2px 8px' }}
            aria-pressed={value === preset.hours}
            disabled={disabled}
            onClick={() => onChange(preset.hours)}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <p style={{ marginTop: 4, fontSize: 11, color: 'var(--fg-muted)' }}>
        1–720 的整数小时；7 天 = 168 小时。
      </p>
    </div>
  );
}
