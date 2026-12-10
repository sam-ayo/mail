// OAuth scopes for AI agents (MCP clients). The server and the browser share them.

export const MAIL_SCOPES = {
  "mail:read": "Read and search your email in all accounts",
  "mail:write": "Archive, delete, star, sort, and mark your email as read, and save drafts",
  "mail:send": "Send email from your accounts and unsubscribe from mailing lists",
} as const;

export type MailScope = keyof typeof MAIL_SCOPES;

export function isMailScope(scope: string): scope is MailScope {
  return scope in MAIL_SCOPES;
}

/** The short name of each scope, as Settings and the /agents page show it. */
export const SCOPE_LABELS: Record<MailScope, string> = {
  "mail:read": "Read",
  "mail:write": "Organize",
  "mail:send": "Send",
};

export type AgentTool = {
  name: string;
  /** The scope that the tool needs. A test compares it with app/mcp/server.ts. */
  scope: MailScope;
  /** The description for a person. The description for the agent is in app/mcp/server.ts. */
  description: string;
  /** The server registers the tool only when feedback is configured. */
  feedback?: true;
};

/**
 * The tools of the MCP server, for Settings and the /agents page. A test in
 * app/mcp/server.test.ts fails when this list and the server are different.
 */
export const AGENT_TOOLS: AgentTool[] = [
  {
    name: "list_accounts",
    scope: "mail:read",
    description: "Lists the accounts of the workspace, with the unread count of each inbox.",
  },
  {
    name: "search_threads",
    scope: "mail:read",
    description: "Lists or searches the conversations of a folder, in one account or in all accounts, also by category.",
  },
  {
    name: "get_thread",
    scope: "mail:read",
    description: "Reads all messages of a conversation as text, with the list of attachments.",
  },
  {
    name: "get_threads",
    scope: "mail:read",
    description: "Reads up to 20 conversations in one call, with shorter message bodies.",
  },
  { name: "get_attachment", scope: "mail:read", description: "Gets one attachment of a message, up to 10 MB." },
  {
    name: "find_contacts",
    scope: "mail:read",
    description: "Finds the email address of a person from the people in your mail.",
  },
  {
    name: "compose_message",
    scope: "mail:read",
    description: "Writes an email and shows it in the chat, where you edit it and press Send. It sends nothing itself.",
  },
  {
    name: "modify_threads",
    scope: "mail:write",
    description: "Archives, deletes, stars, or marks conversations as read or spam.",
  },
  { name: "set_category", scope: "mail:write", description: "Moves conversations to Important or Promotions." },
  {
    name: "save_draft",
    scope: "mail:write",
    description: "Saves an email as a draft in the Drafts folder of a Gmail, Outlook, or IMAP account.",
  },
  { name: "delete_draft", scope: "mail:write", description: "Deletes one draft. It cannot delete other mail." },
  {
    name: "send_message",
    scope: "mail:send",
    description:
      "Sends a new email, a reply, a reply to all, or a forward, with files from the chat, the web, or other email.",
  },
  {
    name: "send_with_files",
    scope: "mail:send",
    description: "Sends an email with files from the agent's computer. The server sends them and does not keep them.",
  },
  { name: "unsubscribe", scope: "mail:send", description: "Unsubscribes from the mailing list of a conversation." },
  {
    name: "send_feedback",
    scope: "mail:read",
    description: "Reports a problem with the tools privately to the developers, without personal data.",
    feedback: true,
  },
];

/** The tools that the server registers. `feedback` tells if send_feedback is one of them. */
export function agentTools(feedback: boolean) {
  return AGENT_TOOLS.filter((tool) => feedback || !tool.feedback);
}

/** A tool with a scope other than read can change or send mail. */
export function changesMail(tool: AgentTool) {
  return tool.scope !== "mail:read";
}
