import type { Route } from "./+types/contact";
import { ContactEmail } from "~/components/ContactEmail";
import { siteConfig } from "~/lib/site-config";

export function meta() {
  return [{ title: `Contact — ${siteConfig.name}` }, { name: "robots", content: "all" }];
}

export default function Contact(_: Route.ComponentProps) {
  const c = siteConfig.contacts;
  return (
    <article className="container mx-auto p-6 max-w-2xl">
      <h1 className="text-2xl font-bold mb-4">Contact</h1>
      <p className="mb-4">Questions or issues? Reach us below.</p>

      <dl className="space-y-3 text-sm">
        <Pair k="Support" email={c.support} />
        <Pair k="Privacy / GDPR" email={c.privacy} />
      </dl>
    </article>
  );
}

function Pair({ k, email }: { k: string; email: string }) {
  return (
    <div className="grid grid-cols-3 gap-2">
      <dt className="text-muted-foreground">{k}</dt>
      <dd className="col-span-2">
        <ContactEmail email={email} label="Email" />
      </dd>
    </div>
  );
}
