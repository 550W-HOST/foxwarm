# Hero recording

The homepage hero plays a real run: a phone message, two Nodes working at once, one approval and the answer. These scripts produce it. Tidepool, its outage and its files are fictional; the Main server, Nodes, model calls, commands and approval are real.

Needs a Debug build of the Main server and CLI Node with the current WebUI (`node scripts/test/prepare-browser.mjs`), `DOTNET_ROOT`, Chromium in `FOXWARM_CHROMIUM`, `ffmpeg` with libx264 and libwebp, and a model behind an OpenAI Responses-compatible API. Ports 3100 and 8080 must be free. From the repository root:

```bash
export HERO_MODEL_URL=https://models.example/v1 HERO_MODEL_KEY=... HERO_MODEL=deepseek-v4.1-flash
node website/recording/run.mjs                                # both languages: record, encode, build, check
node website/recording/film.mjs --lang zh --out hero-zh.mp4   # optional: one film for review
```

`run.mjs --lang zh` does one language. It calls `record.mjs` and `encode.mjs`, which also run on their own; `encode.mjs` writes `src/assets/hero/<lang>/`. `HERO_MODEL_CONCURRENCY` (default 2) limits simultaneous model requests. The recorder discards takes that show private details, retried requests or an unrepaired site, and tries again up to `--takes` times. Watch the result before publishing it: the model words every run differently.

Don't edit frames. `encode.mjs` may only change how fast a part plays; its `plan` lists every part and its length, and it prints the resulting speeds.
