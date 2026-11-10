#!/usr/bin/env node
// Postgres through the Docker Sandbox's HTTP proxy (dev/ops helper).
//
// Inside the sandbox there is no direct DNS or outbound TCP: everything leaves
// through the CONNECT proxy in HTTPS_PROXY, and psql/pg_dump can't speak HTTP
// proxies. This listens on 127.0.0.1:<localPort> and opens one CONNECT tunnel
// per client connection. TLS stays end to end (the proxy only relays bytes), so
// connect with the REAL host name plus hostaddr, e.g. PGHOSTADDR=127.0.0.1
// PGPORT=<localPort> psql "postgresql://…@ep-x.neon.tech/db?sslmode=require":
// libpq uses the host name for SNI (Neon routes on it) and the address for the
// socket.
//
//   node scripts/dev/pg-proxy-tunnel.mjs <db-host> [localPort=54331] [remotePort=5432]
import net from "node:net";

const [host, localPort = "54331", remotePort = "5432"] = process.argv.slice(2);
const proxyRaw = process.env.HTTPS_PROXY || process.env.https_proxy || "";
if (!host || !proxyRaw) {
  console.error("usage: HTTPS_PROXY=… pg-proxy-tunnel.mjs <db-host> [localPort] [remotePort]");
  process.exit(2);
}
const proxy = new URL(proxyRaw);

const server = net.createServer((client) => {
  const upstream = net.connect(Number(proxy.port || 3128), proxy.hostname, () => {
    upstream.write(`CONNECT ${host}:${remotePort} HTTP/1.1\r\nHost: ${host}:${remotePort}\r\n\r\n`);
  });
  let head = Buffer.alloc(0);
  const onHead = (chunk) => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    upstream.off("data", onHead);
    const status = head.subarray(0, end).toString().split("\r\n")[0];
    if (!/^HTTP\/1\.[01] 200/.test(status)) {
      console.error(`proxy refused ${host}:${remotePort}: ${status}`);
      client.destroy();
      upstream.destroy();
      return;
    }
    const rest = head.subarray(end + 4);
    if (rest.length) client.write(rest);
    // The client's first bytes stay buffered (paused stream) until this pipe.
    client.pipe(upstream);
    upstream.pipe(client);
  };
  upstream.on("data", onHead);
  upstream.on("error", (e) => {
    console.error(`tunnel: ${e.message}`);
    client.destroy();
  });
  client.on("error", () => upstream.destroy());
});

server.listen(Number(localPort), "127.0.0.1", () => {
  console.log(`pg tunnel ready: 127.0.0.1:${localPort} -> ${host}:${remotePort} via ${proxy.host}`);
});
