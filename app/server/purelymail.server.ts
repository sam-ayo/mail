import type { ImapCredentials } from "./accounts.server";

// Purelymail (purelymail.com) is a mail host. Its mailboxes use IMAP and SMTP,
// so a Purelymail account is an "imap" account with fixed server settings.
// The settings are fixed, so the form cannot make the server connect to any
// other host.

export const PURELYMAIL_IMAP = { host: "imap.purelymail.com", port: 993, secure: true } as const;
export const PURELYMAIL_SMTP = { host: "smtp.purelymail.com", port: 465, secure: true } as const;

const MAX_ADDRESS = 254;
const MAX_PASSWORD = 1024;
const ADDRESS = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

export type PurelymailForm = { ok: true; email: string; password: string } | { ok: false; error: string };

/** Reads the address and the password of the form. Purelymail's user name is the full address. */
export function readPurelymailForm(form: FormData): PurelymailForm {
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  if (!email || email.length > MAX_ADDRESS || !ADDRESS.test(email)) {
    return { ok: false, error: "Enter the full Purelymail address, for example you@yourdomain.com." };
  }
  if (!password || password.length > MAX_PASSWORD) return { ok: false, error: "Enter the password of the mailbox." };
  return { ok: true, email, password };
}

/** The IMAP and SMTP credentials of a Purelymail mailbox. */
export function purelymailCredentials(email: string, password: string): ImapCredentials {
  return { user: email, password, imap: { ...PURELYMAIL_IMAP }, smtp: { ...PURELYMAIL_SMTP } };
}
