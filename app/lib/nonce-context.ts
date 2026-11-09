import { createContext } from "react";

// Per-request Content-Security-Policy nonce. entry.server.tsx generates one per
// request and provides it here; root.tsx reads it to stamp its inline <script>
// tags (theme bootstrap, window.__ENV) so the strict script-src admits them.
//
// Empty on the client: the nonce is server-only and React does not re-emit it
// during hydration, so a mismatch cannot occur. Lives outside *.server.ts
// because root.tsx is part of the client bundle.
export const NonceContext = createContext<string>("");
