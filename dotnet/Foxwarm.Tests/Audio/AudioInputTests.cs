using System.Text.Json.Nodes;
using Foxwarm.Audio;
using Foxwarm.Images;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// Audio through the real ingress, persistence, hydration and serializers, against fake providers.
[Trait("Backend", "neutral")]
public sealed class AudioInputTests
{
    private const string Model = "gpt-6.3-astra";

    // Optional evidence: the exact request bodies the serializer produced.
    private static readonly string? LiveBodies = Environment.GetEnvironmentVariable(
        "FOXWARM_AUDIO_LIVE_BODIES"
    );

    private static void Save(string name, JsonNode body)
    {
        if (string.IsNullOrEmpty(LiveBodies))
            return;
        Directory.CreateDirectory(LiveBodies);
        File.WriteAllText(
            Path.Combine(LiveBodies, name + ".json"),
            body.ToJsonString(new System.Text.Json.JsonSerializerOptions { WriteIndented = true })
                + "\n"
        );
    }

    private static Task Reply(System.Net.Sockets.NetworkStream stream, JsonArray output) =>
        LoopbackResponsesServer.WriteResponseAsync(
            stream,
            200,
            "text/event-stream",
            ExternalChannelFixture.Complete(output)
        );

    private static async Task<SessionManager> CreateManager(
        string root,
        Uri uri,
        string providerType = "openai-responses",
        bool audioInput = true,
        JsonObject? redaction = null
    )
    {
        var data = Path.Combine(root, "data");
        var work = Path.Combine(root, "work");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        Directory.CreateDirectory(work);
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "config.yaml"),
            new JsonObject { ["vector"] = false }.ToJsonString()
        );
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "models.yaml"),
            new JsonObject
            {
                ["default"] = "synthetic/" + Model,
                ["defaults"] = redaction is null
                    ? new JsonObject()
                    : new JsonObject { ["textRedaction"] = redaction },
                ["providers"] = new JsonObject
                {
                    ["synthetic"] = new JsonObject
                    {
                        ["providerType"] = providerType,
                        ["baseUrl"] = uri.ToString(),
                        ["models"] = new JsonArray(
                            new JsonObject { ["id"] = Model, ["audioInput"] = audioInput }
                        ),
                    },
                },
            }.ToJsonString()
        );
        var models = new HostModels(
            new ModelConfiguration(HostPaths.ForDataRoot(data, root, environment: _ => null))
        );
        var options = new ResponsesClientOptions(uri, Model, "synthetic/" + Model, "", "", 1000);
        var manager = new SessionManager(data, work, options, models, Path.Combine(root, "skills"));
        await manager.LoadMainHostAsync();
        return manager;
    }

    private static async Task Turn(SessionOwner owner, params JsonObject[] parts)
    {
        await owner.Registry.Ingress.EnqueueAsync(
            owner.Id,
            parts.Length == 0
                ? QueueItem.UserText("What do you hear?")
                : new QueueItem(QueueItemType.User, parts, null, null, null)
        );
        await owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(30));
    }

    // A user attachment as ingress carries it: its descriptor, then the clip's bytes.
    private static JsonObject[] Attachment(string name, byte[] bytes) =>
        [
            new JsonObject
            {
                ["text"] =
                    $"<foxwarm-audio name=\"{name}\" node=\"master\" path=\"/uploads/{name}\" mime=\"audio/wav\" />",
            },
            new JsonObject
            {
                ["inlineData"] = new JsonObject
                {
                    ["mimeType"] = "audio/wav",
                    ["data"] = Convert.ToBase64String(bytes),
                },
                ["audioMeta"] = new JsonObject
                {
                    ["name"] = name,
                    ["node"] = "master",
                    ["path"] = "/uploads/" + name,
                },
            },
        ];

    private static JsonObject[] Messages(JsonObject request) =>
        request["input"]!.AsArray().OfType<JsonObject>().ToArray();

    private static JsonObject[] Blocks(JsonNode? content) =>
        (content as JsonArray ?? []).OfType<JsonObject>().ToArray();

    private static string Type(JsonObject block) => block["type"]!.GetValue<string>();

    [Fact]
    public async Task Telegram_voice_reaches_a_responses_provider_as_input_audio_and_video_stays_a_file()
    {
        await using var provider = new ScriptedResponsesSequenceServer(
            1,
            (_, stream, _) => Reply(stream, new JsonArray(ExternalChannelFixture.Output("heard")))
        );
        await using var peer = await TelegramPeer.StartAsync();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel("a") },
            provider.BaseUri,
            peer.Dependencies,
            new JsonObject
            {
                ["models"] = new JsonArray(
                    new JsonObject { ["id"] = "wire", ["audioInput"] = true }
                ),
            }
        );
        f.Manager.AttachChannel("alpha:-100", f.Owner);
        await f.Manager.ManagedChannels!.ReloadAsync();
        var voice = File.ReadAllBytes(AudioClipTests.Fixture("tone.ogg"));
        peer.Files["voice-1"] = voice;
        peer.Files["video-1"] = File.ReadAllBytes(AudioClipTests.Fixture("clip.mp4"));
        var message = TelegramPeer.Text("-100", "11", "");
        message.Remove("text");
        message["voice"] = new JsonObject
        {
            ["file_id"] = "voice-1",
            ["file_unique_id"] = "v1",
            ["duration"] = 3,
            ["mime_type"] = "audio/ogg",
        };
        var video = TelegramPeer.Text("-100", "11", "");
        video.Remove("text");
        video["video_note"] = new JsonObject
        {
            ["file_id"] = "video-1",
            ["file_unique_id"] = "n1",
            ["length"] = 32,
        };
        peer.Push("a", message);
        await TelegramChannelTests.Until(() => f.Owner.Entry.Snapshot().Queue.Count == 1);
        peer.Push("a", video);
        await TelegramChannelTests.Until(() => f.Owner.Entry.Snapshot().Queue.Count == 2);
        var queued = f.Owner.Entry.Snapshot().Queue;
        var clip = queued[0].Parts!.Single(part => part["audioRef"] is not null);
        Assert.Equal("audio/ogg", clip["audioRef"]!["mimeType"]!.GetValue<string>());
        Assert.Equal(voice, await f.Manager.Images.ReadAudioAsync(clip["audioRef"]!.AsObject()));
        Assert.Contains(
            "<foxwarm-audio name=\"telegram-voice-v1.ogg\"",
            string.Join("", queued[0].Parts!.Select(part => SessionWait.Text(part["text"])))
        );
        // Video is saved and named as an ordinary file; nothing of it is heard.
        Assert.DoesNotContain(queued[1].Parts!, part => part["audioRef"] is not null);
        Assert.Contains(
            "<foxwarm-file name=\"telegram-video-note-n1.mp4\"",
            string.Join(
                "",
                queued[1].Parts!.Select(part => SessionWait.Text(part["text"] ?? part["system"]))
            )
        );

        await f.Owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(30));
        var body = JsonNode.Parse((await provider.RequestAt(0)).Body)!.AsObject();
        var blocks = Messages(body)
            .Where(item => item["role"]?.GetValue<string>() == "user")
            .SelectMany(item => Blocks(item["content"]))
            .ToArray();
        var audio = Array.FindIndex(blocks, block => Type(block) == "input_audio");
        Assert.Contains(blocks, block => SessionWait.Text(block["text"])?.Contains("<foxwarm-audio name=\"telegram-voice-v1.ogg\"") == true);
        Assert.True(audio > 0, body.ToJsonString());
        Assert.Equal(
            "data:audio/ogg;base64," + Convert.ToBase64String(voice),
            blocks[audio]["audio_url"]!.GetValue<string>()
        );
        Assert.Matches(
            "^\\[AUDIO: id=\"audio_[0-9a-f-]+\", duration=0:03, name=\"telegram-voice-v1.ogg\"\\]$",
            blocks[audio - 1]["text"]!.GetValue<string>()
        );
        Assert.Single(blocks, block => Type(block) == "input_audio");
    }

    [Fact]
    public async Task Read_hears_a_wav_in_its_tool_result_and_describes_an_over_limit_file()
    {
        using var temp = new TempDirectory();
        var files = Path.Combine(temp.Path, "files");
        Directory.CreateDirectory(files);
        var tone = AudioClipTests.Wav(0.25);
        await File.WriteAllBytesAsync(Path.Combine(files, "tone.wav"), tone);
        // 40 MiB that claim 87 minutes: over both limits, never read whole.
        await using (var large = File.Create(Path.Combine(files, "long.wav")))
        {
            var header = AudioClipTests.Wav(0, declaredData: 40 * 1024 * 1024 - 44);
            await large.WriteAsync(header);
            large.SetLength(40L * 1024 * 1024);
        }
        await using var provider = new ScriptedResponsesSequenceServer(
            2,
            (index, stream, _) =>
                Reply(
                    stream,
                    index == 0
                        ? new JsonArray(
                            Call("read-tone", Path.Combine(files, "tone.wav")),
                            Call("read-long", Path.Combine(files, "long.wav"))
                        )
                        : new JsonArray(ExternalChannelFixture.Output("heard"))
                )
        );
        await using var manager = await CreateManager(temp.Path, provider.BaseUri);
        var owner = await manager.CreateNamedAsync("main", "listener", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await Turn(owner);

        var tool = owner.History().Single(row => row["role"]?.GetValue<string>() == "tool");
        var clip = tool["parts"]!
            .AsArray()
            .OfType<JsonObject>()
            .Single(part => part["audioRef"] is not null);
        Assert.Equal("read-tone#a1", clip["audioRef"]!["audioId"]!.GetValue<string>());
        Assert.Equal(250, clip["audioRef"]!["durationMs"]!.GetValue<long>());
        Assert.Equal("tone.wav", clip["audioMeta"]!["name"]!.GetValue<string>());
        Assert.DoesNotContain("UklGR", tool.ToJsonString());

        var body = JsonNode.Parse((await provider.RequestAt(1)).Body)!.AsObject();
        var outputs = Messages(body)
            .Where(item => item["type"]?.GetValue<string>() == "function_call_output")
            .ToDictionary(item => item["call_id"]!.GetValue<string>());
        // The result text, then the clip's label and the clip, inside the function call output.
        var heard = Blocks(outputs["read-tone"]["output"]);
        Assert.Equal(["input_text", "input_audio"], heard[^2..].Select(Type).ToArray());
        Assert.Contains(
            $"[Audio loaded: {Path.Combine(files, "tone.wav")}, 0:00]",
            heard[^3]["text"]!.GetValue<string>()
        );
        Assert.Equal(
            "[AUDIO: id=\"read-tone#a1\", duration=0:00, name=\"tone.wav\"]",
            heard[^2]["text"]!.GetValue<string>()
        );
        Assert.Equal(
            "data:audio/wav;base64," + Convert.ToBase64String(tone),
            heard[^1]["audio_url"]!.GetValue<string>()
        );
        var described = string.Join(
            "\n",
            Blocks(outputs["read-long"]["output"])
                .Select(block => block["text"]?.GetValue<string>())
        );
        Assert.Contains("(audio/wav, 40 MiB, 1:27:22) was not loaded", described);
        Assert.Contains("over the 37 MiB audio input limit", described);
        Assert.Contains("ffmpeg -ss 0 -t 600 -i", described);
        Assert.DoesNotContain("input_audio", outputs["read-long"].ToJsonString());
    }

    private static JsonObject Call(string id, string path) =>
        new()
        {
            ["type"] = "function_call",
            ["call_id"] = id,
            ["name"] = "read",
            ["arguments"] = new JsonObject { ["filePath"] = path }.ToJsonString(),
        };

    [Fact]
    public async Task Anthropic_turn_sends_the_placeholder_for_an_attached_clip()
    {
        using var temp = new TempDirectory();
        await using var provider = new ScriptedResponsesSequenceServer(
            1,
            (_, stream, _) =>
                LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "application/json",
                    System.Text.Encoding.UTF8.GetBytes(
                        """{"content":[{"type":"text","text":"noted"}],"stop_reason":"end_turn"}"""
                    )
                )
        );
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        // Even a model marked audio-capable gets the placeholder: Messages has no audio input.
        var catalog = HostModels.Parse(
            new JsonObject
            {
                ["default"] = "a/wire",
                ["providers"] = new JsonObject
                {
                    ["a"] = new JsonObject
                    {
                        ["providerType"] = "anthropic",
                        ["baseUrl"] = new Uri(provider.BaseUri, "/").ToString(),
                        ["audioInput"] = true,
                        ["models"] = new JsonArray("wire"),
                        ["extraFields"] = new JsonObject { ["stream"] = false },
                    },
                },
            },
            new JsonObject()
        );
        await using var manager = new SessionManager(
            data,
            Path.Combine(temp.Path, "work"),
            new(provider.BaseUri, "wire", "a/wire", "", "", 1000),
            catalog
        );
        await manager.LoadMainHostAsync();
        var owner = await manager.CreateNamedAsync("main", "anthropic-audio", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var bytes = AudioClipTests.Wav(2);
        await owner.Registry.Ingress.EnqueueAsync(
            owner.Id,
            new QueueItem(QueueItemType.User, Attachment("memo.wav", bytes), null, null, null)
        );
        await owner.Registry.Runner.ProcessQueueAsync(owner.Id);
        Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        var body = JsonNode.Parse((await provider.RequestAt(0)).Body)!.AsObject();
        var wire = body["messages"]!.ToJsonString();
        Assert.DoesNotContain("UklGR", wire);
        var id = AudioIds(owner).Single();
        Assert.Contains(
            Blocks(body["messages"]![0]!["content"]),
            block =>
                block["text"]?.GetValue<string>()
                == $"[AUDIO: id=\"{id}\", duration=0:02, name=\"memo.wav\"] "
                    + ProviderAudioParts.UnsupportedInputText
                    + " File: \"/uploads/memo.wav\" on Node \"master\"."
        );
        // The Session keeps the clip for a later model that can hear it.
        Assert.Equal(
            bytes,
            await manager.Images.ReadAudioAsync(
                owner
                    .History()
                    .SelectMany(row => row["parts"]!.AsArray().OfType<JsonObject>())
                    .Single(part => part["audioRef"] is not null)["audioRef"]!.AsObject()
            )
        );
    }

    [Fact]
    public async Task Models_without_audio_get_the_label_the_reason_and_the_file_locator()
    {
        using var temp = new TempDirectory();
        var blobs = new ImageBlobStore(temp.Path);
        var bytes = AudioClipTests.Wav(1);
        var user = new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(
                Attachment("memo.wav", bytes).Select(part => (JsonNode)part).ToArray()
            ),
        };
        await blobs.ExternalizeMessageAsync(user);
        var tool = new JsonObject
        {
            ["role"] = "tool",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["functionResponse"] = new JsonObject
                    {
                        ["name"] = "read",
                        ["tool_use_id"] = "call",
                        ["response"] = new JsonObject
                        {
                            ["output"] = "[Audio loaded: memo.wav, 0:01]",
                            ["inlineData"] = new JsonObject
                            {
                                ["mimeType"] = "audio/wav",
                                ["data"] = Convert.ToBase64String(bytes),
                                ["name"] = "memo.wav",
                            },
                        },
                    },
                }
            ),
        };
        await blobs.ExternalizeMessageAsync(tool);
        var history = new[]
        {
            user,
            new JsonObject
            {
                ["role"] = "model",
                ["parts"] = new JsonArray(
                    new JsonObject
                    {
                        ["functionCall"] = new JsonObject
                        {
                            ["id"] = "call",
                            ["name"] = "read",
                            ["args"] = new JsonObject { ["filePath"] = "memo.wav" },
                        },
                    }
                ),
            },
            tool,
        };
        var canonical = string.Join('\n', history.Select(message => message.ToJsonString()));
        var unsupported =
            "[AUDIO: id=\"{0}\", duration=0:01, name=\"memo.wav\"] "
            + ProviderAudioParts.UnsupportedInputText;
        foreach (
            var (protocol, audioInput) in new[]
            {
                ("anthropic", true),
                ("completions", true),
                ("responses", false),
            }
        )
        {
            var prepared = await blobs.HydrateAsync(history, protocol, audioInput: audioInput);
            var wire = (
                protocol == "responses"
                    ? ResponsesRequestSerializer.ConvertHistory(prepared, "model")
                : protocol == "completions"
                    ? CompletionsRequestSerializer.ConvertHistory(
                        prepared,
                        "model",
                        "reasoning_content"
                    )
                : AnthropicRequestSerializer.ConvertHistory(prepared, new Uri("http://localhost"))
            ).ToJsonString();
            Assert.DoesNotContain("UklGR", wire);
            Assert.DoesNotContain("input_audio", wire);
            var userId = user["parts"]![1]!["audioRef"]!["audioId"]!.GetValue<string>();
            Assert.Contains(
                JsonValue
                    .Create(
                        string.Format(unsupported, userId)
                            + " File: \"/uploads/memo.wav\" on Node \"master\"."
                    )!
                    .ToJsonString()[1..^1],
                wire
            );
            Assert.Contains(
                JsonValue.Create(string.Format(unsupported, "call#a1"))!.ToJsonString()[1..^1],
                wire
            );
            Assert.Contains("[Audio loaded: memo.wav, 0:01]", wire);
            if (protocol == "anthropic")
            {
                // The tool's audio stays inside its tool_result.
                var messages = AnthropicRequestSerializer.ConvertHistory(
                    prepared,
                    new Uri("http://localhost")
                );
                var result = Blocks(messages[^1]!["content"])
                    .Single(block => Type(block) == "tool_result");
                Assert.Contains("call#a1", result.ToJsonString());
            }
        }
        Assert.Equal(
            canonical,
            string.Join('\n', history.Select(message => message.ToJsonString()))
        );
    }

    [Fact]
    public async Task Text_redaction_masks_the_label_and_leaves_the_clip_unchanged()
    {
        using var temp = new TempDirectory();
        const string secret = "private-memo";
        await using var detector = await TextDetectionPeer.StartAsync(secret);
        await using var provider = new ScriptedResponsesSequenceServer(
            1,
            (_, stream, _) => Reply(stream, new JsonArray(ExternalChannelFixture.Output("heard")))
        );
        await using var manager = await CreateManager(
            temp.Path,
            provider.BaseUri,
            redaction: TextRedactionTests.Settings(detector.Endpoint)
        );
        var owner = await manager.CreateNamedAsync("main", "redacted-audio", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var bytes = AudioClipTests.Wav(1);
        await Turn(owner, Attachment(secret + ".wav", bytes));
        var body = JsonNode.Parse((await provider.RequestAt(0)).Body)!.AsObject();
        var blocks = Messages(body).SelectMany(item => Blocks(item["content"])).ToArray();
        var audio = Array.FindIndex(blocks, block => Type(block) == "input_audio");
        Assert.True(audio > 0);
        Assert.Equal(
            "data:audio/wav;base64," + Convert.ToBase64String(bytes),
            blocks[audio]["audio_url"]!.GetValue<string>()
        );
        // The clip's name reached the provider only as a placeholder.
        Assert.DoesNotContain(secret, body.ToJsonString());
        Assert.StartsWith("[AUDIO: id=", blocks[audio - 1]["text"]!.GetValue<string>());
        Assert.DoesNotContain(
            detector.Texts,
            text => text.Contains("UklGR", StringComparison.Ordinal)
        );
    }

    [Fact]
    public async Task Budget_marker_is_persisted_once_and_later_requests_extend_the_same_prefix()
    {
        using var temp = new TempDirectory();
        await using var provider = new ScriptedResponsesSequenceServer(
            3,
            (index, stream, _) =>
                Reply(stream, new JsonArray(ExternalChannelFixture.Output("reply-" + index)))
        );
        await using var manager = await CreateManager(temp.Path, provider.BaseUri);
        var owner = await manager.CreateNamedAsync("main", "budget", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        // Twelve minutes each, at 100 bytes per second: two exceed the 20-minute budget.
        var first = AudioClipTests.Wav(720, rate: 100);
        var second = AudioClipTests.Wav(720, rate: 50);
        long Version() => owner.Entry.WithState(state => state.HistoryVersion);
        await Turn(owner, Attachment("first.wav", first));
        var appended = Version();
        await Turn(owner, Attachment("second.wav", second));
        // Marking an already-published row is a history rewrite for observers; pure appends
        // keep the version.
        var marked = Version();
        Assert.Equal(appended + 1, marked);
        await Turn(owner);
        Assert.Equal(marked, Version());

        var requests = new List<JsonObject>();
        for (var index = 0; index < 3; index++)
            requests.Add(JsonNode.Parse((await provider.RequestAt(index)).Body)!.AsObject());
        string Audio(JsonObject request) =>
            string.Join(
                ",",
                Messages(request)
                    .SelectMany(item => Blocks(item["content"]))
                    .Where(block => Type(block) == "input_audio")
                    .Select(block => block["audio_url"]!.GetValue<string>()[..30])
            );
        Assert.Equal("data:audio/wav;base64,UklGR", Audio(requests[0])[..27]);
        Assert.Single(
            Messages(requests[1]).SelectMany(item => Blocks(item["content"])),
            block => Type(block) == "input_audio"
        );
        Assert.Contains(
            Messages(requests[1]).SelectMany(item => Blocks(item["content"])),
            block =>
                block["text"]?.GetValue<string>()
                == "[AUDIO: id=\""
                    + AudioIds(owner)[0]
                    + "\", duration=12:00, name=\"first.wav\"] "
                    + ProviderAudioParts.OmittedText
                    + " File: \"/uploads/first.wav\" on Node \"master\"."
        );
        // The marker is written with the second clip's append, once: the third request
        // repeats the second request's input unchanged and only appends to it.
        var before = Messages(requests[1]);
        var after = Messages(requests[2]);
        Assert.True(after.Length > before.Length);
        for (var index = 0; index < before.Length; index++)
            Assert.Equal(before[index].ToJsonString(), after[index].ToJsonString());

        var clips = owner
            .History()
            .SelectMany(row => row["parts"]!.AsArray().OfType<JsonObject>())
            .Where(part => part["audioRef"] is not null)
            .ToArray();
        Assert.Equal(2, clips.Length);
        Assert.Equal("budget", clips[0]["audioRef"]!["omitted"]!.GetValue<string>());
        Assert.Null(clips[1]["audioRef"]!["omitted"]);
        var authority = (await manager.Storage.Authority.ReadRawAsync(owner.Id))!.Document!;
        Assert.Single(
            System.Text.RegularExpressions.Regex.Matches(
                authority.ToJsonString(),
                "\"omitted\":\"budget\""
            )
        );
        // Archive keeps the clip as it arrived.
        Assert.DoesNotContain(
            owner.Archive.ReadMessages(),
            row => row.MessageJson.Contains("\"omitted\"", StringComparison.Ordinal)
        );
    }

    private static string[] AudioIds(SessionOwner owner) =>
        owner
            .History()
            .SelectMany(row => row["parts"]!.AsArray().OfType<JsonObject>())
            .Select(part => part["audioRef"]?["audioId"]?.GetValue<string>())
            .OfType<string>()
            .ToArray();

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Request_bodies_carry_attachment_and_read_audio_over_http_and_websocket(
        bool websocket
    )
    {
        foreach (var kind in new[] { "attachment", "read" })
        {
            using var temp = new TempDirectory();
            await using var wsPeer = websocket ? await WsPeer.StartAsync() : null;
            await using var provider = websocket
                ? null
                : new ScriptedResponsesSequenceServer(
                    1,
                    (_, stream, _) =>
                        Reply(stream, new JsonArray(ExternalChannelFixture.Output("heard")))
                );
            await using var manager = await CreateManager(
                temp.Path,
                wsPeer?.Uri ?? provider!.BaseUri,
                websocket ? "openai-ws" : "openai-responses"
            );
            var owner = await manager.CreateNamedAsync("main", "live-" + kind, null, null);
            owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            var tone = AudioClipTests.Wav(1);
            if (kind == "attachment")
                await Turn(owner, Attachment("tone.wav", tone));
            else
            {
                var path = Path.Combine(temp.Path, "tone.wav");
                await File.WriteAllBytesAsync(path, tone);
                var read = await new WorkspaceTools(temp.Path).ExecuteAsync(
                    new JsonObject
                    {
                        ["name"] = "read",
                        ["args"] = new JsonObject { ["filePath"] = path },
                    },
                    default
                );
                await owner.Registry.Ingress.EnqueueAsync(
                    owner.Id,
                    QueueItem.Prebuilt(
                        new JsonObject
                        {
                            ["role"] = "model",
                            ["parts"] = new JsonArray(
                                new JsonObject
                                {
                                    ["functionCall"] = new JsonObject
                                    {
                                        ["id"] = "call_read_tone",
                                        ["name"] = "read",
                                        ["args"] = new JsonObject { ["filePath"] = path },
                                    },
                                }
                            ),
                        }
                    )
                );
                await owner.Registry.Ingress.EnqueueAsync(
                    owner.Id,
                    QueueItem.Prebuilt(
                        new JsonObject
                        {
                            ["role"] = "tool",
                            ["parts"] = new JsonArray(
                                new JsonObject
                                {
                                    ["functionResponse"] = new JsonObject
                                    {
                                        ["name"] = "read",
                                        ["tool_use_id"] = "call_read_tone",
                                        ["response"] = read,
                                    },
                                }
                            ),
                        }
                    )
                );
                await Turn(owner);
            }
            var body = websocket
                ? wsPeer!.Requests.Single(frame =>
                    frame["type"]?.GetValue<string>() == "response.create"
                )
                : JsonNode.Parse((await provider!.RequestAt(0)).Body)!.AsObject();
            if (websocket)
            {
                Assert.Equal("response.create", body["type"]!.GetValue<string>());
                Assert.Null(body["previous_response_id"]);
            }
            var audio = Messages(body)
                .SelectMany(item => Blocks(item["content"]).Concat(Blocks(item["output"])))
                .Single(block => Type(block) == "input_audio");
            Assert.Equal(
                "data:audio/wav;base64," + Convert.ToBase64String(tone),
                audio["audio_url"]!.GetValue<string>()
            );
            Assert.Equal(Model, body["model"]!.GetValue<string>());
            Save($"{(websocket ? "ws-response-create" : "http")}-{kind}", body);
        }
    }
}
