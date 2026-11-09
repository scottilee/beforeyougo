import { describe, expect, it } from "vitest";

import { parseEnvFile } from "./env-file.mjs";

describe("parseEnvFile", () => {
  it("drops inline notes the way node --env-file does", () => {
    const env = parseEnvFile(
      [
        "# a comment",
        "",
        "NOTIFY_TRANSPORT=console  # REQUIRED for prod: maileroo",
        "BETTER_AUTH_SECRET=  # REQUIRED for prod: `openssl rand -base64 32`",
        "PG_PORT=5441",
        "export LOG_LEVEL=debug",
      ].join("\n"),
    );
    expect(env).toEqual({
      NOTIFY_TRANSPORT: "console",
      BETTER_AUTH_SECRET: "",
      PG_PORT: "5441",
      LOG_LEVEL: "debug",
    });
  });

  it("keeps quoted values verbatim, # included", () => {
    const env = parseEnvFile(
      ['A="x # not a comment"', "B='y#z'", 'C="line1\\nline2"', "D=`q`"].join("\n"),
    );
    expect(env).toEqual({ A: "x # not a comment", B: "y#z", C: "line1\nline2", D: "q" });
  });

  it("keeps URLs and = signs inside unquoted values", () => {
    expect(parseEnvFile("DATABASE_URL=postgres://u:p@127.0.0.1:5432/db?x=1")).toEqual({
      DATABASE_URL: "postgres://u:p@127.0.0.1:5432/db?x=1",
    });
  });
});
