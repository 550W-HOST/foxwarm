using System.Text.RegularExpressions;

namespace Foxwarm.Sessions;

// Offsets are on the Live audio clock. Arrival time is used only to give the last word
// and punctuation a chance to arrive, never as a boundary between two utterances.
internal sealed partial class LiveTranscript
{
    private sealed record Word(int Start, int End, string Text);
    private sealed record Pending(string Id, int Offset, long Received);
    internal sealed record Request(string Id, string? Text);

    private readonly List<Word> words = [];
    private readonly Queue<Pending> pending = new();
    private readonly HashSet<string> delegations = new(StringComparer.Ordinal);
    private int consumed = -1;
    private int replyBoundary = -1;
    private bool truncated;
    private bool late;
    private long lastInput;
    internal string? LatestId { get; private set; }

    internal void Delegate(string id, int offset, long now)
    {
        if (delegations.Add(id))
        {
            LatestId = id;
            pending.Enqueue(new(id, offset, now));
        }
    }

    internal void Output(int start)
    {
        if (pending.Count == 0)
            replyBoundary = Math.Max(replyBoundary, start);
    }

    internal void Input(int start, int end, string text, long now)
    {
        if (start < consumed)
        {
            late |= text.Any(char.IsLetterOrDigit);
            return;
        }
        if (words.Count == 0 || start - words[^1].End > 2400 || words[^1].End <= replyBoundary && start > replyBoundary)
        {
            if (pending.Count == 0)
            {
                words.Clear();
                truncated = false;
            }
        }
        if (words.Count == 256)
        {
            words.RemoveAt(0);
            truncated = true;
        }
        var index = words.FindLastIndex(word => word.Start <= start);
        words.Insert(index + 1, new(start, end, text));
        lastInput = now;
    }

    internal Request? Take(long now)
    {
        if (!pending.TryPeek(out var next)
            || now - next.Received < 400
            || now - next.Received < 1000 && now - lastInput < 160)
            return null;
        pending.Dequeue();
        // The last spoken word can begin at offset_ms. Only trailing punctuation and
        // whitespace may cross that boundary; a prompt correction needs its own input.
        var count = words.TakeWhile(word => word.Start <= next.Offset
            || word.Start <= next.Offset + 400 && !word.Text.Any(char.IsLetterOrDigit)).Count();
        var text = string.Concat(words.Take(count).Select(word => word.Text)).Trim();
        if (count > 0)
        {
            consumed = Math.Max(consumed, words[count - 1].End);
            words.RemoveRange(0, count);
        }
        var incomplete = truncated || late || text.Length > 2000;
        truncated = late = false;
        if (!incomplete && !text.Any(char.IsLetterOrDigit) && consumed >= 0 && next.Offset <= consumed + 400)
            return null; // A second delegation for the same utterance, possibly after punctuation.
        return new(next.Id, incomplete || !text.Any(char.IsLetterOrDigit) ? null : text);
    }

    internal static bool IsStop(string text) => Stop().IsMatch(text.Trim());

    [GeneratedRegex(@"^(?:(?:请|帮我)?(?:算了|停下(?:来)?|停一下|别做了|不用了|(?:停止|取消|停掉|中止)(?:(?:现在|当前|刚才|这个|那个|上一个|后台)(?:的)?)?(?:任务|工作|查询|操作|执行)?)|(?:please\s+)?(?:never\s*mind|(?:stop|cancel)(?:\s+(?:(?:the|that|this|current|background)\s+)*(?:task|work|lookup|operation|request|it|that))?(?:\s+now)?))(?:[，,、;；]\s*(?:stop|cancel)(?:\s+(?:(?:the|that|this|current|background)\s+)*(?:task|work|lookup|operation|request|it|that))?(?:\s+now)?)*[。.!！\s]*$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)]
    private static partial Regex Stop();

    [GeneratedRegex(@"^(?:这个|那个|这里|那里|它|这边|那边|左边那个|右边那个|this|that|it|this one|that one|here|there)[。.?!？！\s]*$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    internal static partial Regex ReferenceOnly();
}
