// AG Grid (Community) tables for the merchant dashboard. Client-only: the grid
// touches the DOM, so the parent renders it after mount (with a server-rendered
// table as the stand-in). Features used: quick filter, CSV export, pinned
// totals row, row class rules, tooltips, custom cell renderers, theming API.
import { useCallback, useMemo, useRef, useState } from "react";
import { AgGridReact, type CustomCellRendererProps } from "ag-grid-react";
import {
  AllCommunityModule,
  ModuleRegistry,
  colorSchemeDark,
  themeQuartz,
  type ColDef,
  type ValueFormatterParams,
} from "ag-grid-community";
import { Download, Search, Send } from "lucide-react";

import { Button } from "~/components/ui/button";
import { useTheme } from "~/components/theme-provider";

ModuleRegistry.registerModules([AllCommunityModule]);

const money = (p: ValueFormatterParams) =>
  p.value === null || p.value === undefined || p.value === ""
    ? ""
    : `$${Number(p.value).toFixed(2)}`;
const when = (p: ValueFormatterParams) =>
  p.value
    ? new Date(p.value).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "";
const day = (p: ValueFormatterParams) =>
  p.value
    ? new Date(p.value).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : "";
const words = (p: ValueFormatterParams) => (p.value ? String(p.value).replaceAll("_", " ") : "—");

export interface SessionGridRow {
  id: string;
  started_at: string;
  kind: string;
  status: string;
  subscriber: string;
  plan_key: string;
  reason: string | null;
  remedy: string | null;
  revenue_kept: string | null;
  offer_cost: string | null;
  net_saved: string | null;
  offer_eligible: boolean;
  blockers: string[];
  simulated: boolean;
  turns: number;
}

export interface WebhookGridRow {
  id: string;
  received_at: string;
  event_type: string;
  verified: boolean;
  simulated: boolean;
  resource_id: string | null;
  note: string | null;
}

export interface WinbackGridRow {
  id: string;
  subscriber: string;
  email: string;
  kind: string;
  reason: string | null;
  offer: { pct: number; cycles: number } | null;
  due_at: string;
  status: string;
  sent_at: string | null;
}

export interface OutboxGridRow {
  id: string;
  created_at: string;
  subject: string;
  to_email: string;
  type: string;
}

// Kettle & Crumb grid theme: Outfit, teal accent, 12px radius, hairline borders.
const base = themeQuartz.withParams({
  fontFamily: "Outfit, system-ui, sans-serif",
  accentColor: "#0F6E78",
  borderRadius: 12,
  wrapperBorderRadius: 18,
  headerFontWeight: 500,
  rowHeight: 44,
  headerHeight: 44,
});

function useGridTheme() {
  const { theme } = useTheme();
  const dark =
    theme === "dark" ||
    (theme === "system" &&
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  return useMemo(
    () =>
      dark
        ? base
            .withPart(colorSchemeDark)
            .withParams({ backgroundColor: "#12264A", borderColor: "#2C4673" })
        : base.withParams({
            backgroundColor: "#FFFFFF",
            borderColor: "#E1E7EF",
            foregroundColor: "#12264A",
          }),
    [dark],
  );
}

const defaultColDef: ColDef = { sortable: true, filter: true, resizable: true };

/** Quick filter + CSV export, shared by every grid. */
function Toolbar({
  onFilter,
  onExport,
  placeholder,
}: {
  onFilter: (text: string) => void;
  onExport: () => void;
  placeholder: string;
}) {
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
      <label className="relative flex-1 min-w-[220px] max-w-md">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <input
          type="search"
          placeholder={placeholder}
          onChange={(e) => onFilter(e.target.value)}
          className="h-10 w-full rounded-xl border border-input bg-card pl-9 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
          aria-label="Filter rows"
        />
      </label>
      <Button type="button" variant="outline-soft" size="sm" onClick={onExport}>
        <Download /> Export CSV
      </Button>
    </div>
  );
}

