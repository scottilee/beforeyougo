// Why people tried to leave, and what happened: one horizontal stacked bar per
// cancel reason, segments = outcome. Plain server-rendered SVG, no dependency.
//
// Follows the dataviz rules: three categorical series in fixed order with a
// legend AND direct total labels (identity is never color-alone), thin 12px
// marks, 2px surface gaps between segments, a 4px rounded data-end, muted axis
// ink, per-segment hover titles, and the sessions grid below as the table view.
// Series colors are validated for both surfaces (see app/tailwind.css --viz-*).

export interface ReasonRow {
  label: string;
  retained: number;
  cancelled: number;
  abandoned: number;
}

const SERIES = [
  { key: "retained", label: "Retained", fill: "var(--viz-1)" },
  { key: "cancelled", label: "Cancelled", fill: "var(--viz-2)" },
  { key: "abandoned", label: "Abandoned", fill: "var(--viz-3)" },
] as const;

const W = 640;
const LABEL_W = 180;
const ROW_H = 30;
const BAR_H = 12;
const GAP = 2;
const PAD_TOP = 8;

export function ReasonsChart({ rows }: { rows: ReasonRow[] }) {
  const data = rows.filter((r) => r.retained + r.cancelled + r.abandoned > 0);
  if (data.length === 0) {
    return <p className="text-sm text-muted-foreground">No sessions yet.</p>;
  }
  const max = Math.max(...data.map((r) => r.retained + r.cancelled + r.abandoned));
  const plotW = W - LABEL_W - 48;
  const scale = (n: number) => (n / max) * plotW;
  const height = PAD_TOP + data.length * ROW_H + 4;

  return (
    <figure className="m-0">
      <div className="mb-2 flex flex-wrap gap-4 text-xs text-muted-foreground">
        {SERIES.map((s) => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            <span
              className="inline-block size-2.5 rounded-sm"
              style={{ background: s.fill }}
              aria-hidden="true"
            />
            {s.label}
          </span>
        ))}
      </div>
      <svg
        viewBox={`0 0 ${W} ${height}`}
        width="100%"
        role="img"
        aria-label="Cancel attempts by reason and outcome"
        className="block w-full max-w-[720px]"
        style={{ fontFamily: "inherit" }}
      >
        {data.map((r, i) => {
          const y = PAD_TOP + i * ROW_H;
          const total = r.retained + r.cancelled + r.abandoned;
          let x = LABEL_W;
          const segs = SERIES.map((s) => {
            const v = r[s.key];
            const w = Math.max(0, scale(v) - (v > 0 ? GAP : 0));
            const seg = { ...s, v, x, w };
            x += v > 0 ? scale(v) : 0;
            return seg;
          }).filter((s) => s.v > 0);
          const last = segs[segs.length - 1];
          return (
            <g key={r.label}>
              <text
                x={LABEL_W - 12}
                y={y + BAR_H / 2 + 4}
                textAnchor="end"
                className="fill-foreground"
                style={{ fontSize: 13 }}
              >
                {r.label}
              </text>
              {/* baseline tick */}
              <line
                x1={LABEL_W}
                x2={LABEL_W}
                y1={y - 2}
                y2={y + BAR_H + 2}
                stroke="hsl(var(--border))"
              />
              {segs.map((s) =>
                s === last ? (
                  // Rounded data-end on the final segment only.
                  <path
                    key={s.key}
                    d={`M${s.x},${y} h${Math.max(0, s.w - 4)} a4,4 0 0 1 4,4 v${BAR_H - 8} a4,4 0 0 1 -4,4 h${-Math.max(0, s.w - 4)} z`}
                    fill={s.fill}
                  >
                    <title>{`${r.label} · ${s.label} · ${s.v}`}</title>
                  </path>
                ) : (
                  <rect key={s.key} x={s.x} y={y} width={s.w} height={BAR_H} fill={s.fill}>
                    <title>{`${r.label} · ${s.label} · ${s.v}`}</title>
                  </rect>
                ),
              )}
              <text
                x={LABEL_W + scale(total) + 8}
                y={y + BAR_H / 2 + 4}
                className="fill-muted-foreground"
                style={{ fontSize: 12 }}
              >
                {total}
              </text>
            </g>
          );
        })}
      </svg>
    </figure>
  );
}
