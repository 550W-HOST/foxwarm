using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

public sealed class CtlCommandTests
{
    private static JsonObject Args(string command, JsonObject? values = null)
    {
        var args = new JsonObject { ["command"] = command };
        if (values is not null)
            args["values"] = values;
        return args;
    }

    private static CtlTarget Target(string command, JsonObject? values = null) =>
        Assert.IsType<CtlTarget>(CtlParser.Parse(Args(command, values)));

    private static CtlError Error(string command, JsonObject? values = null) =>
        Assert.IsType<CtlError>(CtlParser.Parse(Args(command, values)));

    [Fact]
    public void Runtime_copy_applies_to_usage_without_changing_the_shared_command()
    {
        var (_, commands, _) = CtlRegistry.Load(
            """
            {"version":1,"nouns":[{"name":"sample","summary":"Sample"}],"commands":[{
              "path":"sample read","ingress":["model"],"target":{"source":"builtin","name":"read"},
              "summary":"Local","help":"Local details","params":[{"name":"path","type":"string","help":"Local file"}],
              "withoutMaster":{"summary":"Stored","help":"Stored details","params":{"path":"Stored file"}}
            }]}
            """
        );
        var command = commands.Single().View("model");
        var stored = CtlHelp.Command(command.ForRuntime(false));
        Assert.Contains("Stored details", stored);
        Assert.Contains("Stored file", stored);
        Assert.DoesNotContain("Local", stored);
        var local = CtlHelp.Command(command.ForRuntime(true));
        Assert.Contains("Local details", local);
        Assert.Contains("Local file", local);
        Assert.DoesNotContain("Stored", local);
    }

    [Fact]
    public void Words_split_like_a_shell_without_expansion()
    {
        var target = Target(
            "ctl memory write 'notes/a b.md' \"say \\\"hi\\\" \\\\ $HOME\" "
        );
        Assert.Equal("builtin", target.Source);
        Assert.Equal("write_memory", target.Name);
        Assert.Equal("notes/a b.md", target.Args["filePath"]!.GetValue<string>());
        Assert.Equal("say \"hi\" \\ $HOME", target.Args["content"]!.GetValue<string>());
        Assert.Equal(
            "a;b|c",
            Target("memory read a\\;b'|'c").Args["filePath"]!.GetValue<string>()
        );
        foreach (var shell in new[] { "session list | head", "session list; ls", "session list &", "memory read <x", "memory read $(id)", "memory read `id`" })
            Assert.Contains("not a shell", Error(shell).Message);
        Assert.Contains("Unterminated", Error("memory read 'open").Message);
    }

    // Inside double quotes `\"`, `\\`, `` \` `` and `\$` are the bare character, as in a POSIX
    // shell; every other backslash stays. Words and whole quoted rest text read alike.
    [Theory]
    [InlineData(@"has \`x=1\`", "has `x=1`")]
    [InlineData(@"\$HOME \$(id)", "$HOME $(id)")]
    [InlineData(@"\n \d+ \t \' C:\work\a", @"\n \d+ \t \' C:\work\a")]
    [InlineData(@"a\\`b \\$c", @"a\`b \$c")]
    [InlineData("line \\\nnext", "line \\\nnext")]
    public void Double_quotes_take_shell_escapes(string quoted, string expected)
    {
        var word = Target("memory write a.md \"" + quoted + "\"");
        Assert.Equal(expected, word.Args["content"]!.GetValue<string>());
        var rest = Target("channel send t \"" + quoted + "\"");
        Assert.Equal(expected, rest.Args["message"]!.GetValue<string>());
    }

    [Theory]
    [InlineData(@"a \` b \$ c \\` d \\$")]
    [InlineData("\"\\`x\\`\"")]
    [InlineData("'\\$x'")]
    [InlineData("word\n")]
    public void Generated_commands_read_back_unchanged(string text)
    {
        foreach (var (builtin, args, name) in new[]
        {
            ("send_to_channel", new JsonObject { ["channelTargetId"] = "t", ["message"] = text }, "message"),
            ("write_memory", new JsonObject { ["filePath"] = text, ["content"] = text }, "filePath"),
        })
        {
            var written = CtlCommandText.For(builtin, args);
            Assert.Equal(text, Target(written).Args[name]!.GetValue<string>());
        }
    }

