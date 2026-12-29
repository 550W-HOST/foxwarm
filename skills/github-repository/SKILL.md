---
name: github-repository
description: Clone, fetch, push and open pull requests on GitHub repositories connected to this space. Use when the user wants work done in an existing GitHub repository and exec's connection parameter offers repositoryId.
---

# Work on a connected GitHub repository

## Choose a repository

Use `ctl connection list --provider github`. Run it in the conversation the user is in, because the connection card appears there, and pass the IDs on when you delegate. Match the requested `OWNER/REPO` and use its connection ID and repository ID as strings. If the target is ambiguous, ask which repository to use. If the list is empty, point to the connection card in this conversation and end the turn. A space administrator who owns the account or organization can connect it. If a repository is missing, ask the administrator to check the App installation and reconnect with that repository selected. Check the list again when the user continues.

Supply `connection={"id":"<connection ID>","repositoryId":"<repository ID>","access":"read"}` to `exec` only for the commands below that need GitHub. Each command gets a fresh token for one repository. The space administrator approves it unless a rule already covers it. Stop if declined. Use separate commands for other repositories, including private submodules. Never ask for a token, put one in a command or URL, print the environment, enable tracing or run `gh auth login`.

## Fetch with `read`

Use HTTPS and a clean working directory. Git and `gh` already have credentials for that command. For a new checkout, save the App bot's verified identity locally so future commits use it without credentials:

```sh
git clone --no-checkout https://github.com/OWNER/REPO.git checkout &&
git -C checkout config user.name "$GIT_AUTHOR_NAME" &&
git -C checkout config user.email "$GIT_AUTHOR_EMAIL"
```

For an existing checkout, inspect its configuration without a connection first. Check the fetch and push URLs and any URL rewrites, hooks, filters or custom transports. Use a fresh checkout if the existing one would run untrusted code. Fetch with `git fetch origin`.

## Work without a connection

Check out the branch, edit, install dependencies, build, test and commit without `connection` or `secretEnv`. Preserve existing commit authors. Review the diff and confirm the destination before pushing. This connection can't create repositories or change `.github/workflows/`.

## Push and open a pull request

Before the push, inspect .git/config again without a connection, because builds can change it. Stop if it has a proxy, TLS, URL rewrite or program setting you didn't add. Git LFS files aren't uploaded by this connection. If the repository uses LFS, tell the user before pushing.

When both operations are requested, use one `push_pr` command after reviewing the changes. Replace the example branch names and text. Use a branch in the same repository.

```sh
git push origin HEAD:refs/heads/feature-branch &&
gh api --method POST repos/OWNER/REPO/pulls -f head=feature-branch -f base=main -f title='Title' -f body='Summary and tests'
```

Use `push` for a push alone, `pr` for creating or updating a pull request alone. If the push succeeded and the PR request failed or its result is unknown, check for an existing PR before retrying. Use `read` to query `gh api --method GET repos/OWNER/REPO/pulls -f head=OWNER:feature-branch -f state=all`. Retry only the missing operation. Report the branch and PR URL, or which step failed.
