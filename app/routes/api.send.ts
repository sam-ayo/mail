import type { ReplyContext } from "~/lib/compose";
import { isEmail, parseAddressList } from "~/lib/mail";
import { requireUserId } from "~/server/auth.server";
import { BodyTooLarge, readLimited } from "~/server/body.server";
import { forwardedAttachments, sendMessage } from "~/server/mail.server";
import { ProviderError } from "~/server/providers/types";
import { cleanReplyContext, errorMessage } from "~/server/util.server";
import type { Route } from "./+types/api.send";

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** The attachments, the body and the form encoding. A larger request stops before the server reads it. */
const MAX_REQUEST_BYTES = 30 * 1024 * 1024;

export async function action({ request }: Route.ActionArgs) {
  const userId = await requireUserId(request);
  // A chunked body has no Content-Length, so the read also stops at the limit.
  let body: Uint8Array<ArrayBuffer>;
  try {
    body = await readLimited(request, MAX_REQUEST_BYTES);
  } catch (error) {
    if (!(error instanceof BodyTooLarge)) throw error;
    return Response.json({ error: "Attachments must be 25 MB or less in total." }, { status: 413 });
  }
  const form = await new Response(body, { headers: { "content-type": request.headers.get("content-type") ?? "" } })
    .formData()
    .catch(() => null);
  if (!form) return Response.json({ error: "Invalid form data." }, { status: 400 });
  const text = (name: string) => String(form.get(name) ?? "");

  const to = parseAddressList(text("to"));
  const cc = parseAddressList(text("cc"));
  const bcc = parseAddressList(text("bcc"));
  if (to.length + cc.length + bcc.length === 0) {
    return Response.json({ error: "Add at least one recipient." }, { status: 400 });
  }

  const invalid = [...to, ...cc, ...bcc].find((address) => !isEmail(address.email));
  if (invalid) {
    return Response.json({ error: `“${invalid.email}” is not a valid email address.` }, { status: 400 });
  }

  const files = form.getAll("attachments").filter((value): value is File => value instanceof File);
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > MAX_ATTACHMENT_BYTES) {
    return Response.json({ error: "Attachments must be 25 MB or less in total." }, { status: 400 });
  }

  let reply: ReplyContext | undefined;
  if (form.get("reply")) {
    try {
      reply = cleanReplyContext(JSON.parse(text("reply")));
    } catch {
      return Response.json({ error: "Invalid reply data." }, { status: 400 });
    }
  }

  let forward: { accountId: string; messageId: string; attachmentIds: string[] } | undefined;
  if (form.get("forward")) {
    try {
      forward = cleanForward(JSON.parse(text("forward")));
    } catch {
      forward = undefined;
    }
    if (!forward) return Response.json({ error: "Invalid forward data." }, { status: 400 });
  }

  try {
    const uploaded = await Promise.all(
      files.map(async (file) => ({
        filename: file.name,
        contentType: file.type || "application/octet-stream",
        content: Buffer.from(await file.arrayBuffer()),
      })),
    );
    // A forward sends the files of the original message again.
    const original = forward ? await forwardedAttachments(userId, forward) : [];
    const attachments = [...original, ...uploaded];
    if (attachments.reduce((sum, file) => sum + file.content.length, 0) > MAX_ATTACHMENT_BYTES) {
      return Response.json({ error: "Attachments must be 25 MB or less in total." }, { status: 400 });
    }
    await sendMessage(
      userId,
      text("accountId"),
      {
        to,
        cc,
        bcc,
        subject: text("subject"),
        html: text("html"),
        text: text("text"),
        reply,
        attachments,
      },
      text("draftId") || undefined,
    );
    return Response.json({ ok: true });
  } catch (error) {
    // sendMessage counts the send limit of the workspace.
    if (error instanceof ProviderError && error.status === 429) {
      return Response.json({ error: error.message }, { status: 429 });
    }
    return Response.json({ error: `The message did not send: ${errorMessage(error)}` }, { status: 502 });
  }
}

/** Checks the forward data that the browser sends: the message and the IDs of its files. */
function cleanForward(value: unknown) {
  if (!value || typeof value !== "object") return undefined;
  const forward = value as Record<string, unknown>;
  const ids = forward.attachmentIds;
  if (typeof forward.accountId !== "string" || typeof forward.messageId !== "string") return undefined;
  if (!Array.isArray(ids) || ids.length > 100 || !ids.every((id) => typeof id === "string")) return undefined;
  return { accountId: forward.accountId, messageId: forward.messageId, attachmentIds: ids as string[] };
}
