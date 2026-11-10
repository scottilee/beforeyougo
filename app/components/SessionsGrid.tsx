// AG Grid (Community) tables for the merchant dashboard. Client-only: the grid
// touches the DOM, so the parent renders it after mount.
import { useMemo } from "react";
import { AgGridReact } from "ag-grid-react";
import {
  AllCommunityModule,
  ModuleRegistry,
  colorSchemeDark,
  themeQuartz,
  type ColDef,
  type ValueFormatterParams,
} from "ag-grid-community";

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

export function SessionsGrid({
  rows,
  onOpen,
}: {
  rows: SessionGridRow[];
  onOpen: (id: string) => void;
}) {
  const theme = useGridTheme();
  const cols = useMemo<ColDef<SessionGridRow>[]>(
    () => [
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
        valueFormatter: (p) => (p.value === "premium" ? "Premium" : "Basic"),
      },
      {
        field: "kind",
        headerName: "Trigger",
        width: 110,
        valueFormatter: (p) => (p.value === "recovery" ? "Failed payment" : "Cancel"),
      },
      {
        field: "reason",
        headerName: "Reason",
        width: 150,
        valueFormatter: (p) => (p.value ? String(p.value).replaceAll("_", " ") : "—"),
      },
      {
        field: "remedy",
        headerName: "Remedy",
        width: 150,
        valueFormatter: (p) => (p.value ? String(p.value).replaceAll("_", " ") : "—"),
      },
      { field: "status", headerName: "Outcome", width: 120 },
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
        cellClass: (p) =>
          Number(p.value) > 0 ? "font-semibold text-emerald-700 dark:text-emerald-300" : "",
      },
      {
        field: "offer_eligible",
        headerName: "Offer allowed",
        width: 120,
        valueFormatter: (p) => (p.value ? "yes" : "no"),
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
  return (
    <div style={{ height: 460 }}>
      <AgGridReact<SessionGridRow>
        theme={theme}
        rowData={rows}
        columnDefs={cols}
        defaultColDef={{ sortable: true, filter: true, resizable: true }}
        animateRows
        tooltipShowDelay={300}
        onRowClicked={(e) => e.data && onOpen(e.data.id)}
        rowStyle={{ cursor: "pointer" }}
      />
    </div>
  );
}

export function WebhooksGrid({ rows }: { rows: WebhookGridRow[] }) {
  const theme = useGridTheme();
  const cols = useMemo<ColDef<WebhookGridRow>[]>(
    () => [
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
      },
      {
        field: "simulated",
        headerName: "Simulated",
        width: 110,
        valueFormatter: (p) => (p.value ? "yes" : ""),
      },
      { field: "resource_id", headerName: "Subscription", width: 170 },
      { field: "note", headerName: "Note", flex: 1, minWidth: 200 },
    ],
    [],
  );
  return (
    <div style={{ height: 300 }}>
      <AgGridReact<WebhookGridRow>
        theme={theme}
        rowData={rows}
        columnDefs={cols}
        defaultColDef={{ sortable: true, filter: true, resizable: true }}
      />
    </div>
  );
}
