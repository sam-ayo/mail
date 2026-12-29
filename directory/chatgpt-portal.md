# ChatGPT portal

The listing, the test cases, and the release notes are in `chatgpt/plugin.json`. The portal reads them from the ZIP. This file has what you enter by hand.

## Review details

- Login URL: `https://mail.samayo.me/review`
- Username: not used. Enter `reviewer` if the form needs a value.
- Password: the value of `REVIEW_PASSWORD`. Do not write it in this repository.
- Steps: the steps from "Reviewer access" in `README.md`.

## Tool annotations

The order is read-only / destructive / open world. Use the reason if the portal asks for one.

| Tool | Hints | Reason |
| --- | --- | --- |
| `list_accounts` | true / false / false | Only reads the user's own mail workspace. It changes nothing. |
| `search_threads` | true / false / false | Only reads the user's own mail workspace. It changes nothing. |
| `get_thread` | true / false / false | Only reads the user's own mail workspace. It changes nothing. Reading does not mark mail as read. |
| `get_threads` | true / false / false | Only reads the user's own mail workspace. It changes nothing. Reading does not mark mail as read. |
| `get_attachment` | true / false / false | Only reads the user's own mail workspace. It changes nothing. |
| `find_contacts` | true / false / false | Only reads the user's own mail workspace. It changes nothing. |
| `compose_message` | true / false / true | Shows a draft in the chat. It saves and sends nothing. It is open world because it can download an attachment from a URL that the user gives. |
| `modify_threads` | false / true / false | Trash and spam remove mail from the inbox. Works only in the user's own mail accounts. |
| `set_category` | false / true / false | Overwrites the category of a conversation, and later mail from the sender gets the same category. Works only in the user's own mail accounts. |
| `save_draft` | false / true / false | With a draft_id, it overwrites that draft. Works only in the user's own mail accounts. |
| `delete_draft` | false / true / false | Deletes a draft. Works only in the user's own mail accounts. |
| `send_message` | false / true / true | Sends an email to any address. The user cannot take it back. |
| `send_with_files` | false / true / true | Gives an upload URL that sends an email to any address. The user cannot take it back. |
| `unsubscribe` | false / true / true | Sends a request or an email to the sender of a mailing list. The user cannot take it back. |
| `send_feedback` | false / true / true | Sends a report to the developers, after the user agrees. The user cannot take it back. |

## Video

Record ChatGPT with a review workspace, not with your own mail. Show these steps:

1. Connect the plugin, sign in with the review password, and allow the permissions on the consent page. Hide the password.
2. Run the five positive prompts of `chatgpt/plugin.json`, in that order. For the reply to Maya, edit the draft in the chat and press Send.
3. Show the sent reply in the Sent folder, and the archived newsletter.

Reviewers must be able to open the URL with no sign-in, for example an unlisted YouTube video.
