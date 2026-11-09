import type { Route } from "./+types/privacy";
import { ContactEmail } from "~/components/ContactEmail";
import { siteConfig } from "~/lib/site-config";

export function meta() {
  return [{ title: `Privacy Policy — ${siteConfig.name}` }, { name: "robots", content: "all" }];
}

export default function Privacy(_: Route.ComponentProps) {
  const name = siteConfig.name;
  return (
    <article className="container mx-auto p-6 max-w-2xl">
      <h1 className="text-2xl font-bold mb-2">Privacy Policy</h1>
      <p className="text-sm text-muted-foreground mb-6">
        Last updated: {siteConfig.legalLastUpdated}.
      </p>

      <h2 className="text-lg font-semibold mt-6">What we collect</h2>
      <ul className="list-disc list-inside text-sm">
        <li>
          <strong>Account.</strong> Your email and a hashed password. Passwords are stored only as a
          salted hash — never in plain text — and are never logged.
        </li>
        <li>
          <strong>Profile.</strong> Optional display name. No real name or phone number is required.
        </li>
        <li>
          <strong>Server logs.</strong> IP address, user agent, and request paths, kept up to 30
          days for security and abuse prevention.
        </li>
      </ul>

      <h2 className="text-lg font-semibold mt-6">How we use it</h2>
      <p>
        To run the service, keep your account secure, and prevent abuse. We do not sell personal
        data, show third-party advertising, or use your data to train AI models.
      </p>

      <h2 className="text-lg font-semibold mt-6">Who we share it with</h2>
      <ul className="list-disc list-inside text-sm">
        <li>
          <strong>Self-hosted infrastructure</strong> — we host the app and store your data on
          servers we operate. Your data is not handed to a third-party database, authentication, or
          hosting provider.
        </li>
        <li>
          <strong>Error monitoring</strong> — when the app hits an error, a diagnostic report (stack
          trace and request context) is sent to a third-party error-monitoring provider so we can
          fix it.
        </li>
      </ul>

      <h2 className="text-lg font-semibold mt-6">Cookies</h2>
      <p>
        {name} sets an HttpOnly cookie for your signed-in session. We do not use cookies for
        analytics, advertising, or cross-site tracking.
      </p>

      <h2 className="text-lg font-semibold mt-6">Your rights (GDPR / CCPA)</h2>
      <p>
        You can view and update your profile in the app. To request access to, correction of, or
        deletion of your personal data,{" "}
        <ContactEmail email={siteConfig.contacts.privacy} label="email our privacy contact" />. EU
        residents may also lodge a complaint with their local supervisory authority.
      </p>

      <h2 className="text-lg font-semibold mt-6">Children</h2>
      <p>
        The service is not directed to children under 13 (or the applicable age of digital consent).
        We do not knowingly collect personal information from children.
      </p>
    </article>
  );
}
