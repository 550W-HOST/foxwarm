using System.Text.Json.Nodes;
using Foxwarm.Tools;
using Xunit.Abstractions;

namespace Foxwarm.Tests;

[CollectionDefinition("PolicyScriptStaticHooks", DisableParallelization = true)]
public sealed class PolicyScriptStaticHooksCollection;

/// <summary>
/// Empirical verification of Monty 1.6.0 determinism, refused OS/host calls, resource bounds, and
/// strict JSON output enforcement against the real packaged worker.
/// </summary>
[Collection("PolicyScriptStaticHooks")]
public sealed class PolicyScriptDeterminismTests(ITestOutputHelper output)
{
    [Fact]
    public async Task Cross_process_determinism_for_set_frozenset_hash_id_repr_and_sys()
    {
        const string probe = """
            class Box:
                pass
            def fn(x):
                return x
            s1 = {"alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"}
            s2 = {str(i) for i in range(40)}
            fs = frozenset(["alpha", "beta", "gamma", "delta", "epsilon"])
            b = Box()
            return {
                "set_str": list(s1),
                "set_num": list(s2),
                "frozenset": list(fs),
                "hashes": [hash("alpha"), hash("beta"), hash("gamma"), hash((1, "a")), hash(fs)],
                "ids": [id([]), id({}), id(b), id("hello")],
                "reprs": [repr(Box), repr(b), repr(fn), repr(lambda y: y)],
                "dict_keys": list({"z": 1, "a": 2, "m": 3}.keys()),
            }
            """;

        var runs = new List<string>();
        for (var i = 0; i < 8; i++)
        {
            var result = await PolicyScriptRunner.EvaluateRawAsync(probe, null, $"probe-{i}");
            var json = result!.ToJsonString();
            runs.Add(json);
            if (i == 0)
                output.WriteLine("Run 0: " + json);
        }

        Assert.All(runs, r => Assert.Equal(runs[0], r));
    }

    [Fact]
    public async Task Try_except_cannot_swallow_refused_os_or_host_calls()
    {
        const string code = """
            import time
            try:
                time.time()
            except Exception:
                pass
            return []
            """;
        var error = await Assert.ThrowsAsync<InvalidDataException>(() =>
            PolicyScriptRunner.EvaluateRawAsync(code, null, "no-swallow")
        );
        Assert.Contains("line 3", error.Message);
    }

    [Fact]
    public async Task Resource_limits_enforce_cpu_memory_recursion_and_size_bounds()
    {
        var cpu = await Assert.ThrowsAsync<InvalidDataException>(() =>
            PolicyScriptRunner.EvaluateRulesAsync("while True:\n    pass\nreturn []", null, "cpu")
        );
        Assert.Contains("time limit", cpu.Message, StringComparison.OrdinalIgnoreCase);

        var mem = await Assert.ThrowsAsync<InvalidDataException>(() =>
            PolicyScriptRunner.EvaluateRulesAsync(
                "x = [0] * 10000000\nreturn []",
                null,
                "mem"
            )
        );
        Assert.Contains("Memory", mem.Message, StringComparison.OrdinalIgnoreCase);

        var rec = await Assert.ThrowsAsync<InvalidDataException>(() =>
            PolicyScriptRunner.EvaluateRulesAsync(
                "def f(n):\n    return f(n + 1)\nreturn f(0)",
                null,
                "rec"
            )
        );
        Assert.Contains("RecursionError", rec.Message);

        var hugeScript = new string(' ', PolicyScriptRunner.MaxScriptBytes + 1) + "return []";
        var scriptSize = await Assert.ThrowsAsync<InvalidDataException>(() =>
            PolicyScriptRunner.EvaluateRulesAsync(hugeScript, null, "huge")
        );
        Assert.Contains("limit", scriptSize.Message, StringComparison.OrdinalIgnoreCase);

        var tooMany = await Assert.ThrowsAsync<InvalidDataException>(() =>
            PolicyScriptRunner.EvaluateRulesAsync(
                "return [{'id': f'r-{i}', 'action': 'allow'} for i in range(257)]",
                null,
                "many"
            )
        );
        Assert.Contains("256-rule", tooMany.Message);

        var tooLarge = await Assert.ThrowsAsync<InvalidDataException>(() =>
            PolicyScriptRunner.EvaluateRulesAsync(
                "return [{'id': f'r-{i}', 'action': 'deny', 'reason': 'x' * 1200} for i in range(230)]",
                null,
                "large"
            )
        );
        Assert.Contains("limit", tooLarge.Message, StringComparison.OrdinalIgnoreCase);
    }
}
