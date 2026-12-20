using System.Collections;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Foxwarm;

// The validated `run` block of a runnable skill: an entry ToolScript inside the skill directory,
// a one-line effect for the catalog, default mode and budget, and the schema of its args.
// ArgsText is the declared schema as compact JSON, shown in the catalog; null without `run.args`
// (docs/code-index/units/skills.md#runnable-skills).
internal sealed record SkillRun(
    string Entry,
    string Effect,
    string Mode,
    double? TimeoutSecs,
    JsonObject Args,
    string? ArgsText
);

// A ToolScript source of a skill as read for one run: the declared entry (Run set) or another
// ToolScript resource run with `--script` (Script set), its UTF-8 source and the hash of its bytes.
internal sealed record SkillEntry(
    SkillInfo Info,
    SkillRun? Run,
    string? Script,
    string Path,
    string Code,
    string Sha256
)
{
    // Run-record provenance: `entry` or `script` says which one ran.
    internal JsonObject Provenance()
    {
        var provenance = new JsonObject
        {
            ["name"] = Info.Name,
            ["sourceType"] = Info.SourceType,
            ["agent"] = Info.SourceAgent,
        };
        if (Script is not null)
            provenance["script"] = Script;
        else
            provenance["entry"] = Run!.Entry;
        provenance["sha256"] = Sha256;
        return provenance;
    }
}

internal sealed partial class Skills
{
    internal const int MaxEffectLength = 200;

    internal const int MaxArgsLength = 1000;

    private static readonly string[] RunKeys = ["entry", "effect", "mode", "timeoutSecs", "args"];

    private static readonly string[] SchemaKeys =
    [
        "type",
        "properties",
        "required",
        "enum",
        "items",
        "description",
        "additionalProperties",
    ];

    private static readonly string[] SchemaTypes =
    [
        "object",
        "string",
        "integer",
        "number",
        "boolean",
        "array",
        "null",
    ];

    // Reads a runnable skill's entry through the skill subsystem: the same resolution as load,
    // then the entry, revalidated inside the skill directory. Never a Node `read`.
    internal async Task<SkillEntry> ReadEntryAsync(
        string name,
        string agent,
        CancellationToken token = default
    )
    {
        var info = await RunnableAsync(name, agent);
        var run = info.Run!;
        var path = EntryPath(info.Directory, run.Entry, info.Source);
        var (code, hash) = await ReadSourceAsync(info.Source, path, $"The entry `{run.Entry}` of skill `{info.Name}`", token);
        return new SkillEntry(info, run, null, path, code, hash);
    }

    internal async Task<SkillEntry> ReadGrantedEntryAsync(
        string name,
        string agent,
        CancellationToken token
    )
    {
        ValidateName(name);
        var store = agents.Store;
        ISkillFiles files = store is null ? PhysicalSkillFiles.Instance : new StoreSkillFiles(store, agent);
        var agentRoot = store?.Locator(agent, "") ?? agents.SourceDirectory(agent);
        var segments = name.Split('/');
        var manifest = Contained(
            files,
            agentRoot,
            ["skills", .. segments, "SKILL.md"],
            directoryLast: false,
            skipNames: false
        );
        if (manifest is null || store is null && !Tools.WorkspaceTools.RegularFile(manifest))
            throw new InvalidDataException(
                "The local skill manifest must be a regular, unlinked file."
            );
        var root = Path.Combine(agentRoot, "skills");
        var directory = root;
        foreach (var segment in segments)
        {
            if (directory != root && files.FileExists(Path.Combine(directory, "SKILL.md")))
                throw new InvalidDataException(
                    "A nested skill is a resource of its enclosing skill."
                );
            directory = Path.Combine(directory, segment);
        }
        var content = store is null
            ? await File.ReadAllTextAsync(manifest, new UTF8Encoding(false, true), token)
            : new UTF8Encoding(false, true).GetString(await files.ReadAllBytesAsync(manifest, token)).TrimStart('\uFEFF');
        var (run, error) = Run(content, directory, files);
        if (run is null)
            throw new InvalidDataException(error ?? "The local skill has no runnable entry.");
        var path = EntryPath(directory, run.Entry, files);
        if (store is null && !Tools.WorkspaceTools.RegularFile(path))
            throw new InvalidDataException("The local skill entry must be a regular file.");
        var (code, hash) = await ReadSourceAsync(files, path, "Skill entry", token);
        return new(
            new SkillInfo(
                name,
                Description(content),
                directory,
                manifest,
                "agent-local",
                agent,
                [],
                false,
                run,
                Files: files
            ),
            run,
            null,
            path,
            code,
            hash
        );
    }

