import { createHash, timingSafeEqual } from "node:crypto";
import { redirect } from "react-router";
import { isDemoUser } from "~/server/accounts.server";
import { connectAccount, redirectWithError, sessionUser } from "~/server/auth.server";
import { limitedFormData } from "~/server/body.server";
import { env, oauthConfigured } from "~/server/env.server";
import { rateLimit } from "~/server/rate-limit.server";
import { getSession } from "~/server/session.server";
import { clientIp } from "~/server/util.server";
import type { Route } from "./+types/connect.hosted";

export const loader = () => redirect("/welcome");

/**
 * Adds an address that mail by samayo hosts to the workspace of this browser.
 * The person must know the hosted mail password. All hosted addresses share
 * one password, so the address cannot open a workspace: the browser must be
 * signed in to a workspace first, with Google or Microsoft.
 */
export async function action({ request }: Route.ActionArgs) {
  const session = await getSession(request);
  if (!oauthConfigured.hosted) return redirectWithError(session, "/welcome", "Hosted mail is not set up on this server.");
  const userId = await sessionUser(session);
  if (!userId || (await isDemoUser(userId))) {
    return redirectWithError(session, "/welcome", "Log in with Google or Microsoft first. Then add the hosted address.");
  }

  const form = await limitedFormData(request);
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  // A limit on the attempts for each IP address and each mailbox stops a script that guesses the password.
  const allowed =
    (await rateLimit(`hosted-ip:${clientIp(request)}`, 10, 15 * 60)) &&
    (await rateLimit(`hosted-mailbox:${email}`, 5, 15 * 60));
  if (!allowed) return redirectWithError(session, "/welcome", "Too many attempts. Try again in 15 minutes.");
  const digest = (value: string) => createHash("sha256").update(value).digest();
  if (!env.hosted.mailboxes.includes(email) || !timingSafeEqual(digest(password), digest(env.hosted.password))) {
    return redirectWithError(session, "/welcome", "The address or the password is not correct.");
  }
  return connectAccount(session, { provider: "hosted", email, name: "", credentials: {} });
}