export function SessionsGrid({
  rows,
  onOpen,
}: {
  rows: SessionGridRow[];
  onOpen: (id: string) => void;
}) {
  const theme = useGridTheme();
  const gridRef = useRef<AgGridReact<SessionGridRow>>(null);
  const [quick, setQuick] = useState("");
  const cols = useMemo<ColDef<SessionGridRow>[]>(
    (): ColDef<SessionGridRow>[] => [
      {
        field: "started_at",
        headerName: "Started",
        valueFormatter: when,
        sort: "desc",
        width: 150,
      },
      { field: "subscriber", headerName: "Subscriber", flex: 1, minWidth: 130 },
      {
        field: "plan_key",
        headerName: "Plan",
        width: 100,
        valueFormatter: (p) =>
          p.value === "premium" ? "Premium" : p.value === "basic" ? "Basic" : "",
      },
      {
        field: "kind",
        headerName: "Trigger",
        width: 120,
        valueFormatter: (p) =>
          p.value === "recovery" ? "Failed payment" : p.value === "cancel" ? "Cancel" : "",
      },
      { field: "reason", headerName: "Reason", width: 150, valueFormatter: words },
      { field: "remedy", headerName: "Remedy", width: 160, valueFormatter: words },
      {
        field: "status",
        headerName: "Outcome",
        width: 120,
        cellClassRules: {
          "text-muted-foreground italic": (p) => p.value === "abandoned",
          "font-medium": (p) => p.value === "completed",
        },
      },
      {
        field: "revenue_kept",
        headerName: "Kept",
        width: 100,
        valueFormatter: money,
        type: "rightAligned",
      },
      {
        field: "offer_cost",
        headerName: "Offer cost",
        width: 110,
        valueFormatter: money,
        type: "rightAligned",
      },
      {
        field: "net_saved",
        headerName: "Net saved",
        width: 110,
        valueFormatter: money,
        type: "rightAligned",
        cellClassRules: {
          "font-semibold text-emerald-700 dark:text-emerald-300": (p) => Number(p.value) > 0,
          "font-semibold text-destructive": (p) => Number(p.value) < 0,
        },
      },
      {
        field: "offer_eligible",
        headerName: "Offer allowed",
        width: 120,
        valueFormatter: (p) => (p.value === true ? "yes" : p.value === false ? "no" : ""),
        tooltipValueGetter: (p) =>
          p.data?.blockers?.length ? p.data.blockers.join("; ") : "eligible",
      },
      { field: "turns", headerName: "Turns", width: 90, type: "rightAligned" },
      {
        field: "simulated",
        headerName: "Simulated",
        width: 110,
        valueFormatter: (p) => (p.value ? "yes" : ""),
      },
    ],
    [],
  );
  // Pinned totals: real completed sessions only, so the row matches the tiles.
  const totals = useMemo(() => {
    const real = rows.filter((r) => !r.simulated && r.status === "completed");
    const sum = (k: "revenue_kept" | "offer_cost" | "net_saved") =>
      real.reduce((s, r) => s + Number(r[k] ?? 0), 0).toFixed(2);
    return [
      {
        id: "totals",
        subscriber: `Totals (${real.length} completed)`,
        revenue_kept: sum("revenue_kept"),
        offer_cost: sum("offer_cost"),
        net_saved: sum("net_saved"),
      } as unknown as SessionGridRow,
    ];
  }, [rows]);
  const exportCsv = useCallback(
    () => gridRef.current?.api.exportDataAsCsv({ fileName: "retention-sessions.csv" }),
    [],
  );
  return (
    <div>
      <Toolbar
        onFilter={setQuick}
        onExport={exportCsv}
        placeholder="Filter by subscriber, reason, remedy…"
      />
      <div style={{ height: 460 }}>
        <AgGridReact<SessionGridRow>
          ref={gridRef}
          theme={theme}
          rowData={rows}
          columnDefs={cols}
          defaultColDef={defaultColDef}
          quickFilterText={quick}
          pinnedBottomRowData={totals}
          rowClassRules={{ "opacity-60": (p) => Boolean(p.data?.simulated) }}
          animateRows
          tooltipShowDelay={300}
          onRowClicked={(e) => e.data && e.data.id !== "totals" && onOpen(e.data.id)}
          rowStyle={{ cursor: "pointer" }}
        />
      </div>
    </div>
  );
}

