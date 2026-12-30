# Module: project website

## Responsibility

Owns the static public project homepage, user documentation, blog, root installer download artifacts, and GitHub Pages build/deployment workflow. The website is an independent Astro/Starlight package under `website/`; it is not part of the Foxwarm runtime build or a hosted Foxwarm API/WebUI instance.

## Units

- [Native CLI distribution](../units/native-cli-distribution.md) — independent protocol-keyed static downloads and release workflow.
- [website site](../units/website-site.md) — Astro configuration, homepage, Starlight content, styling, copied public assets, validation, and Pages workflow.

## Public interfaces

- `https://foxwarm.net/` — project homepage.
- `/docs/` — English user documentation with the standard Starlight article layout and navigation sidebar.
- `/blog/` and `/zh/blog/` — blog indexes, with articles at `/blog/<slug>/` (English) and `/zh/blog/<slug>/` (Chinese) and an RSS feed per language at `rss.xml` under each index ([D-website-blog](#d-website-blog)).
- `/install-foxwarm.sh` and `/install-foxwarm.ps1` — byte-exact build copies of the repository-root installers.
- `/features/`, `/zh/features/` — selected capabilities told as scenarios, with interactive illustrations; linked from the shared header and the homepage.
- `/demo/` — unindexed static [WebUI demo](../units/webui-demo.md) replaying recorded data; it has no server and accepts no writes. The homepage links to it, including `/demo/#session/<id>` links that open one recorded Session ([D-website-public-demo](#d-website-public-demo)).
- `npm ci`, `npm run build`, and `npm run check` from `website/` — standalone dependency, production-build, and validation boundaries.

## Invariants

- Website dependencies and Node requirements remain confined to `website/`, plus the existing `packages/webui` lockfile used only to build the `/demo/` bundle; normal Foxwarm runtime install/build commands do not install or build the site.
- The site describes public `main` behavior and links to deeper repository references instead of publishing the full mixed-purpose `docs/` tree.
- The domain serves only static project content and downloads; it does not claim to host user Agents, WebUI, APIs, credentials, or runtime data. The `/demo/` WebUI is a read-only replay of fictional recorded data, not a hosted instance; site pages may link to it, but the demo itself stays excluded from search indexing.
- Installer output is copied from the root scripts during the site build and validated byte-for-byte.
- Pull requests may build and check the site but cannot deploy it. Production deployment consumes the Actions artifact only from public `main`; no branch-output commit or push credential is used.

## Design decisions

### D-website-independent-static-site

**Derived delivery design; the separate static website/build proposal was approved.** It serves public documentation/downloads without coupling them to a running instance API. Root installer sources and real download consumers constrain published copies; framework/version pins and CI artifact transport are implementation choices, not deployment authority for an installation.

[2026-09-11] The public homepage and user documentation use one independent Astro/Starlight package deployed as a static GitHub Pages artifact at the custom-domain root. A custom homepage owns product orientation while Starlight owns `/docs/`; concise user guides are canonical website content, with links to deeper repository references. Installer files remain canonical at repository root and are copied byte-exact into the site output. This keeps website tooling out of runtime dependency/build requirements, avoids a committed `gh-pages` build branch, and prevents the documentation host from being confused with a hosted Foxwarm service.

### D-website-public-demo

**User decisions (user, 2026-11-15).** The `/demo/` WebUI replay is public and reachable from the homepage. It stays out of search results because it replays fictional data and should not look like a hosted instance. The exclusion is the `noindex, nofollow` robots meta on every demo page plus no sitemap entry; `robots.txt` does not disallow `/demo/`. A crawler that is barred from fetching a page never reads its `noindex`, and once indexed pages link to the demo, a disallowed URL can still be listed without content, so crawling stays allowed and `noindex` does the excluding. Indexed pages may link to the demo. These decisions replace the earlier rules that no site page links to the demo and that `robots.txt` disallows it.

[2026-11-15] The homepage navigation opens `/demo/`. The hero links to a recorded Session and identifies the demo as a read-only workspace whose sessions and tool calls can be opened. A demo link paired with a screenshot opens the pictured Session. Feature sections whose subject has a recorded showcase Session (compaction and recall, Nodes, delegation) add an "Open in the demo" link through the WebUI's inbound `#session/<id>` route. The channel section has none: the recording has no Session attached to a group chat, and the gallery's single channel message does not show its chat context in the timeline. Session links on any site page, blog articles included, must name Sessions in the recorded snapshot, so regenerating the fixture with different Session IDs requires updating the links.

### D-website-blog

**User decision (user, 2026-11-15).** The site has a blog. Its first series, Agent Design Notes (named in each article's `series` field, in the article's language), takes one general agent design question per post, compares how other agents answer it, and explains the trade-off Foxwarm makes and the evidence for it. Posts are written in Chinese first; English versions follow later.

- **Routes.** Chinese articles live at `/zh/blog/<slug>/`, English ones at `/blog/<slug>/`; the indexes are `/blog/` and `/zh/blog/`. Translations share the slug.
- **Languages.** Each index lists every post, newest first. A post without a version in the index's language is still listed, marked as available only in the other language, and links to the version that exists, so the English index is never empty while posts are Chinese-only. Translations declare `hreflang` alternates for each other; a post in one language declares none. Readers change language with the header language menu, which opens the translation, or the other language's index when there is none; the article meta line carries no language link (user, 2026-11-17).
- **Indexing.** Blog pages are indexable, appear in the sitemap and carry a canonical URL and Open Graph metadata; each article shows its date, series and the Foxwarm version it applies to.
- **Content.** Articles are published as written; site work changes only formatting and links. In-site links point at the reader's locale (`/zh/docs/…` from Chinese articles, which falls back to English pages that have no translation).

### D-website-downloads

**User request (user, 2026-11-18).** The homepage offers every way to run Foxwarm, in both languages, with direct downloads where there is a file. A Download section (`#download`), reached from the header navigation, the footer and the hero, has one row per kind, each with one sentence saying what it is for: the desktop app (Windows x64 installer or ZIP and Apple Silicon macOS ZIP; only that computer can connect to its local instance), the server (the install commands for Linux, macOS and Windows, the Docker command, and the per-platform packages in the installing guide) and the Android Node app (the APK through `/android`; it joins a server and does not run Foxwarm alone). Each download states its requirements and extra steps, such as WebView2 or removing macOS quarantine, as visible text linked to its installing-guide section, never in tooltips.

- **Links.** Downloads use the stable `releases/latest/download/<name>` URLs; the page makes no GitHub API calls. It shows no version number or file size. The only build-time version source, the root `package.json`, does not trigger a site deploy and is bumped before that release's files exist, so a shown number could name a release the links do not serve yet.
- **Platform emphasis.** The browser-reported operating system emphasizes the matching download and labels it as this device's, and preselects the Windows tab of the install commands. It never hides or reorders options; without scripting nothing is emphasized.
- **Visuals (user, 2026-11-19).** Each kind has a schematic of where Foxwarm runs (orange) and which devices reach it: one computer, an always-on server with devices around it, a phone joined to a server. Each option shows a mark for its platform. Brand marks are used only where their owners allow it: Tux for Linux (silhouette from Simple Icons 16.38.0, CC0 1.0; Tux by Larry Ewing, free to use and modify with acknowledgement) and the Android robot (Google's work under CC BY 3.0, redrawn in one color; its attribution and Google's trademark notice sit under the section). The Windows logo needs a Microsoft trademark license, Apple allows its logo only to licensees, and Docker's whale may be taken only from Docker's material with authorization, so Windows, macOS and Docker get neutral glyphs drawn for the site: an app window, the command-key symbol and a container. Marks and schematics are decorative; the text names every platform.

## Integration notes

GitHub repository Pages settings, custom-domain configuration, Cloudflare proxy/download routing, and old-domain redirects preserving paths and queries are external administrative prerequisites. The canonical domain is `foxwarm.net`; Pages remains the documentation origin and the independent downloads Worker owns only `/downloads/*`. The workflow assumes Pages is configured for GitHub Actions and does not attempt to create or administer the Pages site.
