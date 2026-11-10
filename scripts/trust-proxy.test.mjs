// @vitest-environment node
// The preload must patch the Express copy react-router-serve actually uses, so a
// TLS-terminating proxy's X-Forwarded-Proto reaches request.url (React Router's
// CSRF check compares that URL with the browser's https Origin header).
import http from "node:http";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import "./trust-proxy.mjs";

const requireFromServe = createRequire(
  new URL("../node_modules/@react-router/serve/dist/cli.js", import.meta.url),
);
const express = requireFromServe("express");

function get(port, headers) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: "/", headers }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve(body));
      })
      .on("error", reject);
  });
}

describe("trust-proxy preload", () => {
  it("makes react-router-serve's Express trust one proxy hop by default", async () => {
    const app = express();
    expect(app.get("trust proxy")).toBe(1);

    app.get("/", (req, res) => res.send(req.protocol));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address();
    try {
      expect(await get(port, { "X-Forwarded-Proto": "https" })).toBe("https");
      expect(await get(port, {})).toBe("http");
    } finally {
      server.close();
    }
  });
});
