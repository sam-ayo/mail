import { data, Form, Link, redirect, useActionData } from "react-router";
import { CaretRight } from "~/components/icons";
import { LegalLinks } from "~/components/legal";
import { Logo } from "~/components/ui";
import { isDemoUser } from "~/server/accounts.server";
import { getUserId, startSession } from "~/server/auth.server";
import { createDemoWorkspace, isDemoHost } from "~/server/demo-accounts.server";
import { env } from "~/server/env.server";
import { rateLimit } from "~/server/rate-limit.server";
import { sessionStorage } from "~/server/session.server";
import { clientIp } from "~/server/util.server";
import type { Route } from "./+types/demo";

/**
 * The public demo. Each visitor gets a new workspace with three accounts of
 * sample mail. mail.demo.samayo.me opens this page.
 */

const TITLE = "Try mail by samayo";
const DESCRIPTION =
  "A live demo of mail by samayo, an email client with one fast inbox for all your accounts. No login.";

export const meta: Route.MetaFunction = () => [
  { title: `${TITLE} · Live demo` },
  { name: "description", content: DESCRIPTION },
  { property: "og:title", content: TITLE },
  { property: "og:description", content: DESCRIPTION },
  { property: "og:type", content: "website" },
];

export async function loader({ request }: Route.LoaderArgs) {
  const userId = await getUserId(request);
  return {
    // A visitor who has a demo workspace can open it again.
    hasDemo: !!userId && (await isDemoUser(userId)),
    // On the demo host, OAuth sign-in does not work. Real accounts connect on the app's own host.
    realAppUrl: isDemoHost(request) ? `${env.appUrl}/welcome` : "/welcome",
  };
}

/** The demo workspaces that one IP address can make in one hour. */
const DEMOS_PER_IP_HOUR = 10;
/**
 * The demo workspaces that all visitors together can make in one day. Each
 * workspace adds rows to the database, and the daily job deletes them only
 * after a week. Thus a script cannot fill the database.
 */
const DEMOS_PER_DAY = 500;

export async function action({ request }: Route.ActionArgs) {
  const busy = (error: string) => data({ error }, { status: 429, headers: { "Retry-After": "3600" } });
  if (!(await rateLimit(`demo-ip:${clientIp(request)}`, DEMOS_PER_IP_HOUR, 60 * 60))) {
    return busy("You opened many demos in the last hour. Open your last demo, or try again later.");
  }
  if (!(await rateLimit("demo-all", DEMOS_PER_DAY, 24 * 60 * 60))) {
    return busy("The demo is busy today. Try again tomorrow.");
  }
  // A new session, not the session of this browser: a demo never joins a real workspace.
  const session = await sessionStorage.getSession();
  await startSession(session, await createDemoWorkspace());
  return redirect("/mail/all/inbox", { headers: { "Set-Cookie": await sessionStorage.commitSession(session) } });
}

export default function Demo({ loaderData }: Route.ComponentProps) {
  const { hasDemo, realAppUrl } = loaderData;
  const error = useActionData<typeof action>()?.error;
  return (
    <main className="flex min-h-full items-center justify-center bg-gradient-to-b from-accent-50/60 to-white p-6 pt-[calc(1.5rem+env(safe-area-inset-top))] dark:from-zinc-900 dark:to-zinc-950">
      <div className="w-full max-w-md">
        <div className="rounded-2xl border border-zinc-200 bg-white p-8 shadow-xl shadow-zinc-900/5 dark:border-zinc-800 dark:bg-zinc-900">
          <Logo className="text-lg" />
          <div className="mt-6 flex flex-col gap-2">
            {hasDemo && (
              <Link
                to="/mail/all/inbox"
                className="flex h-11 items-center justify-center rounded-xl bg-accent-600 text-sm font-medium text-white press hover:bg-accent-700"
              >
                Open my demo workspace
              </Link>
            )}
            <Form method="post">
              <button
                className={
                  hasDemo
                    ? "group flex h-11 w-full items-center justify-center gap-1 rounded-xl border border-zinc-200 text-sm font-medium press hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
                    : "group flex h-11 w-full items-center justify-center gap-1 rounded-xl bg-accent-600 text-sm font-medium text-white press hover:bg-accent-700"
                }
              >
                {hasDemo ? "Start a new demo" : "Open the demo"} <CaretRight className="size-4 transition-[translate] duration-200 ease-out motion-safe:group-hover:translate-x-0.5" />
              </button>
            </Form>
            {error && (
              <p role="alert" className="text-center text-sm text-red-600 dark:text-red-400">
                {error}
              </p>
            )}
          </div>
        </div>
        <p className="mt-6 text-center text-sm">
          <a href={realAppUrl} className="font-medium text-accent-600 hover:underline dark:text-accent-400">
            Try Mail
          </a>
        </p>
        <LegalLinks className="mt-3" />
      </div>
    </main>
  );
}