export function WebhooksGrid({ rows }: { rows: WebhookGridRow[] }) {
  const theme = useGridTheme();
  const gridRef = useRef<AgGridReact<WebhookGridRow>>(null);
  const [quick, setQuick] = useState("");
  const cols = useMemo<ColDef<WebhookGridRow>[]>(
    (): ColDef<WebhookGridRow>[] => [
      {
        field: "received_at",
        headerName: "Received",
        valueFormatter: when,
        sort: "desc",
        width: 150,
      },
      { field: "event_type", headerName: "Event", flex: 1, minWidth: 260 },
      {
        field: "verified",
        headerName: "Signature",
        width: 120,
        valueFormatter: (p) => (p.value ? "verified" : "REJECTED"),
        cellClassRules: { "text-destructive font-semibold": (p) => p.value === false },
      },
      {
        field: "simulated",
        headerName: "Simulated",
        width: 110,
        valueFormatter: (p) => (p.value ? "yes" : ""),
      },
      { field: "resource_id", headerName: "Subscription", width: 170 },
      { field: "note", headerName: "Note", flex: 1, minWidth: 200, tooltipField: "note" },
    ],
    [],
  );
  return (
    <div>
      <Toolbar
        onFilter={setQuick}
        onExport={() => gridRef.current?.api.exportDataAsCsv({ fileName: "paypal-webhooks.csv" })}
        placeholder="Filter by event, subscription…"
      />
      <div style={{ height: 300 }}>
        <AgGridReact<WebhookGridRow>
          ref={gridRef}
          theme={theme}
          rowData={rows}
          columnDefs={cols}
          defaultColDef={defaultColDef}
          quickFilterText={quick}
          rowClassRules={{ "opacity-60": (p) => Boolean(p.data?.simulated) }}
          tooltipShowDelay={300}
        />
      </div>
    </div>
  );
}

function SendNowCell(props: CustomCellRendererProps<WinbackGridRow>) {
  const onSend = (props.context as { onSend?: (id: string) => void } | undefined)?.onSend;
  if (!props.data || props.data.status !== "scheduled" || !onSend) return null;
  return (
    <Button type="button" variant="outline-soft" size="sm" onClick={() => onSend(props.data!.id)}>
      <Send /> Send now
    </Button>
  );
}

export function WinbackGrid({
  rows,
  onSend,
}: {
  rows: WinbackGridRow[];
  onSend: (id: string) => void;
}) {
  const theme = useGridTheme();
  const cols = useMemo<ColDef<WinbackGridRow>[]>(
    (): ColDef<WinbackGridRow>[] => [
      { field: "subscriber", headerName: "Subscriber", flex: 1, minWidth: 140 },
      { field: "kind", headerName: "Reminder", width: 150, valueFormatter: words },
      { field: "reason", headerName: "Left because", width: 150, valueFormatter: words },
      {
        field: "offer",
        headerName: "Offer",
        width: 160,
        valueFormatter: (p) =>
          p.value
            ? `${Math.round(p.value.pct * 100)}% off ${p.value.cycles} cycle${p.value.cycles === 1 ? "" : "s"}`
            : "none",
      },
      { field: "due_at", headerName: "Due", width: 130, valueFormatter: day, sort: "asc" },
      {
        field: "status",
        headerName: "Status",
        width: 120,
        cellClassRules: {
          "font-medium text-emerald-700 dark:text-emerald-300": (p) => p.value === "redeemed",
        },
      },
      { field: "sent_at", headerName: "Sent", width: 130, valueFormatter: day },
      { headerName: "", width: 130, cellRenderer: SendNowCell, sortable: false, filter: false },
    ],
    [],
  );
  return (
    <div style={{ height: Math.min(360, 100 + rows.length * 44) }}>
      <AgGridReact<WinbackGridRow>
        theme={theme}
        rowData={rows}
        columnDefs={cols}
        defaultColDef={defaultColDef}
        context={{ onSend }}
      />
    </div>
  );
}

function MailLinkCell(props: CustomCellRendererProps<OutboxGridRow>) {
  if (!props.data) return null;
  return (
    <a
      href={`/merchant/mail/${props.data.id}`}
      target="_blank"
      rel="noreferrer"
      className="font-medium hover:text-brand"
    >
      {props.data.subject}
    </a>
  );
}

export function OutboxGrid({ rows }: { rows: OutboxGridRow[] }) {
  const theme = useGridTheme();
  const cols = useMemo<ColDef<OutboxGridRow>[]>(
    (): ColDef<OutboxGridRow>[] => [
      { field: "created_at", headerName: "Sent", valueFormatter: when, sort: "desc", width: 150 },
      {
        field: "subject",
        headerName: "Subject",
        flex: 1,
        minWidth: 260,
        cellRenderer: MailLinkCell,
      },
      { field: "to_email", headerName: "To", width: 220 },
    ],
    [],
  );
  return (
    <div style={{ height: Math.min(360, 100 + rows.length * 44) }}>
      <AgGridReact<OutboxGridRow>
        theme={theme}
        rowData={rows}
        columnDefs={cols}
        defaultColDef={defaultColDef}
      />
    </div>
  );
}