    // Another ToolScript file of a skill, for `skill run <name> --script <path>`: resolved as
    // load resolves the skill (no `run` block is needed), contained as a resource, read like the
    // entry. Its extension is not checked; non-ToolScript source fails in the VM.
    internal async Task<SkillEntry> ReadScriptAsync(
        string name,
        string agent,
        string script,
        CancellationToken token = default
    )
    {
        var info = await ResolveAsync(name, agent);
        var resource = ResourcePath(info, script);
        if (resource.IsDirectory)
            throw NotAResource(info.Name, script);
        var (code, hash) = await ReadSourceAsync(
            info.Source,
            resource.FullPath,
            $"The script `{resource.Path}` of skill `{info.Name}`",
            token
        );
        return new SkillEntry(info, null, resource.Path, resource.FullPath, code, hash);
    }

    // Strict UTF-8 without a leading BOM, never empty, with the SHA-256 of the file's bytes.
    private static async Task<(string Code, string Sha256)> ReadSourceAsync(
        ISkillFiles files,
        string path,
        string label,
        CancellationToken token
    )
    {
        var bytes = await files.ReadAllBytesAsync(path, token);
        string code;
        try
        {
            code = new UTF8Encoding(false, true).GetString(bytes);
        }
        catch (DecoderFallbackException)
        {
            throw new InvalidDataException($"{label} is not valid UTF-8.");
        }
        if (code.StartsWith('\uFEFF'))
            code = code[1..];
        if (string.IsNullOrWhiteSpace(code))
            throw new InvalidDataException($"{label} is empty.");
        return (code, Convert.ToHexStringLower(SHA256.HashData(bytes)));
    }

    // The skill `name` resolves to, which must be runnable; Run is set on the result.
    internal async Task<SkillInfo> RunnableAsync(string name, string agent)
    {
        var info = await FindAsync(name, agent, false, Task.FromResult);
        if (info.Run is null)
            throw new InvalidDataException(
                info.RunError is { } reason
                    ? $"Skill `{info.Name}` has an invalid `run` block: {reason}"
                    : $"Skill `{info.Name}` has no runnable entry; load it with `ctl skill load {info.Name}`."
            );
        return info;
    }

    // (null, null) without a `run` block; (null, reason) for an invalid one, which leaves the
    // skill loadable but not runnable.
    private static (SkillRun? Run, string? Error) Run(string content, string directory, ISkillFiles files)
    {
        var match = FrontMatter().Match(content);
        if (!match.Success)
            return (null, null);
        object? data;
        try
        {
            data = FrontMatterYaml.Parse(match.Groups[1].Value);
        }
        catch (YamlDotNet.Core.YamlException)
        {
            return (null, null);
        }
        if (data is not IDictionary map || !map.Contains("run"))
            return (null, null);
        try
        {
            return (ParseRun(map["run"], directory, files), null);
        }
        catch (InvalidDataException error)
        {
            return (null, error.Message);
        }
    }

