// OpenTelemetry bootstrap — DORMANT BY DEFAULT.
//
// Preloaded before the server via `node --import ./instrument.mjs ...` in the
// production `start` script. It does nothing unless an OTLP endpoint is set, so
// it costs nothing until you point it at a backend (Grafana Cloud, Honeycomb, a
// self-hosted Collector, …). The SDK is dynamically imported only when active,
// so a dormant deploy never even loads the OTEL packages.
//
// Turn it on by setting (in .env or the environment):
//   OTEL_EXPORTER_OTLP_ENDPOINT=https://your-backend:4318   # OTLP/HTTP endpoint
//   OTEL_SERVICE_NAME=<siteConfig.slug>                     # name shown in traces
//
// Auto-instruments incoming HTTP and outgoing fetch (object storage, the email
// provider, and any third-party HTTP API all go over fetch/undici), so a
// slow/failed dependency call shows up as a span with no app code changes. The
// logger (app/lib/logger.server.ts) attaches warn/error events to the active
// span automatically.
const endpoint =
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;

if (endpoint) {
  const [{ NodeSDK }, { OTLPTraceExporter }, { HttpInstrumentation }, { UndiciInstrumentation }] =
    await Promise.all([
      import("@opentelemetry/sdk-node"),
      import("@opentelemetry/exporter-trace-otlp-http"),
      import("@opentelemetry/instrumentation-http"),
      import("@opentelemetry/instrumentation-undici"),
    ]);

  // service.name comes from OTEL_SERVICE_NAME (read automatically by the SDK).
  const sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [new HttpInstrumentation(), new UndiciInstrumentation()],
  });
  sdk.start();

  // Let the app finish first (a worker pass, open streams): it registers its
  // shutdown under this symbol (app/lib/shutdown.server.ts, if it has one).
  // Then flush spans and exit.
  const shutdown = async () => {
    const appShutdown = globalThis[Symbol.for("app.shutdown")];
    if (typeof appShutdown === "function") await Promise.resolve(appShutdown()).catch(() => {});
    await sdk.shutdown().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
