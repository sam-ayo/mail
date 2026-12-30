# Directory submissions

This folder has what the Claude Connectors Directory and the ChatGPT directory ask for. The MCP server is `https://mail.samayo.me/mcp`. The public documentation is `https://mail.samayo.me/agents`.

- `claude-portal.md`: the answers for each step of the Claude developer portal.
- `chatgpt/`: the plugin package for ChatGPT. Make the ZIP with `cd directory/chatgpt && zip -r ../mail-by-samayo-chatgpt.zip . -x '.*' '*/.*'`. Git ignores the ZIP.
- `chatgpt-portal.md`: the reviewer steps, the reasons for the tool annotations, and the script of the video.

Do not put the review password in this folder. Enter it only in the portals.

## Before you submit

1. Set `REVIEW_PASSWORD` in `/opt/mail/app.env` on the VM. Use a long random value: `openssl rand -base64 24`. Then run `docker compose up -d --force-recreate app-a`, wait until it is healthy, and do the same for `app-b`. A `restart` does not read the file again.
2. Open `https://mail.samayo.me/review` and sign in with the password. Check that the workspace has three demo accounts.
3. The screenshots are in `screenshots/`. `claude-portal.md` has their prompts.

## Claude

Requirements: [Submit a connector](https://claude.com/docs/connectors/building/submission), [Review criteria](https://claude.com/docs/connectors/building/review-criteria).

1. Open [claude.ai/directory/manage](https://claude.ai/directory/manage) with a paid Claude plan. Select **Submit new**, then **MCP connector**.
2. Fill in each step with the answers in `claude-portal.md`.

## ChatGPT

Requirements: [Submit plugins](https://developers.openai.com/plugins/deploy/submission), [Plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines).

A ChatGPT subscription does not cover this. The submission uses the [OpenAI platform](https://platform.openai.com), which has its own organization. The project must have global data residency.

1. In [organization settings](https://platform.openai.com/settings/organization/general), complete the individual verification.
2. In [Plugins](https://platform.openai.com/plugins), select **Upload new or existing plugin**, choose your developer identity, and upload the ZIP.
3. In **MCPs**, select the server, then **Connect**. The portal gives a domain token. Set `OPENAI_APPS_CHALLENGE` to it in `/opt/mail/app.env` on the VM, and recreate the containers as in "Before you submit". `https://mail.samayo.me/.well-known/openai-apps-challenge` must then return the token alone.
4. Verify the domain, and sign in with the review password. The scan reads the tools.
5. Run the test cases of `chatgpt/plugin.json` in ChatGPT, and record them (see `chatgpt-portal.md`). Put the URL of the video in `demo_recording_url`, make the ZIP again, and upload it.
6. In **Review information › Review details**, enter the review password and the steps from "Reviewer access" below.
7. Select **Submit for review**. After the approval, select **Publish plugin**.

## Reviewer access

The same steps work for both directories.

1. Add the connector, and click Connect. A browser window opens at the mail by samayo sign-in page.
2. Click **Log in with the review password**, enter the review password, and click **Sign in**.
3. On the consent page, click **Allow**.

The reviewer gets a new workspace with three accounts of sample mail: a custom domain (alex@northwind.io), a Gmail-style account, and an Outlook-style account. Each sign-in gets its own workspace. These demo accounts send nothing: a sent email only goes to the Sent folder. There is no MFA and no email code.
