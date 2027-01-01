# Work with your team

These features need a [CabriCode Cloud](./self-hosting.md) and an account on it. On a computer, sign in through the desktop app or the cloud's web address. The web app that `cabricode` opens on `localhost` has no cloud sign-in, so it doesn't show them.

Being in the same organization gives nobody access to your machines. See [Give other people access](./remote-access.md#give-other-people-access).

## Choose how to share a conversation

|                             | Share snapshot                                                            | [Guest link](./remote-access.md#guest-links) | [Access to the machine](./remote-access.md#give-other-people-access) |
| --------------------------- | ------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------- |
| What they see               | A copy, as it was when you published it                                   | The live conversation                        | Every thread on the machine                                          |
| Who can open it             | Members of your organization, or anyone with the link                     | One browser, without an account              | The people, role, or team you name                                   |
| Commands, files, and output | Left out                                                                  | Shown                                        | Shown                                                                |
| What they can do            | Read                                                                      | Propose messages, which you approve          | Read, or also run agents, depending on the access level              |
| How long                    | 1, 7, or 30 days. A copy for your organization can also stay without end. | At most 24 hours                             | Until it is revoked, or for a time that you choose                   |
| Your machine has to be on   | No                                                                        | Yes                                          | Yes                                                                  |

## Share a copy of a conversation

1. Open the thread's menu and choose **Share snapshot**. It is also in the command palette. Viewers can't share.
2. Choose the organization, who can read the copy, and when it expires.
3. Read the preview. It is exactly what others will see.
4. Choose **Publish snapshot**, then copy the link. A link for **Anyone with the link** is shown only once.

- The copy has your messages, the agent's answers, and its plans. **Include reasoning summaries** adds the agent's reasoning. Commands, diffs, files, attachments, and questions from the agent are left out.
- CabriCode removes text that looks like a password or key, and shortens the paths of home folders. It can miss some, so read the preview first.
- Later messages are not added. Publish again to share them.
- People read copies in the browser, also when they get the link on a phone.
- To take a copy back, open **Settings → Sharing & access → Shared snapshots** and choose **Revoke**. Its link then stops working for everyone. Your organization's owners and admins can revoke it too.
- A public link ends when you leave the organization, lose the right to share, or delete your account. A copy for the organization stays until someone revokes it or it expires, even after your account is gone.
- You can have 200 active copies. Your organization can forbid public links, or limit how long they last.

## See who else is in a thread

People who can use the same machine see who else has a thread open, and whether they are typing. Messages show who sent them, and from which device. Only names appear, never email addresses. What someone is typing isn't shown to others before they send it.

## Hand off a thread

To ask someone to take a look, open the thread's menu and choose **Hand off to a teammate**. Pick a person or a [team](./remote-access.md#give-other-people-access), and write what they should look at.

They find it under **Handoffs**: the inbox icon at the bottom of the sidebar, or **Settings** on a phone. There they can open the thread, choose **Acknowledge** to tell you that they have seen it, and **Resolve** it when it is done.

A handoff doesn't give access to the machine. If your teammate can't open the thread, [give them access](./remote-access.md#give-other-people-access) first.

## Save AI provider keys for sandboxes

A [sandbox](./self-hosting.md#let-your-team-launch-sandboxes) is a short-lived machine that your organization lets you start. So that its agents can work, you can save API keys in your account. Your own computers never get these keys: there, agents use the sign-in you already have.

1. Open your account menu and choose **Security**. On a phone, open your account and choose **Password and sessions**.
2. Under **AI provider keys**, choose **Add or replace key**.
3. Choose Anthropic, OpenAI, Google Gemini, OpenRouter, or a custom environment variable, and paste the key.

- You can't read a key again after you save it. You see only its last four characters.
- The cloud encrypts the keys. Whoever runs the server could still read them, because it has to decrypt them to start a sandbox.
- **Your saved keys go to the sandboxes you launch**, and on the way through the service that creates them, which your organization runs. Before you launch one, CabriCode names the keys that go along. Turn off **Send my AI provider keys**, or choose **Launch without my keys** on a phone, to keep them back. An administrator can also turn this off for a template.
- Save only keys that you are willing to use there, and give them a spending limit at the provider.
- To start, open, extend, or stop a sandbox on a phone, go to **Settings → Environments**. On the web and desktop it is under **Settings → Sharing & access**.
- A sandbox can also get [secrets of your organization](./self-hosting.md#give-sandboxes-your-organizations-secrets). Your own key of the same name wins.
- To clone a **private repository** into a sandbox, save a git token here too: choose the custom environment variable and name it `GIT_TOKEN`. Your organization may have shared one already. If a sandbox could not clone the repository, or could not switch to your branch, its entry in the list says why.
- If a key may have leaked, replace it at the provider first, then here. Deleting it here doesn't take it out of sandboxes that are running.

## More for teams

- [File and follow issues](./issues.md)
- [What is stored about you](./telemetry.md#what-your-cabricode-cloud-stores)
- [Two-factor authentication](./self-hosting.md#ask-for-a-second-factor)
