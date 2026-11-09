import type { Route } from "./+types/tos";
import { siteConfig } from "~/lib/site-config";

export function meta() {
  return [{ title: `Terms of Service — ${siteConfig.name}` }, { name: "robots", content: "all" }];
}

export default function ToS(_: Route.ComponentProps) {
  const name = siteConfig.name;
  return (
    <article className="container mx-auto p-6 max-w-2xl">
      <h1 className="text-2xl font-bold mb-2">Terms of Service</h1>
      <p className="text-sm text-muted-foreground mb-6">
        Last updated: {siteConfig.legalLastUpdated}.
      </p>

      <h2 className="text-lg font-semibold mt-6">1. The service</h2>
      <p>
        {name} lets you create an account and use the application. By creating an account or using
        the service, you agree to these terms.
      </p>

      <h2 className="text-lg font-semibold mt-6">2. Eligibility</h2>
      <p>
        You must be at least 13 years old (or the minimum age of digital consent in your
        jurisdiction). One person, one account.
      </p>

      <h2 className="text-lg font-semibold mt-6">3. Acceptable use</h2>
      <p>
        Don&apos;t use the service for anything illegal, don&apos;t attempt to disrupt it or gain
        unauthorized access, and don&apos;t abuse or attack other users or our systems. We may
        suspend or remove access for violations.
      </p>

      <h2 className="text-lg font-semibold mt-6">4. Your account</h2>
      <p>
        You are responsible for activity under your account and for keeping your password secure.
        Notify us promptly if you believe your account has been compromised.
      </p>

      <h2 className="text-lg font-semibold mt-6">5. Termination</h2>
      <p>
        You may stop using the service and request deletion of your account at any time. We may
        suspend or terminate accounts that violate these terms or expose the service to legal risk.
        See the{" "}
        <a className="text-primary hover:underline" href="/privacy">
          Privacy Policy
        </a>{" "}
        for what happens to your data.
      </p>

      <h2 className="text-lg font-semibold mt-6">6. No warranty</h2>
      <p>
        The service is provided on an &quot;as is&quot; and &quot;as available&quot; basis without
        warranty of any kind. To the maximum extent permitted by law, we are not liable for
        indirect, incidental, special, or consequential damages.
      </p>

      <h2 className="text-lg font-semibold mt-6">7. Changes</h2>
      <p>
        We may update these terms; the &quot;last updated&quot; date above will change. Continued
        use after an update constitutes acceptance of the new terms.
      </p>

      <h2 className="text-lg font-semibold mt-6">8. Contact</h2>
      <p>
        Questions:{" "}
        <a className="text-primary hover:underline" href="/contact">
          /contact
        </a>
        .
      </p>
    </article>
  );
}
