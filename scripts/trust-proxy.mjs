// Preload (`node --import ./scripts/trust-proxy.mjs`) for react-router-serve behind a
// TLS-terminating proxy (Caddy, Cloud Run, a CDN).
//
// react-router-serve's Express app never trusts its proxy, so request.url comes out
// `http://` while the browser's Origin header is `https://`. React Router's CSRF
// check (throwIfPotentialCSRFAttack, React Router 8) then rejects EVERY form POST
// with a 400, and absolute URLs built from request.url (email links, payment
// return URLs) say http.
//
// This turns on Express's "trust proxy" for that app, so req.protocol follows
// X-Forwarded-Proto. The hop count is TRUSTED_PROXY_HOPS with the same rules as
// clientIp() in app/lib/rate-limit.server.ts: default 1 (one edge proxy), never
// below 1. Only the production server (`npm start`, the Docker CMD) loads this;
// `npm run dev` is untouched.
import { createRequire } from "node:module";

const n = Number(process.env.TRUSTED_PROXY_HOPS);
const hops = Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;

// react-router-serve may ship its own Express (nested under its package) rather
// than the top-level one: resolve "express" FROM react-router-serve so we patch the
// copy it actually uses. The CommonJS module cache makes it the same prototype.
const requireFromServe = createRequire(
  new URL("../node_modules/@react-router/serve/dist/cli.js", import.meta.url),
);
const express = requireFromServe("express");
const init = express.application.init;
// express() copies the prototype onto each new app and then calls app.init(),
// whose defaultConfiguration() sets "trust proxy" to false; override after it.
express.application.init = function initTrustingProxy(...args) {
  const result = init.apply(this, args);
  this.set("trust proxy", hops);
  return result;
};
