import { describe, expect, it } from "vitest";
import { purelymailCredentials, readPurelymailForm } from "./purelymail.server";

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

describe("readPurelymailForm", () => {
  it("trims and lowercases the address and keeps the password as typed", () => {
    expect(readPurelymailForm(form({ email: "  Me@Example.COM ", password: " p@ss " }))).toEqual({
      ok: true,
      email: "me@example.com",
      password: " p@ss ",
    });
  });

  it.each(["", "me", "me@example", "a b@example.com", "me@example.com\r\nBcc: x@y.z", "<me@example.com>"])(
    "rejects the address %j",
    (email) => {
      expect(readPurelymailForm(form({ email, password: "secret" })).ok).toBe(false);
    },
  );

  it("rejects an empty or a very long password", () => {
    expect(readPurelymailForm(form({ email: "me@example.com", password: "" })).ok).toBe(false);
    expect(readPurelymailForm(form({ email: "me@example.com", password: "x".repeat(1025) })).ok).toBe(false);
  });
});

describe("purelymailCredentials", () => {
  it("uses Purelymail's servers over TLS and the full address as the user name", () => {
    expect(purelymailCredentials("me@example.com", "secret")).toEqual({
      user: "me@example.com",
      password: "secret",
      imap: { host: "imap.purelymail.com", port: 993, secure: true },
      smtp: { host: "smtp.purelymail.com", port: 465, secure: true },
    });
  });
});
