# Third-Party Notices

## `@tencent-weixin/openclaw-weixin` v1.0.2

Portions of Foxwarm's Weixin channel implementation are adapted from
`@tencent-weixin/openclaw-weixin` v1.0.2:

- Package: `@tencent-weixin/openclaw-weixin`
- Version: `1.0.2`
- Published package: <https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin/v/1.0.2>
- Source archive: <https://registry.npmjs.org/@tencent-weixin/openclaw-weixin/-/openclaw-weixin-1.0.2.tgz>
- License: MIT

MIT License

Copyright (c) 2026 Tencent Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## `@lobehub/icons-static-svg` v1.107.0

The provider and model marks in Management Center → Models (`packages/webui/src/brandMarks.ts`) embed SVG
artwork from `@lobehub/icons-static-svg` v1.107.0: the OpenAI, Anthropic, Claude, Gemini,
DeepSeek, OpenRouter, xAI, Grok, Kimi, Zhipu, Qwen, MiniMax, Mistral, Meta, Groq, Ollama and
LM Studio marks. The built WebUI carries this notice as `brand-marks.LICENSE.txt`.

- Package: `@lobehub/icons-static-svg`
- Version: `1.107.0`
- Published package: <https://www.npmjs.com/package/@lobehub/icons-static-svg/v/1.107.0>
- Source archive: <https://registry.npmjs.org/@lobehub/icons-static-svg/-/icons-static-svg-1.107.0.tgz>
- Repository: <https://github.com/lobehub/lobe-icons>
- License: MIT

MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

These names and logos are trademarks of their respective owners. Setup uses them
only to identify the service a provider connects to and the family a model belongs
to; this does not imply endorsement. The OpenRouter mark uses the colours its brand
guidelines give for light and dark backgrounds (<https://openrouter.ai/brand>).

## Web Push

`Lib.Net.Http.WebPush` 3.3.1 and `Lib.Net.Http.EncryptedContentEncoding` 2.1.1
are distributed under the MIT License. See `WebPush-LICENSE.txt` in the published
application for their copyright notices and license.

## .NET Vector dependencies

The optional .NET Vector owner uses the community `LanceDB` NuGet package
version 2.5.0 and `Apache.Arrow` version 22.1.0. Both are distributed under
Apache License 2.0. Their license texts are included in .NET publish output as
`LanceDB-LICENSE.txt` and `Apache-Arrow-LICENSE.txt`.

Release packages ship the LanceDB native library built from the SDK's pinned source
without its object-store back ends (build configuration in
`dotnet/Foxwarm.LanceDb/native-build.patch`) and a ToolScript worker built from the
Pydantic Monty v1.6.0 source (MIT License) with its type checker replaced by a stub
(`dotnet/Foxwarm/ToolScript/monty-no-type-check.patch`). `LanceDB-native-crates.txt` and
`Monty-native-crates.txt` in those packages list the Rust crates linked into each binary
with their declared licenses and license texts.

- LanceDB C# SDK: <https://github.com/lennylxx/lancedb-csharp>
- Apache Arrow: <https://github.com/apache/arrow>
