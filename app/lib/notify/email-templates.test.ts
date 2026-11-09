import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { changeEmailEmail, resetPasswordEmail, verifyEmail } from "./email-templates.server";
import { siteConfig } from "~/lib/site-config";

// Sample data for rendering. The URL stands in for a Better Auth link.
const URL = `${siteConfig.url}/reset?token=sample-token-abc123`;

// Render each template to a gitignored HTML file so the result can be eyeballed
// in a browser (open .email-preview/*.html). This is our "preview server"
// substitute — no react-email CLI dependency.
const PREVIEW_DIR = join(process.cwd(), ".email-preview");
function writePreview(name: string, html: string) {
  mkdirSync(PREVIEW_DIR, { recursive: true });
  writeFileSync(join(PREVIEW_DIR, `${name}.html`), html, "utf8");
}

describe("email templates", () => {
  it("reset password: branded, reachable, safe", async () => {
    const { subject, html, text } = await resetPasswordEmail({ url: URL });
    writePreview("reset-password", html);

    expect(subject).toBe("Reset your password");
    // Plain-text fallback kept verbatim (drift guard against the tuned copy).
    expect(text).toBe(`Reset your password using this link: ${URL}. This link expires in 1 hour.`);
    // Raw URL is present in the HTML so the link survives CSS/button stripping.
    expect(html).toContain(URL);
    expect(html).toContain(siteConfig.name);
    expect(html).toContain("expires in 1 hour");
    // Security: no dangerouslySetInnerHTML, ever.
    expect(html).not.toContain("dangerouslySetInnerHTML");
  });

  it("verify email: branded, reachable, safe", async () => {
    const { subject, html, text } = await verifyEmail({ url: URL });
    writePreview("verify-email", html);

    expect(subject).toBe("Verify your email");
    expect(text).toBe(`Verify your email using this link: ${URL}. This link expires in 1 hour.`);
    expect(html).toContain(URL);
    expect(html).toContain("expires in 1 hour");
    expect(html).not.toContain("dangerouslySetInnerHTML");
  });

  it("change email: branded, reachable, safe", async () => {
    const { subject, html, text } = await changeEmailEmail({ url: URL });
    writePreview("change-email", html);

    expect(subject).toBe("Approve your email change");
    expect(text).toBe(`Approve changing your account email using this link: ${URL}`);
    expect(html).toContain(URL);
    expect(html).not.toContain("dangerouslySetInnerHTML");
  });
});
