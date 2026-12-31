# GitHub in a hosted sandbox

Install Git and a pinned GitHub CLI (`gh`) release in the network-enabled Provider image that runs commands. Copy `foxwarm-git-credential` to `/usr/local/bin/foxwarm-git-credential` as root, mode 0755. Keep it outside the writable workspace. Allow HTTPS to `github.com` and `api.github.com`. The [connection contract](../../../docs/code-index/units/hosted-connections.md) requires a tenant-scoped Provider with `execEnv` and execution stop support.

Pass the supplied environment only to the requested process. Keep environment values out of scripts, diagnostics, process arguments and receipts. The helper reads `GH_TOKEN` for an HTTPS credential lookup matching the exact `FOXWARM_GITHUB_REPOSITORY` path, with or without `.git`. It ignores store and erase. Git receives the helper and bot identity through process configuration; `gh` uses an isolated config directory. Commands and child processes can read these credentials, so run builds, tests and repository scripts separately without the connection.

Run `python3 deploy/hosted/github/test_git.py` with Git, OpenSSL and Python 3.10+ on Linux. A loopback TLS proxy serves a disposable repository via `git http-backend`. It has no external upstream. The test checks helper selection, read-only and write credentials, clone, fetch, push and the saved remote.
