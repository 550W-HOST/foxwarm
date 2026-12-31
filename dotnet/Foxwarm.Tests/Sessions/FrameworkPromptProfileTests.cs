using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Storage;

namespace Foxwarm.Tests;

/// <summary>
/// The bundled framework prompt carries text for runtimes with and without a master Node in
/// <c>master-node</c> conditions. Each profile renders exactly its own blocks, and every other
/// byte of the template, including the model and runtime conditions, renders as before.
/// </summary>
public sealed class FrameworkPromptProfileTests
{
    private static readonly string[] Models =
    [
        "anthropic/claude-opus-5-5",
        "550a/gpt-6.2-sol",
        "550a/gpt-6.1-terra",
        "local/model",
    ];

    private static Task<string> TemplateAsync() =>
        File.ReadAllTextAsync(
            Path.Combine(VectorFixture.Repository(), "templates", "agents", FrameworkPrompt.FileName)
        );

    // The template as a profile sees it: the other profile's blocks removed, its own unwrapped.
    private static string Profile(string template, bool masterNode)
    {
        var own = masterNode ? "true" : "false";
        var other = masterNode ? "false" : "true";
        var text = Regex.Replace(
            template,
            $"^<foxwarm-if master-node=\"{other}\">\\n(?:.*\\n)*?</foxwarm-if>\\n",
            "",
            RegexOptions.Multiline
        );
        return Regex.Replace(
            text,
            $"^<foxwarm-if master-node=\"{own}\">\\n((?:.*\\n)*?)</foxwarm-if>\\n",
            "$1",
            RegexOptions.Multiline
        );
    }

    [Fact]
    public async Task Each_profile_renders_only_its_own_blocks_and_the_rest_of_the_template_unchanged()
    {
        var template = await TemplateAsync();
        Assert.Contains("master-node=\"false\"", template);
        foreach (var model in Models)
        foreach (var runtime in new[] { ConditionalMemory.FoxwarmRuntime, ExternalRuntimeState.ClaudeCode })
        foreach (var masterNode in new[] { true, false })
        {
            var rendered = ConditionalMemory.FilterConditionalMemorySource(
                template,
                model,
                runtime,
                masterNode
            );
            Assert.DoesNotContain("master-node", rendered);
            Assert.Equal(
                ConditionalMemory.FilterConditionalMemorySource(
                    Profile(template, masterNode),
                    model,
                    runtime
                ),
                rendered
            );
        }
        // Without the argument, a runtime has a master Node.
        Assert.Equal(
            ConditionalMemory.FilterConditionalMemorySource(template, Models[0], masterNode: true),
            ConditionalMemory.FilterConditionalMemorySource(template, Models[0])
        );
    }

