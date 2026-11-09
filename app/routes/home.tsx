import { data, type LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { requireProfile } from "~/auth/auth";

export async function loader({ request }: LoaderFunctionArgs) {
  // Requires auth AND a completed profile (name set); redirects to /profile otherwise.
  const { name } = await requireProfile(request);

  return data({ name });
}

export default function Home() {
  const { name } = useLoaderData<typeof loader>();

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-8 space-y-8">
      <Card>
        <CardHeader>
          <CardTitle className="text-2xl font-extrabold tracking-tight">Welcome, {name}</CardTitle>
          <CardDescription>
            This is your authenticated home. Build your app&apos;s dashboard here.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-muted-foreground">
            You&apos;re signed in. Replace this route with your app&apos;s main view.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
