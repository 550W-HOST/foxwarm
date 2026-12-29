---
name: website-deploy
description: Publish a website from the workspace, either static files or a built app such as Vite, to the user's own Cloudflare account and return its URL. Use when the user asks to deploy, publish, host or put a site online.
---

# Publish a website to Cloudflare

Publish to **Cloudflare Workers static assets**, Cloudflare's recommendation for new sites. This skill doesn't publish to or change Cloudflare Pages projects.

Run every command with `exec` on the Node that holds the site. It needs Node.js 22.19 or newer (`node -v`) and the npm registry.

## Ask before you act

Use `ask_user` and wait for the answer:

- before the first publish: the account (name and ID) and the project name, and that the site will be public;
- before publishing over an existing project that you didn't create;
- before binding a domain, or deleting a project or anything else in the account.

## 1. Build, without the token

Leave `connection` and `secretEnv` out of installation, builds and dry runs.

- **Plain static files:** nothing to build.
- **Vite and similar:** `npm ci` (`npm install` without a lockfile), then `npm run build`. The output is usually `dist/`.
- **Server-rendered** (Next.js, Nuxt, SvelteKit, Astro with server rendering): follow the framework's [Cloudflare guide](https://developers.cloudflare.com/workers/framework-guides/) instead of section 3's layout. Its publish command runs inside the project, so the project's own code and configuration can read the token; tell the user that before publishing. If the framework has no adapter, say so and stop.

Then fetch Wrangler, also without the token. The first run can take several minutes and several hundred MB of disk:

```
npx -y wrangler@4.177.0 --version
```

## 2. Credential

When `exec.connection` offers `project`, run `ctl connection list`. For the chosen account, use `exec(command="...", connection={"id":"<connection ID>","project":"<Worker name>"})` on each step marked **token**. Each command needs administrator approval unless a rule already allows it. If rejected, stop.

**Without a usable connection** (an empty list, or `connection_unavailable` with a `reason`), the user sees a card in this conversation that says what is wrong and connects Cloudflare. Ask them to use the card, or an administrator of the space if they can't manage connections, and end the turn. Don't write a link or ask for a token instead. When they tell you to continue, run `ctl connection list` again. Before delegating a publish, run it yourself, so the card appears where the user is.

**With a stored token**, only when `exec.connection` offers no `project` or the user asks to use their own token: look for one with `ctl secret list`. If there is none, ask the user to create one, and receive it through an `ask_user` secret question named `cloudflare-api-token` (it can only be answered in the WebUI). Never accept it in chat, write it to a file or put it in a command. Tell the user:

1. Open <https://dash.cloudflare.com/profile/api-tokens>, choose **Create Token**, then a custom token ([Cloudflare's guide](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/)).
2. Add **Account › Account Settings › Read** to list account names. For a new Worker, grant **Admin** at the **Workers** product scope. This allows creating, changing and deleting any Worker in the account. For updates alone, **Editor** on the existing Worker is enough. Editor can't create or delete Workers. See [Cloudflare's Workers roles and scopes](https://developers.cloudflare.com/workers/authorization/workers/).
3. Limit it to the one account to publish to, and set an expiry if they like.

A stored name can't be asked for again. To replace a bad token, use a new name such as `cloudflare-api-token-2`. If a stored secret isn't one you asked this user for, confirm before using it.

Pass a stored token only like this:

```
exec(command="...", secretEnv={"CLOUDFLARE_API_TOKEN": "cloudflare-api-token"})
```

If neither option is available on this Node, stop and tell the user.

## 3. Publish

Publish from a separate directory, outside the project and any `node_modules`, so that no project script, configuration or `.env` file runs with the token:

```
publish/<name>/
  wrangler.jsonc
  site/          copy of the files to publish
```

Replace `site/` with a fresh copy on each publish. Everything in it becomes public, so leave out `.env`, `.git`, `node_modules` and sources. Each file may be at most 25 MiB, and the Free plan allows 20,000 files.

```jsonc
{
  "name": "<name>",                  // lowercase letters, digits and hyphens
  "account_id": "<account id>",
  "compatibility_date": "<today>",
  "send_metrics": false,
  "assets": {
    "directory": "./site",
    "not_found_handling": "404-page" // "single-page-application" for a client-routed app
  }
}
```

In `publish/<name>/`, with `W="npx --offline -y wrangler@4.177.0"`:

1. **Account:** use the connection’s account or, for a stored token, `$W whoami` (token). Confirm account and name with the user.
2. **Check** (no token): `$W deploy --dry-run --autoconfig=false`.
3. **Publish** (token): check the name and deploy in one `exec` so the administrator approves once. Substitute the same Worker name as in `wrangler.jsonc`:

```sh
W="npx --offline -y wrangler@4.177.0"
if result=$($W deployments list --name '<name>' 2>&1); then
  test -f published.txt || { echo 'Worker already exists. Ask before overwriting.' >&2; exit 1; }
elif ! printf '%s\n' "$result" | grep -Eq 'code: 10007([^0-9]|$)'; then
  printf '%s\n' "$result" >&2; exit 1
fi
$W deploy --strict --autoconfig=false
```

If the Worker already exists, ask whether to overwrite it. Only after the user agrees, run the deploy command alone (token).

It succeeded only if the output shows the `https://<name>.<subdomain>.workers.dev` URL. Save that URL in `publish/<name>/published.txt`, check it with `curl -I` (a new address can take a few minutes) and give it to the user.

`--strict` stops a publish that would overwrite changes made in the Cloudflare dashboard. Report what differs and ask before running without it.

**Domains:** after the user agrees, have them add it in the dashboard under **Workers & Pages** › the project › **Settings** › **Domains & Routes** › **Add** › **Custom Domain**. The domain must be a zone in their account. The token needs no extra permission this way.

**Removal:** after the user agrees, `$W delete --name <name>` (token).

## When it fails

| Output | What to do |
| --- | --- |
| `Invalid access token [code: 9109]` | The token is wrong, expired or revoked. Ask for a new one under a new secret name. |
| `Authentication error [code: 10000]` | A permission or the account is missing. Ask the user to edit the token as in section 2; editing keeps its value. |
| `More than one account available`, or several in `whoami` | Ask which one, and set `account_id`. |
| `whoami` lists no account | Add the Account Settings permission, or ask the user for the account ID shown in the dashboard. |
| Warnings about `User Details` or `Memberships` | Harmless; don't ask for those permissions. |
| `register a workers.dev subdomain` | The account has none yet. The user registers one at the link in the output, then publish again. |
| Name already exists | Choose another name with the user, or get consent to overwrite. |
| `Rate limited` or `fetch failed` | Wait, then retry once. |
| Build `Killed`, exit code 137, or `heap out of memory` | Stop dev servers and other heavy processes and build alone. Retry with `NODE_OPTIONS=--max-old-space-size=1024`, and consider turning off source maps. If it still fails, tell the user the Node is too small and offer to build on a larger one; don't keep retrying. |
| `--offline` can't find Wrangler | Repeat the fetch in section 1, without the token. |
