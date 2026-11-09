import { describe, expect, it, vi } from "vitest";

// The loader only reads the request URL's query params, but it also calls
// redirectIfLoggedIn → Better Auth's getSession, which since 1.7.x validates the
// database schema on first use even for a cookie-less request. The default suite
// must stay Docker-free (DB-backed flows live behind `npm run test:db`), so the
// guard is stubbed to "not logged in" here.
vi.mock("~/auth/auth", () => ({ redirectIfLoggedIn: async () => null }));

import { loader } from "./route";

type LoaderArgs = Parameters<typeof loader>[0];
const noticeFor = async (url: string) => {
  const result = await loader({ request: new Request(url) } as LoaderArgs);
  return (result as { data: { notice: { kind: string; text: string } | null } }).data.notice;
};

describe("/login loader — verify-email outcome banner", () => {
  it("shows a success notice for ?verified=1", async () => {
    const notice = await noticeFor("http://x/login?verified=1");
    expect(notice?.kind).toBe("success");
    expect(notice?.text).toMatch(/verified/i);
  });

  it("shows an expired-link error for ?error=token_expired", async () => {
    const notice = await noticeFor("http://x/login?verified=1&error=token_expired");
    expect(notice?.kind).toBe("error");
    expect(notice?.text).toMatch(/expired/i);
  });

  it("shows a generic invalid-link error for other error codes", async () => {
    const notice = await noticeFor("http://x/login?error=invalid_token");
    expect(notice?.kind).toBe("error");
    expect(notice?.text).toMatch(/invalid/i);
  });

  it("shows no notice for a plain visit", async () => {
    const notice = await noticeFor("http://x/login");
    expect(notice).toBeNull();
  });
});