    // An unquoted word starting with a drive path keeps its backslashes; other words still escape.
    [Theory]
    [InlineData(@"C:\work\a", @"C:\work\a")]
    [InlineData(@"z:\Temp\", @"z:\Temp\")]
    [InlineData(@"C:\\work\\a", @"C:\\work\\a")]
    [InlineData(@"C:\work\'a b'", @"C:\work\a b")]
    [InlineData(@"C:\work\""q\""\\x""", @"C:\work\q""\x")]
    [InlineData(@"--target-path=D:\out\b.txt", @"D:\out\b.txt")]
    [InlineData(@"'C:\Program Files\x'", @"C:\Program Files\x")]
    [InlineData(@"C:work\a", "C:worka")]
    [InlineData(@"C:/work\a", "C:/worka")]
    [InlineData(@"xC:\work\a", "xC:worka")]
    [InlineData(@"\C:\work", "C:work")]
    public void Drive_paths_keep_their_backslashes(string word, string expected)
    {
        var target = Target("node copy master a.txt win " + word);
        Assert.Equal(expected, target.Args["targetPath"]!.GetValue<string>());
    }

    [Fact]
    public void Drive_paths_still_reject_shell_operators()
    {
        Assert.Contains("not a shell", Error(@"node copy master a.txt win C:\a|b").Message);
        Assert.Contains("not a shell", Error(@"node copy master a.txt win C:\a;b").Message);
    }

    [Fact]
    public void Values_bind_only_whole_at_name_arguments_and_must_all_be_used()
    {
        var text = "line one\nline two";
        var bound = Target("memory write notes.md @body", new() { ["body"] = text });
        Assert.Equal(text, bound.Args["content"]!.GetValue<string>());
        Assert.Equal(
            "@literal",
            Target("memory read @@literal").Args["filePath"]!.GetValue<string>()
        );
        Assert.Equal(
            "x@y",
            Target("memory read x@y").Args["filePath"]!.GetValue<string>()
        );
        Assert.Contains("values.missing", Error("memory read @missing").Message);
        Assert.Contains("not a valid @name", Error("memory read @bad.name").Message);
        Assert.Contains(
            "Unused values: extra",
            Error("memory read a.md", new() { ["extra"] = 1 }).Message
        );
        var fromJson = CtlParser.Parse(
            new JsonObject
            {
                ["command"] = "memory write a.md --content=@body",
                ["valuesJson"] = "{\"body\":\"json text\"}",
            }
        );
        Assert.Equal(
            "json text",
            Assert.IsType<CtlTarget>(fromJson).Args["content"]!.GetValue<string>()
        );
        Assert.IsType<CtlError>(
            CtlParser.Parse(
                new JsonObject
                {
                    ["command"] = "memory read a.md",
                    ["values"] = new JsonObject(),
                    ["valuesJson"] = "{}",
                }
            )
        );
        // Bound values are checked against the parameter type, never coerced.
        Assert.Contains(
            "bound value is a number",
            Error("memory write a.md @body", new() { ["body"] = 3 }).Message
        );
    }

    // Rest text that is exactly one quoted string is unquoted by the lexer's quote rules; any
    // other rest text is kept as written.
    [Theory]
    [InlineData("channel send t \"a b\"", "a b")]
    [InlineData("channel send t 'a \"b\" \\n'", "a \"b\" \\n")]
    [InlineData("channel send t \"say \\\"hi\\\" \\\\ \\n $HOME | x\"", "say \"hi\" \\ \\n $HOME | x")]
    [InlineData("channel send t \"line one\nline two\"", "line one\nline two")]
    [InlineData("channel send t \"a b\"  \n", "a b")]
    [InlineData("channel send t \"\"", "")]
    [InlineData("channel send --channel-target-id t \"a b\"", "a b")]
    [InlineData("channel send t -- \"--a b\"", "--a b")]
    [InlineData("channel send --channel-target-id t -- 'a b'", "a b")]
    [InlineData("channel send t Hello \"world\"", "Hello \"world\"")]
    [InlineData("channel send t \"a\" b", "\"a\" b")]
    [InlineData("channel send t \"a\"b", "\"a\"b")]
    [InlineData("channel send t \"a\" \"b\"", "\"a\" \"b\"")]
    [InlineData("channel send t \"open", "\"open")]
    [InlineData("channel send t \"open\\\"", "\"open\\\"")]
    [InlineData("channel send t 'open", "'open")]
    [InlineData("channel send t @@x", "@x")]
    [InlineData("channel send t \"@@x\"", "@x")]
    [InlineData("channel send t \"@alice hi\"", "@alice hi")]
    [InlineData("image generate --image-ids img1 'a red fox'", "a red fox")]
    [InlineData("timer create --after-seconds 5 \"wake up\"", "wake up")]
    public void Rest_text_that_is_one_quoted_string_is_unquoted(string command, string expected)
    {
        var target = Target(command);
        var name = target.Name switch
        {
            "generate_image" => "prompt",
            _ => "message",
        };
        Assert.Equal(expected, target.Args[name]!.GetValue<string>());
        if (target.Name == "send_to_channel")
            Assert.Equal("t", target.Args["channelTargetId"]!.GetValue<string>());
    }

    [Fact]
    public void Rest_text_binds_at_name_and_keeps_quotes_for_users()
    {
        var bound = Target("channel send t @m", new() { ["m"] = "\"quoted\" text" });
        Assert.Equal("\"quoted\" text", bound.Args["message"]!.GetValue<string>());
        Assert.Equal(
            "bound",
            Target("channel send t \"@m\"", new() { ["m"] = "bound" }).Args["message"]!.GetValue<string>()
        );
        var external = Assert.IsType<CtlTarget>(
            CtlParser.Parse(Args("session send s1 \"a b\""), "external")
        );
        Assert.Equal("a b", external.Args["message"]!.GetValue<string>());
        // Generated commands still read back unchanged when the text itself is one quoted string.
        foreach (var text in new[] { "\"hi\"", "'a b' ", "plain \"x\"" })
        {
            var written = CtlCommandText.For(
                "send_to_channel",
                new JsonObject { ["channelTargetId"] = "t", ["message"] = text }
            );
            Assert.Equal(text, Target(written).Args["message"]!.GetValue<string>());
        }
        // User commands keep the raw text, quotes included.
        var btw = Assert.IsType<CtlUser>(CtlParser.ParseUser("/btw", "\"x y\""));
        Assert.Equal("\"x y\"", btw.Text("message"));
        var timer = Assert.IsType<CtlUser>(CtlParser.ParseUser("/timer", "create --after-seconds 5 'x'"));
        Assert.Equal("'x'", timer.Text("message"));
    }

    // A boolean flag with a constant (`--all-agents`) fills the same argument as `--agent`.
    [Fact]
    public void Constant_flags_fill_their_argument_exclusively_and_read_back()
    {
        Assert.Equal(
            "*",
            Target("history recall --vector-query x --all-agents").Args["agentName"]!.GetValue<string>()
        );
        Assert.False(Target("history recall --vector-query x --no-all-agents").Args.ContainsKey("agentName"));
        Assert.Contains(
            "`--agent` and `--all-agents` cannot be combined",
            Error("history recall --vector-query x --agent beta --all-agents").Message
        );
        foreach (var agent in new[] { "*", "beta" })
        {
            var written = CtlCommandText.For(
                "recall",
                new JsonObject { ["vector_query"] = "x", ["agentName"] = agent }
            );
            Assert.Equal(agent, Target(written).Args["agentName"]!.GetValue<string>());
            Assert.Equal(agent == "*", written.Contains("--all-agents"));
        }
    }

    // Selection intent is read from the command words, even when the call is invalid.
    [Theory]
    [InlineData("node select box", null, true)]
    [InlineData("node select box", "values-json", true)]
    [InlineData("node select box", "extra-key", true)]
    [InlineData("node select", null, true)]
    [InlineData("tool call builtin:node --args @a", "unused", true)]
    [InlineData("tool call builtin:node --args @a", "values-json", true)]
    [InlineData("tool call --source builtin --name node --args='{\"action\":\"select\"}' --bogus", null, true)]
    [InlineData("tool call builtin:node --args @list", "unused", false)]
    [InlineData("node list --bogus", null, false)]
    [InlineData("tool call node:box/node --args @a", "unused", false)]
    [InlineData("tool call mcp:srv/node --args @a", null, false)]
    public void Node_selection_intent_survives_invalid_calls(string command, string? damage, bool selects)
    {
        var args = Args(
            command,
            new()
            {
                ["a"] = new JsonObject { ["action"] = "select", ["nodeId"] = "box" },
                ["list"] = new JsonObject { ["action"] = "list" },
            }
        );
        if (!command.Contains('@'))
            args.Remove("values");
        else if (!command.Contains("@list"))
            args["values"]!.AsObject().Remove("list");
        else
            args["values"]!.AsObject().Remove("a");
        if (damage == "unused")
            args["values"]!["unused"] = 1;
        if (damage == "values-json")
        {
            args.Remove("values");
            args["valuesJson"] = "{";
        }
        if (damage == "extra-key")
            args["unexpected"] = true;
        Assert.Equal(selects, CtlParser.SelectsNode(args));
    }

    // Recovery reads identities and --args with the parser's option and @name rules.
    [Theory]
    [InlineData("tool call @id --args @a", """{"id":"builtin:node","a":{"action":"select"},"unused":1}""", true)]
    [InlineData("tool call --source @source --name @name --args @a", """{"source":"builtin","name":"node","a":{"action":"select"},"unused":1}""", true)]
    [InlineData("tool call --tool-id=@id --args=@a", """{"id":"builtin:node","a":{"action":"select"},"unused":1}""", true)]
    [InlineData("tool call @id --args @a", """{"id":"mcp:srv/node","a":{"action":"select"},"unused":1}""", false)]
    [InlineData("tool call @id --args @a", """{"id":"builtin:node","a":{"action":"list"},"unused":1}""", false)]
    [InlineData("tool call mcp:srv/read \"--tool-id=builtin:node\" --args @a", """{"a":{"action":"select"}}""", false)]
    [InlineData("tool call mcp:srv/read '--source' builtin --args @a", """{"a":{"action":"select"}}""", false)]
    [InlineData("tool call @missing --args @a", """{"a":{"action":"select"}}""", true)]
    [InlineData("tool call @missing --args @a", """{"a":{"action":"list"}}""", false)]
    [InlineData("tool call --source builtin --name @missing --args @a", """{"a":{"action":"select"}}""", true)]
    [InlineData("tool call --source node --name @missing --args @a", """{"a":{"action":"select"}}""", false)]
    [InlineData("tool call builtin:node --args @missing", """{"unused":1}""", true)]
    [InlineData("tool call @missing --args @missing2", """{"unused":1}""", false)]
    [InlineData("tool call builtin:node --args @a --bogus", """{"a":{"action":"select"}}""", true)]
    [InlineData("tool call -- builtin:node --args", """{"unused":1}""", false)]
    public void Node_selection_intent_binds_identities_like_the_parser(string command, string values, bool selects)
    {
        var args = Args(command, JsonNode.Parse(values)!.AsObject());
        Assert.IsType<CtlError>(CtlParser.Parse(args));
        Assert.Equal(selects, CtlParser.SelectsNode(args));
    }

    // The same corpus is checked by the WebUI display parser (packages/webui/test/ctlCall.test.mjs).
    [Fact]
    public void Conformance_corpus_matches_the_parser()
    {
        var corpus = JsonNode.Parse(
            File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Tools", "Fixtures", "ctl-conformance.json"))
        )!;
        foreach (var item in corpus["cases"]!.AsArray())
        {
            var args = new JsonObject { ["command"] = item!["command"]!.DeepClone() };
            if (item["values"] is JsonObject values)
                args["values"] = values.DeepClone();
            JsonNode? actual = CtlParser.Parse(args) switch
            {
                CtlTarget target => new JsonObject
                {
                    ["toolId"] = target.Source + ":" + target.Name,
                    ["args"] = target.Args.DeepClone(),
                },
                CtlCall call => call.Descriptor.DeepClone(),
                _ => null,
            };
            Assert.True(
                JsonNode.DeepEquals(item["descriptor"], actual),
                item["command"] + " => " + actual?.ToJsonString()
            );
        }
    }

    [Fact]
    public void Hidden_memory_edit_flag_aliases_parse_without_appearing_in_help_or_usage()
    {
        var alias = Target("memory edit MEMORY.md --old a --new b");
        Assert.Equal("a", alias.Args["oldText"]!.GetValue<string>());
        Assert.Equal("b", alias.Args["newText"]!.GetValue<string>());
        var mixed = Target("memory edit MEMORY.md --old-text a --new b");
        Assert.Equal("a", mixed.Args["oldText"]!.GetValue<string>());
        Assert.Equal("b", mixed.Args["newText"]!.GetValue<string>());
        Assert.Contains(
            "is given more than once",
            Error("memory edit MEMORY.md --old a --old-text b --new c").Message
        );
        var command = CtlRegistry.Find("memory", "edit")!;
        var help = CtlHelp.Command(command);
        var synopsis = CtlHelp.Synopsis(command, compact: false);
        var compact = CtlHelp.Synopsis(command, compact: true);
        foreach (var text in new[] { help, synopsis, compact })
        {
            Assert.DoesNotContain("--old ", text);
            Assert.DoesNotContain("--new ", text);
        }
        Assert.Contains("--old-text", help);
        Assert.Contains("--new-text", help);
        var written = CtlCommandText.For("edit_memory", alias.Args);
        Assert.Contains("--old-text", written);
        Assert.Contains("--new-text", written);
        Assert.DoesNotContain("--old ", written);
        Assert.DoesNotContain("--new ", written);
    }

    [Fact]
    public async Task Registry_commands_target_registered_builtins_with_their_declared_arguments()
    {
        await using var f = await ScriptFixture.Create();
        var registered = f
            .Manager.ToolRegistry.Entries.ToDictionary(
                entry => entry.Definition["name"]!.GetValue<string>(),
                StringComparer.Ordinal
            );
        registered.Add("list_connections", new(ConnectionTools.ListDefinition(), "builtin", false, null!));
        // Model commands call their target with these arguments; commands of other ingresses only
        // name the capability their own dispatch is checked as.
        foreach (
            var command in CtlRegistry
                .Commands.Where(command => command.Local is null && command.Available("model"))
                .Select(command => command.View("model"))
        )
        {
            Assert.True(registered.TryGetValue(command.Name!, out var entry), command.Path);
            Assert.Equal(entry!.Source, command.Source);
            var schema = entry.Definition["parameters"] as JsonObject ?? new JsonObject();
            var properties = schema["properties"] as JsonObject ?? new JsonObject();
            foreach (var parameter in command.Parameters)
            {
                // A Node tool's command takes its target Node from `nodeId`, not a tool argument.
                if (command.Source == "node" && parameter.Arg == "nodeId")
                    continue;
                // A dotted Arg names a field of an object argument.
                var path = parameter.Arg.Split('.');
                Assert.True(properties.ContainsKey(path[0]), command.Path + " " + parameter.Arg);
                if (path.Length > 1)
                    Assert.True(
                        (properties[path[0]]?["properties"] as JsonObject)?.ContainsKey(path[1]) == true,
                        command.Path + " " + parameter.Arg
                    );
            }
            foreach (var key in command.Fixed ?? [])
                Assert.True(properties.ContainsKey(key.Key), command.Path + " " + key.Key);
            foreach (var required in (schema["required"] as JsonArray ?? []).Select(value => value!.GetValue<string>()))
                Assert.True(
                    command.Fixed?.ContainsKey(required) == true
                        || command.Parameters.Any(parameter => parameter.Arg == required && parameter.Required),
                    command.Path + " leaves required " + required + " optional"
                );
        }
        // Every builtin outside the native default set has a specific command, so none is
        // reachable only through `tool call`.
        var uncovered = registered
            .Values.Where(entry =>
                entry.Source == "builtin"
                && !entry.DefaultInject
                && !CtlRegistry.ForTarget("builtin", entry.Definition["name"]!.GetValue<string>()).Any()
            )
            .Select(entry => entry.Definition["name"]!.GetValue<string>())
            .Order(StringComparer.Ordinal)
            .ToArray();
        Assert.Empty(uncovered);
    }

    [Fact]
    public async Task Desktop_access_is_discovered_as_a_model_command()
    {
        await using var f = await ScriptFixture.Create();
        var result = await Run(Executor(f), "ctl", Args("tool search desktop_request_access --source builtin"));
        var output = SessionWait.Text(result.Response!["output"])!;
        Assert.Contains("node request-windows", output);
        Assert.DoesNotContain("builtin:desktop_request_access", output);
    }

    private static SessionToolExecutor Executor(ScriptFixture f)
    {
        var tools = new SessionToolExecutor(new WorkspaceTools(f.Work), f.Owner, f.Manager, f.Manager.ToolRegistry);
        tools.BeginTurn();
        return tools;
    }

    [Theory]
    [InlineData("- {action: deny, op: env.read, node: master}\n- {action: allow, op: env.write}")]
    [InlineData("- {action: deny, tool: {source: builtin, name: export_agent}}")]
    public async Task Agent_export_respects_operation_and_capability_rules_before_freezing(string rules)
    {
        await using var f = await ScriptFixture.Create();
        await f.Manager.Authorization.InstallAsync(Encoding.UTF8.GetBytes("version: 1\ndefaultAction: allow\nrules:\n" + rules + "\n"), default);
        using var temp = new TempDirectory();
        var path = Path.Combine(temp.Path, "output");
        var args = Args($"agent export {f.Owner.Agent} --out @out", new JsonObject { ["out"] = path });
        var denied = await Run(Executor(f), "ctl", args);
        Assert.NotNull(denied.Response!.FailureMessage());
        Assert.False(f.Manager.AgentMetadata.FrozenForTransfer(f.Owner.Agent));
        Assert.False(Directory.Exists(path));
    }

    private static async Task<TurnToolExecution> Run(SessionToolExecutor tools, string name, JsonObject args) =>
        await tools.ExecuteAttributedAsync(
            new JsonObject { ["id"] = Guid.NewGuid().ToString("N"), ["name"] = name, ["args"] = args },
            default
        );

    [Fact]
    public async Task Node_list_filters_visible_rows_before_the_cap_and_keeps_protocol_problems()
    {
        await using var f = await ScriptFixture.Create();
        var tools = Executor(f);
        var registry = f.Manager.Nodes.Registry;
        for (var i = 0; i < 100; i++)
            registry.Create($"client-{i}");
        foreach (var (id, version) in new[] { ("lab-a", 3), ("lab-b", 999), ("lab-hidden", 3) })
        {
            var credential = registry.Create(id);
            var registration = new JsonObject
            {
                ["nodeType"] = "workstation",
                ["capabilities"] = new JsonObject { ["tools"] = new JsonArray() },
                ["nodeProtocol"] = new JsonObject { ["min"] = version, ["max"] = version },
            };
            registry.Touch(
                id,
                credential["authToken"]!.GetValue<string>(),
                registration,
                Foxwarm.Nodes.NodeConnectionHub.Protocol(registration)
            );
        }
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes("version: 1\nrules:\n- {action: deny, node: {exact: lab-hidden}}\n"),
            default
        );
        async Task<JsonObject> List(string options) =>
            (await Run(tools, "ctl", Args("node list " + options))).Response!.AsObject();

        var all = await List("");
        Assert.Equal(100, all["nodes"]!.AsArray().Count);
        var result = await List("--query ORKsta --availability offline");
        var rows = result["nodes"]!.AsArray();
        Assert.Equal(new[] { "lab-a", "lab-b" }, rows.Select(row => SessionWait.Text(row!["id"])));
        Assert.False(rows[0]!.AsObject().ContainsKey("protocolCompatibility"));
        Assert.Equal("upgrade-required", SessionWait.Text(rows[1]!["protocolCompatibility"]!["status"]));
        var empty = await List("--query lab --availability ready");
        Assert.Empty(empty["nodes"]!.AsArray());
        Assert.Equal("master", SessionWait.Text(empty["currentNode"]));
        Assert.True(JsonNode.DeepEquals(all["providers"], empty["providers"]));
        Assert.Empty((await List("--query lab-hidden"))["nodes"]!.AsArray());
        Assert.Equal(100, (await List("--query AUTHENTICATED"))["nodes"]!.AsArray().Count);
        _ = Error("node list --availability online");
    }

    [Fact]
    public async Task Recall_guesses_fail_with_search_options_only_when_the_command_is_visible()
    {
        await using var f = await ScriptFixture.Create();
        async Task<string> Failure(string command)
        {
            var result = await f.Call("ctl", Args(command));
            return Assert.IsType<string>(result.FailureMessage());
        }

        // Check the diagnostic itself, before the appended usage lists all the options.
        foreach (var guess in new[] { "--literal text", "--literal-query=text", "--query text" })
        {
            var first = (await Failure("history recall " + guess)).Split('\n')[0];
            Assert.Contains("--text-query", first);
            Assert.Equal(guess == "--query text", first.Contains("--vector-query"));
        }
        Assert.Contains("--limit", (await Failure("history recall --count 3")).Split('\n')[0]);
        Assert.DoesNotContain("--text-query", await Failure("session view --query text"));

        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes("version: 1\nrules: [{tool: recall, action: deny}]\n"),
            default
        );
        var hidden = await Failure("history recall --query text");
        Assert.DoesNotContain("--text-query", hidden);
        Assert.DoesNotContain("--vector-query", hidden);
    }

    [Fact]
    public async Task Copy_conflicts_use_the_callers_syntax_and_require_explicit_replacement()
    {
        await using var f = await ScriptFixture.Create();
        var target = Path.Combine(f.Work, "target file");
        await File.WriteAllTextAsync(Path.Combine(f.Work, "source"), "new");
        await File.WriteAllTextAsync(target, "old");
        const string command = "node copy master source master './target file'";
        var conflict = (await f.Call("ctl", Args(command))).FailureMessage();
        Assert.Contains("--overwrite", conflict);
        Assert.DoesNotContain("overwrite=true", conflict);
        var script = await f.Call("run_script", new JsonObject
        {
            ["code"] = """
                try:
                    ctl("node copy master source master './target file'")
                except RuntimeError as e:
                    hint = str(e)
                try:
                    call_tool('copy_between_nodes', {'sourceNode': 'master', 'sourcePath': 'source', 'targetNode': 'master', 'targetPath': './target file'})
                except RuntimeError as e:
                    return [hint, str(e)]
                """,
        });
        Assert.Null(script["error"]);
        var errors = script["result"]!.AsArray();
        Assert.Equal(conflict, errors[0]!.GetValue<string>());
        Assert.Contains("overwrite=true", errors[1]!.GetValue<string>());
        Assert.DoesNotContain("--overwrite", errors[1]!.GetValue<string>());
        Assert.Equal("old", await File.ReadAllTextAsync(target));

        var copied = await f.Call("ctl", Args(command + " --overwrite"));
        Assert.Null(copied["error"]);
        Assert.DoesNotContain("--overwrite", copied.ToJsonString());
        Assert.Equal("new", await File.ReadAllTextAsync(target));
    }

    [Fact]
    public async Task Help_and_discovery_follow_each_target_policy_and_targets_keep_their_checks()
    {
        await using var f = await ScriptFixture.Create();
        var tools = Executor(f);
        var help = SessionWait.Text((await Run(tools, "ctl", Args("help"))).Response!["output"])!;
        Assert.Contains("memory", help);
        Assert.Contains("timer", help);
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(
                """
                version: 1
                rules:
                - id: no-memory
                  action: deny
                  tool: {source: builtin, name: [read_memory, write_memory, edit_memory, delete_memory, apply_patch_memory]}
                - id: no-timer-create
                  action: deny
                  tool: {source: builtin, name: create_timer}
                - id: retired
                  action: allow
                  tool: {source: builtin, name: search_tools}
                """
            ),
            default
        );
        var filtered = SessionWait.Text((await Run(tools, "ctl", Args("help"))).Response!["output"])!;
        Assert.DoesNotContain("\n  memory", filtered);
        Assert.Contains("\n  timer", filtered);
        var timer = SessionWait.Text((await Run(tools, "ctl", Args("timer"))).Response!["output"])!;
        Assert.DoesNotContain("timer create", timer);
        Assert.Contains("timer list", timer);
        var hidden = await Run(tools, "ctl", Args("timer create --help"));
        Assert.NotNull(hidden.Response!.FailureMessage());
        // A command that exists but is hidden is reported as unavailable, not unknown, with the
        // noun's visible commands.
        var unavailable = hidden.Response!.FailureMessage()!;
        Assert.StartsWith("`timer create` is not available to this Session.", unavailable);
        Assert.Contains("timer list", unavailable);
        Assert.StartsWith(
            "No `memory` commands are available to this Session.",
            SessionWait.Text((await Run(tools, "ctl", Args("memory --help"))).Response!.FailureMessageNode())
        );
        Assert.StartsWith(
            "`timer create` is not available to this Session.",
            SessionWait.Text((await Run(tools, "ctl", Args("timer create --bogus"))).Response!.FailureMessageNode())
        );
        Assert.DoesNotContain("mean `timer create`", hidden.Response!.FailureMessage());
        var misspelled = SessionWait.Text((await Run(tools, "ctl", Args("timer creat"))).Response!.FailureMessageNode())!;
        Assert.DoesNotContain("`timer create`", misspelled);
        Assert.Contains(
            "`timer list`",
            SessionWait.Text((await Run(tools, "ctl", Args("timer lst"))).Response!.FailureMessageNode())
        );
        var denied = await Run(tools, "ctl", Args("memory read MEMORY.md"));
        Assert.Equal("tool_authorization_denied", denied.Response!.FailureCode());
        Assert.Equal("read_memory", SessionWait.Text(denied.Target!["name"]));
        var discovered = SessionWait.Text((await Run(tools, "ctl", Args("tool search memory --source builtin --limit 50"))).Response!["output"])!;
        Assert.DoesNotContain("memory read", discovered);
        Assert.Contains("timer list", SessionWait.Text((await Run(tools, "ctl", Args("tool search timer --source builtin --limit 50"))).Response!["output"])!);
        Assert.DoesNotContain("timer create", SessionWait.Text((await Run(tools, "ctl", Args("tool search timer --source builtin --limit 50"))).Response!["output"])!);
        // A rule naming the removed discovery builtin loads, with a warning, and matches nothing.
        var policy = ToolAuthorizationYaml.Parse(
            Encoding.UTF8.GetBytes("version: 1\nrules:\n- action: allow\n  tool: search_tools\n")
        );
        Assert.Contains(policy.Warnings, warning => warning.Contains("search_tools"));
        Assert.True(f.Manager.ToolVisible(f.Owner, "builtin", "ctl"));
    }
}
