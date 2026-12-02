/** Problem labels as a comma-separated list, previewed as squares. */

export function labelsFrom(s: string): string[] {
  return s
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

export function ProblemLabels({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const labels = labelsFrom(value);
  const setCount = (n: number) => onChange(Array.from({ length: n }, (_, i) => String(i + 1)).join(', '));
  return (
    <div className="field">
      <label className="label" htmlFor="problem-labels">
        Problems
      </label>
      <div className="row">
        <input
          id="problem-labels"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-describedby="problem-labels-hint"
          style={{ flex: 1 }}
        />
        <label className="row compact">
          <span className="muted">or</span>
          <input
            type="number"
            min={0}
            max={100}
            aria-label="Number of problems"
            style={{ width: 72 }}
            value={labels.length}
            onChange={(e) => setCount(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
          />
        </label>
      </div>
      <span className="hint" id="problem-labels-hint">
        Labels separated by commas, such as 1, 2, 3a, 3b.
      </span>
      <div className="squares" aria-hidden="true">
        {labels.map((l, i) => (
          <span key={i} className="square">
            {l}
          </span>
        ))}
      </div>
    </div>
  );
}
