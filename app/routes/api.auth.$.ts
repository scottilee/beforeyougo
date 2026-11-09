// Mounts the Better Auth HTTP handler at /api/auth/*.
//
// React Router 7 works with Web Fetch Request/Response, so auth.handler can be
// returned directly from both loader (GET callbacks) and action (POST flows).

import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import { auth } from "~/auth/auth.server";

export async function loader({ request }: LoaderFunctionArgs) {
  return auth.handler(request);
}

export async function action({ request }: ActionFunctionArgs) {
  return auth.handler(request);
}