    internal static SkillRun ParseRun(object? raw, string directory, ISkillFiles? files = null)
    {
        if (raw is not IDictionary run)
            throw new InvalidDataException("`run` must be a mapping.");
        foreach (var key in run.Keys)
            if (key is not string name || !RunKeys.Contains(name))
                throw new InvalidDataException(
                    $"`run.{key}` is not a recognized field; use {string.Join(", ", RunKeys)}."
                );
        if (run["entry"] is not string entry || entry.Trim().Length == 0)
            throw new InvalidDataException(
                "`run.entry` is required: the entry script, relative to the skill directory."
            );
        entry = entry.Trim();
        _ = EntryPath(directory, entry, files ?? PhysicalSkillFiles.Instance);
        if (run["effect"] is not string effect || effect.Trim().Length == 0)
            throw new InvalidDataException(
                "`run.effect` is required: one line saying what running the skill does."
            );
        effect = effect.Trim();
        if (effect.Contains('\n') || effect.Contains('\r') || effect.Length > MaxEffectLength)
            throw new InvalidDataException(
                $"`run.effect` must be one line of at most {MaxEffectLength} characters."
            );
        var mode = run["mode"] switch
        {
            null => "foreground",
            string text when text.Trim() is "foreground" or "background" => text.Trim(),
            _ => throw new InvalidDataException("`run.mode` must be foreground or background."),
        };
        double? timeout = null;
        if (run["timeoutSecs"] is { } rawTimeout)
        {
            if (
                !double.TryParse(
                    Convert.ToString(rawTimeout, CultureInfo.InvariantCulture),
                    NumberStyles.Float,
                    CultureInfo.InvariantCulture,
                    out var seconds
                )
                || !double.IsFinite(seconds)
                || seconds <= 0
            )
                throw new InvalidDataException("`run.timeoutSecs` must be a positive number.");
            timeout = seconds;
        }
        var args = run.Contains("args")
            ? Schema(run["args"], "run.args")
            : new JsonObject
            {
                ["type"] = "object",
                ["properties"] = new JsonObject(),
                ["additionalProperties"] = false,
            };
        if (SessionText(args["type"]) != "object")
            throw new InvalidDataException("`run.args` must have type: object.");
        // The catalog shows the normalized schema in declared order; the limit measures that text.
        string? argsText = null;
        if (run.Contains("args"))
        {
            argsText = args.ToJsonText();
            if (argsText.Length > MaxArgsLength)
                throw new InvalidDataException(
                    $"`run.args` must be at most {MaxArgsLength} characters as compact JSON."
                );
        }
        return new SkillRun(entry, effect, mode, timeout, args, argsText);
    }

    // The entry's full path: relative, no `.`/`..` segments, every component below the skill
    // directory a real directory or regular file, never a reparse point.
    internal static string EntryPath(string directory, string entry, ISkillFiles files)
    {
        if (!RelativeShape(entry))
            throw new InvalidDataException(
                $"`run.entry` `{entry}` must be a relative path inside the skill directory."
            );
        return Contained(files, directory, entry.Split('/'), directoryLast: false, skipNames: false)
            ?? throw new InvalidDataException(
                $"`run.entry` `{entry}` is not a regular file in the skill directory."
            );
    }

    // `/`-separated and relative, without empty, `.` or `..` segments, colons or backslashes.
    private static bool RelativeShape(string path) =>
        !path.Contains('\\')
        && !path.Contains(':')
        && !Path.IsPathRooted(path)
        && path.Split('/').All(segment => segment.Length > 0 && segment is not ("." or ".."));

    // The full path of `segments` below `directory` when every component exists as a real
    // directory (the last one a regular file unless directoryLast) and none is a reparse point.
    // With skipNames, no directory component may be a name the resource listing skips.
    private static string? Contained(
        ISkillFiles files,
        string directory,
        string[] segments,
        bool directoryLast,
        bool skipNames
    )
    {
        var current = directory;
        for (var index = 0; index < segments.Length; index++)
        {
            current = Path.Combine(current, segments[index]);
            var asDirectory = index < segments.Length - 1 || directoryLast;
            var exists = asDirectory ? files.DirectoryExists(current) : files.FileExists(current);
            if (
                !exists
                || files.IsLink(current)
                || (skipNames && asDirectory && Skip.Contains(segments[index]))
            )
                return null;
        }
        return current;
    }

