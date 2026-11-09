import type { MetaFunction, LoaderFunctionArgs } from "react-router";
import { Link } from "react-router";
import { MailOpen } from "lucide-react";

import { Button } from "~/components/ui/button";
import { redirectIfLoggedIn } from "~/auth/auth";
import { siteConfig } from "~/lib/site-config";

export const meta: MetaFunction = () => {
  return [
    { title: siteConfig.name },
    { name: "description", content: `${siteConfig.name} — coming soon.` },
  ];
};

export async function loader({ request }: LoaderFunctionArgs) {
  await redirectIfLoggedIn(request);
  return null;
}

export default function Index() {
  return (
    <div className="flex flex-col min-h-[calc(100vh-73px)] items-center justify-center px-6 py-12">
      <h1 className="text-6xl font-extrabold tracking-tight leading-none text-foreground">
        {siteConfig.name}
      </h1>
      <p className="mt-4 text-2xl font-medium text-muted-foreground text-center">Coming soon.</p>
      <Link className="mt-10" to="/login">
        <Button type="submit" size="lg">
          <MailOpen /> Login with Email
        </Button>
      </Link>
    </div>
  );
}