    // The section is for models that make these mistakes; for every other model the prompt is the
    // template without it, byte for byte.
    [Fact]
    public async Task Only_DeepSeek_models_get_their_tool_call_section()
    {
        var template = await TemplateAsync();
        var section = Regex.Match(
            template, "^\\n<foxwarm-if model-id=\"\\*deepseek\\*\">\\n((?:.*\\n)*?)</foxwarm-if>\\n", RegexOptions.Multiline
        );
        Assert.True(section.Success);
        var without = template.Remove(section.Index, section.Length);
        foreach (var masterNode in new[] { true, false })
        {
            string Render(string source, string model) =>
                ConditionalMemory.FilterConditionalMemorySource(source, model, masterNode: masterNode);
            foreach (var model in new[] { "command-code/deepseek-v4.1-flash", "cloud/deepseek-v4.1-flash" })
            {
                Assert.Contains(section.Groups[1].Value, Render(template, model));
                Assert.DoesNotContain("foxwarm-if", Render(template, model));
            }
            foreach (var model in Models)
                Assert.Equal(Render(without, model).TrimEnd('\n'), Render(template, model).TrimEnd('\n'));
        }
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public async Task Preview_commands_appear_in_snapshots_only_with_a_configured_domain(bool hosted, bool configured)
    {
        using var temp = new TempDirectory();
        var paths = HostPaths.ForDataRoot(temp.Path, resourceRoot: VectorFixture.Repository());
        var settings = new JsonObject();
        if (configured)
            settings["previewDomain"] = "preview.example.test";
        ConfigurationSources? sources = null;
        if (hosted)
            sources = new(new FileConfigDocuments(paths), settings, p => new(p.DataRoot), new FileInstanceCredentials(temp.Path));
        else
        {
            Directory.CreateDirectory(Path.GetDirectoryName(paths.ConfigPath)!);
            await File.WriteAllTextAsync(paths.ConfigPath, settings.ToJsonString());
        }
        var config = new ModelConfiguration(paths, sources);
        var agents = new AgentCatalog(temp.Path, Path.Combine(temp.Path, "work"));
        var memory = new AgentMemory(
            agents, new Skills(agents, Path.Combine(temp.Path, "skills")),
            FrameworkPrompt.TemplatePath(paths.ResourceRoot), config.Models, masterNode: !hosted, profile: config.PromptProfile
        );
        foreach (var external in new[] { false, true })
        {
            var snapshot = await memory.BuildAsync("main", "main/main", "local/model", externalRuntime: external ? ExternalRuntimeState.ClaudeCode : null);
            Assert.Equal(configured, snapshot.Contains("`ctl node preview <port>`", StringComparison.Ordinal));
            Assert.Equal(configured, snapshot.Contains("`ctl node ports`", StringComparison.Ordinal));
        }
    }

    [Fact]
    public async Task The_web_search_note_reaches_only_models_without_hosted_search()
    {
        using var temp = new TempDirectory();
        var paths = HostPaths.ForDataRoot(temp.Path, resourceRoot: VectorFixture.Repository());
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        await File.WriteAllTextAsync(
            Path.Combine(temp.Path, "state", "models.yaml"),
            "default: local/plain\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:9/v1\n    apiKey: synthetic\n"
                + "    models:\n      - id: plain\n      - id: searching\n        webSearch: true\n"
        );
        var config = new ModelConfiguration(paths);
        var agents = new AgentCatalog(temp.Path, Path.Combine(temp.Path, "work"));
        var memory = new AgentMemory(
            agents, new Skills(agents, Path.Combine(temp.Path, "skills")),
            FrameworkPrompt.TemplatePath(paths.ResourceRoot), config.Models
        );
        const string note = "ctl skill run web-search";
        Assert.Contains(note, await memory.BuildAsync("main", "main/main", "local/plain"));
        Assert.DoesNotContain(note, await memory.BuildAsync("main", "main/main", "local/searching"));
        // Claude Code brings its own tools.
        Assert.DoesNotContain(note, await memory.BuildAsync("main", "main/main", "local/plain", externalRuntime: ExternalRuntimeState.ClaudeCode));
    }

    [Fact]
    public async Task The_operator_layer_follows_simple_mode_and_precedes_installation_and_Agent_text()
    {
        using var temp = new TempDirectory();
        var work = Path.Combine(temp.Path, "work");
        var agents = new AgentCatalog(Path.Combine(temp.Path, "data"), work);
        Directory.CreateDirectory(agents.AgentRoot);
        Directory.CreateDirectory(agents.MemoryDirectory("main"));
        await File.WriteAllTextAsync(Path.Combine(agents.MemoryDirectory("main"), "MEMORY.md"), "OWN");
        await File.WriteAllTextAsync(agents.FrameworkLocalPath, "INSTALLATION");
        var template = Path.Combine(temp.Path, "base.md");
        await File.WriteAllTextAsync(template, "BUNDLED");
        await File.WriteAllTextAsync(Path.Combine(temp.Path, AgentMemory.SimpleModeFileName), "SIMPLE");
        const string addition = """
            DEPLOYMENT
            <foxwarm-if model-id="local/*">
            LOCAL-MODEL
            </foxwarm-if>
            <foxwarm-if runtime="claude-code">
            EXTERNAL
            </foxwarm-if>
            """;
        var memory = new AgentMemory(agents, new Skills(agents, Path.Combine(temp.Path, "skills")),
            template, simpleMode: () => true, operatorPrompt: addition);
        var snapshot = await memory.BuildAsync("main", "main", "local/model", topLevel: true);
        Assert.Contains("<memory_file agent=framework; ownership=inherited>\nDEPLOYMENT\nLOCAL-MODEL", snapshot);
        Assert.Contains("<memory_file agent=framework; ownership=inherited; path=" + AgentMemory.InstallationPromptPath + ">\nINSTALLATION", snapshot);
        Assert.Contains("<memory_file agent=main; ownership=self; path=MEMORY.md>\nOWN", snapshot);
        Assert.DoesNotContain("path=" + template, snapshot);
        Assert.DoesNotContain("EXTERNAL", snapshot);
        var previous = -1;
        foreach (var layer in new[] { "BUNDLED", "SIMPLE", "DEPLOYMENT", "INSTALLATION", "OWN" })
        {
            var index = snapshot.IndexOf(layer, StringComparison.Ordinal);
            Assert.True(index > previous, snapshot);
            previous = index;
        }
        await File.WriteAllTextAsync(agents.FrameworkSystemPath, "REPLACEMENT");
        var child = await memory.BuildAsync("main", "child", "other/model", externalRuntime: ExternalRuntimeState.ClaudeCode);
        Assert.Contains("REPLACEMENT", child);
        Assert.DoesNotContain("BUNDLED", child);
        Assert.DoesNotContain("SIMPLE", child);
        Assert.Contains("DEPLOYMENT", child);
        Assert.DoesNotContain("LOCAL-MODEL", child);
        Assert.Contains("EXTERNAL", child);
        var selected = await memory.BuildAsync("main", "main", "local/model", selection: [], topLevel: true);
        Assert.DoesNotContain("DEPLOYMENT", selected);
        Assert.DoesNotContain("INSTALLATION", selected);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task The_first_main_memory_points_to_the_maintenance_skill_only_with_a_master_Node(bool masterNode)
    {
        using var temp = new TempDirectory();
        var agents = new AgentCatalog(Path.Combine(temp.Path, "data"), Path.Combine(temp.Path, "work"));
        await agents.BootstrapMainMemoryAsync(VectorFixture.Repository());
        var memory = new AgentMemory(
            agents, new Skills(agents, Path.Combine(temp.Path, "skills")), masterNode: masterNode);
        var snapshot = await memory.BuildAsync("main", "main", "local/model", topLevel: true);
        Assert.Contains("path=SOUL.md>", snapshot);
        Assert.Contains("`agent-management`", snapshot);
        Assert.DoesNotContain("foxwarm-if", snapshot);
        Assert.Equal(masterNode, snapshot.Contains("foxwarm-maintenance", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Memory_blocks_carry_relative_paths_for_inherited_subdirectory_and_installation_files()
    {
        using var temp = new TempDirectory();
        var work = Path.Combine(temp.Path, "work");
        var agents = new AgentCatalog(Path.Combine(temp.Path, "data"), work);
        Directory.CreateDirectory(agents.MemoryDirectory("main"));
        await File.WriteAllTextAsync(
            Path.Combine(agents.MemoryDirectory("main"), "MEMORY.md"),
            "MAIN MEMORY"
        );
        await agents.CreateAsync(
            "helper",
            initialMemory: "HELPER MEMORY\n",
            inherit: "main"
        );
        var notes = Path.Combine(agents.MemoryDirectory("helper"), "notes");
        Directory.CreateDirectory(notes);
        await File.WriteAllTextAsync(Path.Combine(notes, "project.md"), "SUBDIRECTORY");
        var docs = Path.Combine(agents.AgentDirectory("helper"), "docs");
        Directory.CreateDirectory(docs);
        await File.WriteAllTextAsync(Path.Combine(docs, "p.md"), "DOC P");
        var nested = Path.Combine(agents.MemoryDirectory("helper"), "memory");
        Directory.CreateDirectory(nested);
        await File.WriteAllTextAsync(Path.Combine(nested, "item.md"), "INNER ITEM");
        if (!OperatingSystem.IsWindows())
            File.CreateSymbolicLink(Path.Combine(notes, "alias.md"), Path.Combine(docs, "p.md"));
        await File.WriteAllTextAsync(agents.FrameworkLocalPath, "INSTALLATION");
        var template = Path.Combine(temp.Path, "base.md");
        await File.WriteAllTextAsync(template, "BUNDLED");
        var skills = new Skills(agents, Path.Combine(temp.Path, "skills"));

        foreach (var masterNode in new[] { true, false })
        {
            var prompt = await new AgentMemory(agents, skills, template, masterNode: masterNode)
                .BuildAsync("helper", "helper/main", "local/model");
            Assert.Contains(
                "<memory_file agent=main; ownership=inherited; path=MEMORY.md>\nMAIN MEMORY\n",
                prompt
            );
            Assert.Contains(
                "<memory_file agent=helper; ownership=self; path=MEMORY.md>\nHELPER MEMORY\n",
                prompt
            );
            Assert.Contains(
                "<memory_file agent=framework; ownership=inherited; path="
                    + AgentMemory.InstallationPromptPath
                    + ">\nINSTALLATION\n",
                prompt
            );
            // The bundled base has no path.
            Assert.Contains(
                "<memory_file agent=framework; ownership=inherited>\nBUNDLED\n",
                prompt
            );
            Assert.DoesNotContain("path=" + template, prompt);
            Assert.Equal(masterNode, prompt.Contains("--- DIRECTORIES ---", StringComparison.Ordinal));

            // A selected prompt file under memory/ is shown relative to the memory directory.
            var selected = await new AgentMemory(
                agents,
                skills,
                template,
                masterNode: masterNode
            ).BuildAsync(
                "helper",
                "helper/main",
                "local/model",
                selection: ["memory/notes/project.md"]
            );
            Assert.Contains(
                "<memory_file agent=helper; ownership=self; path=notes/project.md>\nSUBDIRECTORY\n",
                selected
            );

            // A memory file whose relative name still looks like the memory/ prefix keeps `./`.
            var doublePrefix = await new AgentMemory(
                agents,
                skills,
                template,
                masterNode: masterNode
            ).BuildAsync(
                "helper",
                "helper/main",
                "local/model",
                selection: ["memory/memory/item.md"]
            );
            Assert.Contains(
                "<memory_file agent=helper; ownership=self; path=./memory/item.md>\nINNER ITEM\n",
                doublePrefix
            );

            // A selected non-memory file names the Agent folder in file mode; hosted has no path.
            var folder = await new AgentMemory(
                agents,
                skills,
                template,
                masterNode: masterNode
            ).BuildAsync(
                "helper",
                "helper/main",
                "local/model",
                selection: ["docs/p.md"]
            );
            if (masterNode)
                Assert.Contains(
                    "<memory_file agent=helper; ownership=self; path=$fw_agentdir/docs/p.md>\nDOC P\n",
                    folder
                );
            else
            {
                Assert.Contains("<memory_file agent=helper; ownership=self>\nDOC P\n", folder);
                Assert.DoesNotContain("$fw_agentdir", folder);
                Assert.DoesNotContain("path=docs", folder);
            }

            if (!OperatingSystem.IsWindows())
            {
                // A selected symlink is not readable through ctl memory, so it gets no path.
                var linkedSelected = await new AgentMemory(
                    agents,
                    skills,
                    template,
                    masterNode: masterNode
                ).BuildAsync(
                    "helper",
                    "helper/main",
                    "local/model",
                    selection: ["memory/notes/alias.md"]
                );
                Assert.Contains(
                    "<memory_file agent=helper; ownership=self>\nDOC P\n",
                    linkedSelected
                );
                Assert.DoesNotContain("path=", linkedSelected);
            }
        }

        // Without the installation file there is no block and no path; a non-regular file
        // (a symlink) is not editable and gets no path either.
        File.Delete(agents.FrameworkLocalPath);
        var withoutLocal = await new AgentMemory(agents, skills, template, masterNode: false)
            .BuildAsync("helper", "helper/main", "local/model");
        Assert.DoesNotContain(AgentMemory.InstallationPromptPath, withoutLocal);
        if (!OperatingSystem.IsWindows())
        {
            var target = Path.Combine(temp.Path, "local-target.md");
            await File.WriteAllTextAsync(target, "LINKED");
            File.CreateSymbolicLink(agents.FrameworkLocalPath, target);
            var linked = await new AgentMemory(agents, skills, template, masterNode: false)
                .BuildAsync("helper", "helper/main", "local/model");
            Assert.Contains("LINKED", linked);
            Assert.DoesNotContain(AgentMemory.InstallationPromptPath, linked);
        }
    }

    [Fact]
    public async Task Retained_editable_framework_copies_show_their_relative_paths()
    {
        using var temp = new TempDirectory();
        var work = Path.Combine(temp.Path, "work");
        var agents = new AgentCatalog(Path.Combine(temp.Path, "data"), work);
        Directory.CreateDirectory(agents.MemoryDirectory("main"));
        await File.WriteAllTextAsync(
            Path.Combine(agents.MemoryDirectory("main"), FrameworkPrompt.FileName),
            "MAIN COPY"
        );
        var template = Path.Combine(temp.Path, "base.md");
        await File.WriteAllTextAsync(template, "BUNDLED");
        var skills = new Skills(agents, Path.Combine(temp.Path, "skills"));

        var mainCopy = await new AgentMemory(agents, skills, template).BuildAsync(
            "main",
            "main/main",
            "local/model"
        );
        Assert.Contains(
            "<memory_file agent=main; ownership=self; path=00_SYSTEM.md>\nMAIN COPY\n",
            mainCopy
        );
        Assert.DoesNotContain("BUNDLED", mainCopy);

        await File.WriteAllTextAsync(agents.FrameworkSystemPath, "ROOT COPY");
        foreach (var masterNode in new[] { true, false })
        {
            var rootCopy = await new AgentMemory(agents, skills, template, masterNode: masterNode)
                .BuildAsync("main", "main/main", "local/model");
            Assert.Contains(
                "<memory_file agent=framework; ownership=inherited; path=agents/00_SYSTEM.md>\nROOT COPY\n",
                rootCopy
            );
            Assert.DoesNotContain("BUNDLED", rootCopy);
        }
    }

    [Fact]
    public async Task Without_a_master_Node_the_prompt_keeps_relative_paths_and_names_no_Main_local_folders()
    {
        using var temp = new TempDirectory();
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(Path.Combine(work, "agents"));
        var agents = new AgentCatalog(Path.Combine(temp.Path, "data"), work);
        Directory.CreateDirectory(agents.MemoryDirectory("main"));
        await File.WriteAllTextAsync(
            Path.Combine(agents.MemoryDirectory("main"), "MEMORY.md"),
            "AGENT-MEMORY\n<foxwarm-if master-node=\"false\">\nHOSTED-ONLY\n</foxwarm-if>\n"
        );
        var template = Path.Combine(temp.Path, "template.md");
        await File.WriteAllTextAsync(template, "BUNDLED-BASE");
        var skills = new Skills(agents, Path.Combine(temp.Path, "skills"));

        var file = await new AgentMemory(agents, skills, template).BuildAsync(
            "main",
            "main/main",
            "local/model"
        );
        Assert.Contains(
            "<memory_file agent=framework; ownership=inherited>\nBUNDLED-BASE\n",
            file
        );
        Assert.Contains(
            "<memory_file agent=main; ownership=self; path=MEMORY.md>\nAGENT-MEMORY\n",
            file
        );
        Assert.Contains("--- DIRECTORIES ---\n- agent_folder: " + agents.AgentDirectory("main"), file);
        Assert.DoesNotContain("HOSTED-ONLY", file);

        var hosted = await new AgentMemory(agents, skills, template, masterNode: false).BuildAsync(
            "main",
            "main/main",
            "local/model"
        );
        Assert.Contains(
            "<memory_file agent=framework; ownership=inherited>\nBUNDLED-BASE\n",
            hosted
        );
        Assert.Contains(
            "<memory_file agent=main; ownership=self; path=MEMORY.md>\nAGENT-MEMORY\nHOSTED-ONLY\n",
            hosted
        );
        Assert.DoesNotContain("agent_folder", hosted);
        Assert.DoesNotContain("DIRECTORIES", hosted);
        Assert.DoesNotContain(temp.Path, hosted);
        Assert.EndsWith("</memory_file>", hosted);
    }
}