    private static string? SessionText(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    // Converts the frontmatter subset of JSON Schema. Frontmatter keeps untagged scalars as
    // strings, so booleans and enum values are converted by the declared type here.
    private static JsonObject Schema(object? raw, string where)
    {
        if (raw is not IDictionary map)
            throw new InvalidDataException($"`{where}` must be a mapping.");
        var schema = new JsonObject();
        foreach (DictionaryEntry item in map)
        {
            if (item.Key is not string key || !SchemaKeys.Contains(key))
                throw new InvalidDataException(
                    $"`{where}.{item.Key}` is not supported; use {string.Join(", ", SchemaKeys)}."
                );
            var at = $"{where}.{key}";
            switch (key)
            {
                case "type":
                    if (item.Value is not string type || !SchemaTypes.Contains(type))
                        throw new InvalidDataException(
                            $"`{at}` must be one of {string.Join(", ", SchemaTypes)}."
                        );
                    schema[key] = type;
                    break;
                case "description":
                    schema[key] =
                        item.Value as string
                        ?? throw new InvalidDataException($"`{at}` must be text.");
                    break;
                case "properties":
                    if (item.Value is not IDictionary properties)
                        throw new InvalidDataException($"`{at}` must be a mapping.");
                    var converted = new JsonObject();
                    foreach (DictionaryEntry property in properties)
                    {
                        if (property.Key is not string name || name.Length == 0)
                            throw new InvalidDataException($"`{at}` has an invalid name.");
                        converted[name] = Schema(property.Value, $"{at}.{name}");
                    }
                    schema[key] = converted;
                    break;
                case "required":
                    if (item.Value is not IList required || required.Cast<object?>().Any(name => name is not string))
                        throw new InvalidDataException($"`{at}` must be a list of names.");
                    schema[key] = new JsonArray(
                        required.Cast<string>().Select(name => (JsonNode?)name).ToArray()
                    );
                    break;
                case "enum":
                    if (
                        item.Value is not IList values
                        || values.Count == 0
                        || values.Cast<object?>().Any(value => value is IDictionary or IList)
                    )
                        throw new InvalidDataException($"`{at}` must be a nonempty list of values.");
                    schema[key] = new JsonArray(
                        values.Cast<object?>().Select(value => (JsonNode?)Scalar(value)).ToArray()
                    );
                    break;
                case "items":
                    schema[key] = Schema(item.Value, at);
                    break;
                case "additionalProperties":
                    schema[key] = Convert.ToString(item.Value, CultureInfo.InvariantCulture) switch
                    {
                        "true" or "True" => true,
                        "false" or "False" => false,
                        _ => throw new InvalidDataException($"`{at}` must be true or false."),
                    };
                    break;
            }
        }
        if (schema["enum"] is JsonArray options && SessionText(schema["type"]) is { } declared)
        {
            var typed = new JsonArray();
            foreach (var option in options)
                typed.Add(Typed(option, declared, where));
            schema["enum"] = typed;
        }
        if (schema["required"] is JsonArray names)
            foreach (var name in names)
                if (schema["properties"] is not JsonObject declaredProperties || !declaredProperties.ContainsKey(SessionText(name)!))
                    throw new InvalidDataException(
                        $"`{where}.required` names `{SessionText(name)}`, which is not in its properties."
                    );
        return schema;
    }

    private static JsonValue? Scalar(object? value) =>
        value is null ? null : JsonValue.Create(Convert.ToString(value, CultureInfo.InvariantCulture));

    private static JsonNode? Typed(JsonNode? option, string type, string where)
    {
        var text = SessionText(option);
        switch (type)
        {
            case "integer" when long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var integer):
                return integer;
            case "number" when double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var number) && double.IsFinite(number):
                return number;
            case "boolean" when text is "true" or "false":
                return text == "true";
            case "string":
                return option?.DeepClone();
            case "null" when text is null or "null" or "~":
                return null;
            default:
                throw new InvalidDataException($"`{where}.enum` value `{text}` is not a {type}.");
        }
    }

    // Checks run arguments against the skill's schema before any run exists. Errors name the
    // field and what it expects.
    internal static void ValidateEntryArgs(SkillEntry entry, JsonNode? value, string? grant = null)
    {
        try
        {
            ValidateArgs(entry.Run!.Args, value);
        }
        catch (InvalidDataException error)
        {
            var grantFlag = grant is null ? "" : $" --grant {grant}";
            throw new InvalidDataException(
                $"Invalid arguments for skill `{entry.Info.Name}`: {error.Message} `ctl skill run {entry.Info.Name}{grantFlag} --help` lists them."
            );
        }
    }

    internal static void ValidateArgs(JsonObject schema, JsonNode? value) =>
        CheckArgs(schema, value, "args");

    private static void CheckArgs(JsonObject schema, JsonNode? value, string path)
    {
        if (SessionText(schema["type"]) is { } type && !HasType(type, value))
            throw new InvalidDataException(
                $"`{path}` must be {Article(type)}, not {Describe(value)}."
            );
        if (
            schema["enum"] is JsonArray options
            && !options.Any(option => JsonNode.DeepEquals(option, value))
        )
            throw new InvalidDataException(
                $"`{path}` must be one of {string.Join(", ", options.Select(Show))}."
            );
        if (value is JsonObject map)
        {
            var properties = schema["properties"] as JsonObject;
            if (schema["required"] is JsonArray required)
                foreach (var name in required.Select(SessionText).OfType<string>())
                    if (!map.ContainsKey(name))
                        throw new InvalidDataException($"`{path}.{name}` is required.");
            var closed =
                schema["additionalProperties"] is JsonValue open
                && open.TryGetValue<bool>(out var allowed)
                && !allowed;
            foreach (var (name, child) in map)
            {
                if (properties?[name] is JsonObject property)
                    CheckArgs(property, child, $"{path}.{name}");
                else if (closed)
                    throw new InvalidDataException(
                        properties is { Count: > 0 }
                            ? $"`{path}.{name}` is not an argument here; use {string.Join(", ", properties.Select(item => item.Key))}."
                            : $"`{path}.{name}` is not an argument here; it takes none."
                    );
            }
        }
        if (value is JsonArray list && schema["items"] is JsonObject items)
            for (var index = 0; index < list.Count; index++)
                CheckArgs(items, list[index], $"{path}[{index}]");
    }

    private static bool HasType(string type, JsonNode? value)
    {
        var kind = value?.GetValueKind() ?? JsonValueKind.Null;
        return type switch
        {
            "object" => kind == JsonValueKind.Object,
            "array" => kind == JsonValueKind.Array,
            "string" => kind == JsonValueKind.String,
            "boolean" => kind is JsonValueKind.True or JsonValueKind.False,
            "null" => kind == JsonValueKind.Null,
            "number" => kind == JsonValueKind.Number,
            // Read from the JSON text: a value node may hold any CLR numeric type.
            "integer" => kind == JsonValueKind.Number
                && double.TryParse(
                    value!.ToJsonString(),
                    NumberStyles.Float,
                    CultureInfo.InvariantCulture,
                    out var number
                )
                && double.IsFinite(number)
                && Math.Floor(number) == number,
            _ => true,
        };
    }

    private static string Article(string type) =>
        type switch
        {
            "object" => "an object",
            "array" => "an array",
            "integer" => "an integer",
            "null" => "null",
            _ => "a " + type,
        };

    private static string Describe(JsonNode? value) =>
        (value?.GetValueKind() ?? JsonValueKind.Null) switch
        {
            JsonValueKind.Object => "an object",
            JsonValueKind.Array => "an array",
            JsonValueKind.String => "a string",
            JsonValueKind.Number => "a number",
            JsonValueKind.True or JsonValueKind.False => "a boolean",
            _ => "null",
        };

    private static string Show(JsonNode? value) => value is null ? "null" : value.ToJsonString();
}
