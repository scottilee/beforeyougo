import { redirect } from "react-router";
import { auth } from "~/auth/auth.server";
import { getRole } from "~/lib/retention/queries.server";

// Session helpers, backed by Better Auth.
//
// These are READ-ONLY (getSession reads the request's auth cookie) and take no
// `headers` argument: Better Auth's /api/auth/* handler sets/refreshes cookies
// itself, so callers don't have to thread a Headers object through every
// loader/action.

/** Get the authenticated user id from the request, or null. */
export async function getAuthFromRequest(request: Request): Promise<string | null> {
  const session = await auth.api.getSession({ headers: request.headers });
  return session?.user.id ?? null;
}

/** Require authentication. Redirects to /login if not logged in. */
export async function requireAuth(request: Request): Promise<string> {
  const userId = await getAuthFromRequest(request);
  if (!userId) {
    throw redirect("/login");
  }
  return userId;
}

/**
 * Require authentication AND a completed profile (display name set on the user).
 * Redirects to /login if signed out, or to /profile until a name is set.
 */
export async function requireProfile(request: Request): Promise<{ userId: string; name: string }> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    throw redirect("/login");
  }
  if (!session.user.name) {
    throw redirect("/profile");
  }
  return { userId: session.user.id, name: session.user.name };
}

/**
 * Redirect to /home if the user is already logged in.
 * Use as a loader for login/signup/landing pages.
 */
export async function redirectIfLoggedIn(request: Request): Promise<null> {
  const userId = await getAuthFromRequest(request);
  if (userId) {
    throw redirect("/home");
  }
  return null;
}

/**
 * Require the merchant role (profile.role = 'merchant'). 404s rather than 403s so
 * the dashboard's existence isn't advertised to subscribers.
 */
export async function requireMerchant(request: Request): Promise<{ userId: string; name: string }> {
  const who = await requireProfile(request);
  if ((await getRole(who.userId)) !== "merchant") {
    throw new Response("Not found", { status: 404 });
  }
  return who;
}
