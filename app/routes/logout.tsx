import { redirect, type ActionFunctionArgs } from "react-router";
import { auth, withAuthCookies } from "~/auth/auth.server";

export async function action({ request }: ActionFunctionArgs) {
  const result = await withAuthCookies(() =>
    auth.api.signOut({ headers: request.headers, asResponse: true }),
  );
  // Forward the session-clearing cookie even on the unlikely error path.
  return redirect("/", { headers: result.ok ? result.headers : new Headers() });
}
