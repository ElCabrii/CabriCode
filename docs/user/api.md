# Use the cloud's API

Scripts and other tools can read and file your organization's [issues](./issues.md) with an API key. A key acts as you, in every organization you belong to. Treat it like a password.

## Create a key

1. Open your account and go to **Security**. On a phone, everything is in your account.
2. Under **API keys**, choose **Create API key**. Give it a name, and say how long it works.
3. Copy the key. It is shown once.

The same place shows when each key was last used, and revokes it. Changing or resetting your password deletes all your keys. So does an administrator who signs you out everywhere.

An organization can forbid API keys for its members and viewers. Their keys then don't work there.

## Send a request

Send the key with each request, to your cloud's address:

```bash
CLOUD=https://cloud.example.com
read -rsp 'API key: ' KEY

curl -H "Authorization: Bearer $KEY" "$CLOUD/v1/issue-scopes"
```

This lists the [scopes](./issues.md#what-a-scope-is) you can read. List the open issues of one:

```bash
curl -H "Authorization: Bearer $KEY" \
  "$CLOUD/v1/issue-scopes/WEB/issues?state=open&involvement=all&sort=updated&limit=50"
```

File an issue, and comment on it:

```bash
curl -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"title":"The build fails on ARM","body":"See the log.","labels":[],"assignees":[]}' \
  "$CLOUD/v1/issue-scopes/WEB/issues"

curl -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"body":"Fixed in the last release."}' \
  "$CLOUD/v1/issue-scopes/WEB/issues/WEB-12/comments"
```

Viewers can only read.

## What a key can't do

- It can't change your account, and it doesn't open the administration dashboard or your machines.
- It can't hand an issue to an agent, and can't read how that work is going. [Rules](./self-hosting.md#hand-issues-to-agents) can hand over an issue that a key filed. When the agent is done, it leaves a comment on the issue, which a key can read.

To read the audit log with a script, use a [token for that](./self-hosting.md#send-audit-events-to-your-own-tools) instead.

## Every endpoint

`https://cloud.example.com/v1/openapi.json` describes the API in the OpenAPI format, for tools such as Postman or a client generator. Endpoints marked `bearer` take an API key. Those marked `session` don't.

The API can change between versions of CabriCode. Read the [changelog](../../CHANGELOG.md) before you update.
