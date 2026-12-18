import { redirect } from "react-router";
import { connectAccount, getUserId, redirectWithError } from "~/server/auth.server";
import { verifyImapCredentials } from "~/server/providers/imap.server";
import { purelymailCredentials, readPurelymailForm } from "~/server/purelymail.server";
import { rateLimit } from "~/server/rate-limit.server";
import { getSession } from "~/server/session.server";
import { clientIp } from "~/server/util.server";
import type { Route } from "./+types/connect.purelymail";

const ADD = "/accounts/add";

export const loader = () => redirect(ADD);

/**
 * Adds a Purelymail mailbox to the signed-in workspace. The app logs in to
 * Purelymail's IMAP and SMTP servers with the password first, and keeps the
 * password encrypted, like any IMAP account. A browser with no workspace
 * signs in on /welcome first, so a Purelymail password never opens a workspace.
 */
export async function action({ request }: Route.ActionArgs) {
  const session = await getSession(request);
  if (!(await getUserId(request))) return redirect("/welcome");

  const form = readPurelymailForm(await request.formData());
  if (!form.ok) return redirectWithError(session, ADD, form.error);

  // The login goes to Purelymail, so a limit stops a script that uses the app to guess passwords.
  const allowed =
    (await rateLimit(`purelymail-ip:${clientIp(request)}`, 10, 15 * 60)) &&
    (await rateLimit(`purelymail-mailbox:${form.email}`, 5, 15 * 60));
  if (!allowed) return redirectWithError(session, ADD, "Too many attempts. Try again in 15 minutes.");

  const credentials = purelymailCredentials(form.email, form.password);
  try {
    await verifyImapCredentials(credentials);
  } catch (error) {
    return redirectWithError(session, ADD, `Purelymail: ${(error as Error).message}`);
  }
  return connectAccount(session, { provider: "imap", email: form.email, name: "", credentials });
}
