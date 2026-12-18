using System.Globalization;
using System.Text;

namespace Foxwarm.NodeApp;

internal enum NodeAppLanguage
{
    English,
    SimplifiedChinese,
}

// The app's copy in English and Simplified Chinese (terms from the WebUI glossary). The
// language follows the OS UI language: zh-Hans, zh-CN and zh-SG select Chinese, anything else
// English; there is no in-app switch. FOXWARM_NODE_APP_LANGUAGE (en or zh-CN) overrides it
// for qualification. Hosts, Node IDs and commands are inserted as they are, never translated.
internal sealed class NodeAppStrings
{
    internal const string LanguageOverride = "FOXWARM_NODE_APP_LANGUAGE";

    private readonly IReadOnlyDictionary<string, string> table;

    private NodeAppStrings(NodeAppLanguage language, IReadOnlyDictionary<string, string> table)
    {
        Language = language;
        this.table = table;
    }

    internal NodeAppLanguage Language { get; }

    internal static NodeAppStrings English { get; } = new(NodeAppLanguage.English, NodeAppText.English);
    internal static NodeAppStrings SimplifiedChinese { get; } = new(NodeAppLanguage.SimplifiedChinese, NodeAppText.SimplifiedChinese);

    internal static NodeAppStrings For(NodeAppLanguage language) =>
        language == NodeAppLanguage.SimplifiedChinese ? SimplifiedChinese : English;

    // The OS's preferred UI languages, most preferred first (Windows passes one).
    internal static NodeAppStrings ForUiLanguages(IEnumerable<string> preferred) =>
        For(SelectLanguage(Environment.GetEnvironmentVariable(LanguageOverride), preferred));

    internal static NodeAppLanguage SelectLanguage(string? overrideTag, IEnumerable<string> preferred)
    {
        if (!string.IsNullOrWhiteSpace(overrideTag))
            return IsSimplifiedChinese(overrideTag) ? NodeAppLanguage.SimplifiedChinese : NodeAppLanguage.English;
        var first = preferred.FirstOrDefault(tag => !string.IsNullOrWhiteSpace(tag));
        return first is not null && IsSimplifiedChinese(first)
            ? NodeAppLanguage.SimplifiedChinese
            : NodeAppLanguage.English;
    }

    internal static bool IsSimplifiedChinese(string tag)
    {
        var normalized = tag.Trim().Replace('_', '-').ToLowerInvariant();
        return normalized is "zh-hans" or "zh-cn" or "zh-sg"
            || normalized.StartsWith("zh-hans-", StringComparison.Ordinal)
            || normalized.StartsWith("zh-cn-", StringComparison.Ordinal)
            || normalized.StartsWith("zh-sg-", StringComparison.Ordinal);
    }

    internal string this[string key] =>
        table.TryGetValue(key, out var text) ? text : throw new KeyNotFoundException(key);

    // Replaces each {name} with its value in one pass, so inserted values (commands, hosts)
    // are never read as placeholders.
    internal string Format(string key, params (string Name, object Value)[] values)
    {
        var template = this[key];
        var text = new StringBuilder(template.Length + 32);
        var index = 0;
        while (index < template.Length)
        {
            var open = template.IndexOf('{', index);
            var close = open < 0 ? -1 : template.IndexOf('}', open + 1);
            if (close < 0)
            {
                text.Append(template, index, template.Length - index);
                break;
            }
            text.Append(template, index, open - index);
            var name = template.AsSpan(open + 1, close - open - 1);
            var found = false;
            foreach (var (candidate, value) in values)
                if (name.SequenceEqual(candidate))
                {
                    text.Append(Convert.ToString(value, CultureInfo.InvariantCulture));
                    found = true;
                    break;
                }
            if (!found)
                text.Append(template, open, close - open + 1);
            index = close + 1;
        }
        return text.ToString();
    }

    // Elapsed time of a running command: under 1 min, 4 min, 1 h 12 min.
    internal string Elapsed(TimeSpan elapsed)
    {
        if (elapsed < TimeSpan.FromMinutes(1))
            return this[NodeAppText.DurationUnderMinute];
        var minutes = (long)elapsed.TotalMinutes;
        return minutes < 60
            ? Format(NodeAppText.DurationMinutes, ("minutes", minutes))
            : Format(NodeAppText.DurationHours, ("hours", minutes / 60), ("minutes", minutes % 60));
    }
}

// Keys of the string table. Every key has an English and a Chinese entry with the same
// placeholders.
internal static partial class NodeAppText
{
    internal const string AppName = "app.name";

    internal const string StateNotPaired = "state.notPaired";
    internal const string StateConnecting = "state.connecting";
    internal const string StateUnreachable = "state.unreachable";
    internal const string StateConnected = "state.connected";
    internal const string StatePaused = "state.paused";
    internal const string StateRemoved = "state.removed";
    internal const string StateRemovedDeleted = "state.removed.deleted";
    internal const string StateRemovedRenamed = "state.removed.renamed";
    internal const string StateRemovedReissued = "state.removed.reissued";
    internal const string StateElsewhere = "state.elsewhere";
    internal const string StateIncompatible = "state.incompatible";
    internal const string StateUnreadable = "state.unreadable";

    internal const string FailureAddressNotFound = "failure.addressNotFound";
    internal const string FailureRefused = "failure.refused";
    internal const string FailureTimedOut = "failure.timedOut";
    internal const string FailureCertificate = "failure.certificate";
    internal const string FailureSecure = "failure.secure";
    internal const string FailureHandshake = "failure.handshake";
    internal const string FailureOther = "failure.other";

    internal const string Tooltip = "tooltip";
    internal const string TooltipDesktopInUse = "tooltip.desktopInUse";

    internal const string MenuPastePairingCode = "menu.pastePairingCode";
    internal const string MenuHowToConnect = "menu.howToConnect";
    internal const string MenuRetryNow = "menu.retryNow";
    internal const string MenuPause = "menu.pause";
    internal const string MenuResume = "menu.resume";
    internal const string MenuOpenFoxwarm = "menu.openFoxwarm";
    internal const string MenuReconnectHere = "menu.reconnectHere";
    internal const string MenuDownloadUpdate = "menu.downloadUpdate";
    internal const string MenuRunning = "menu.running";
    internal const string MenuNoCommands = "menu.noCommands";
    internal const string MenuTerminals = "menu.terminals";
    internal const string MenuCommandRow = "menu.commandRow";
    internal const string MenuExternal = "menu.external";
    internal const string MenuStop = "menu.stop";
    internal const string MenuStopAll = "menu.stopAll";
    internal const string MenuOpenFiles = "menu.openFiles";
    internal const string MenuStartAtLogin = "menu.startAtLogin";
    internal const string MenuOpenLogs = "menu.openLogs";
    internal const string MenuCheckUpdates = "menu.checkUpdates";
    internal const string MenuUpdateAvailable = "menu.updateAvailable";
    internal const string MenuForget = "menu.forget";
    internal const string MenuQuit = "menu.quit";
    internal const string MenuDesktopControl = "menu.desktopControl";

    // Two or more connections: the summary line, a row per connection, Pause all.
    internal const string SummaryConnected = "summary.connected";
    internal const string SummaryPartlyConnected = "summary.partlyConnected";
    internal const string SummaryAttention = "summary.attention";
    internal const string SummaryAttentionMany = "summary.attentionMany";
    internal const string MenuConnectionRow = "menu.connectionRow";
    internal const string MenuConnectionRowRunning = "menu.connectionRowRunning";
    internal const string ShortConnected = "short.connected";
    internal const string ShortConnecting = "short.connecting";
    internal const string ShortUnreachable = "short.unreachable";
    internal const string ShortPaused = "short.paused";
    internal const string ShortRemoved = "short.removed";
    internal const string ShortElsewhere = "short.elsewhere";
    internal const string ShortIncompatible = "short.incompatible";
    internal const string ShortUnreadable = "short.unreadable";
    internal const string MenuPauseAll = "menu.pauseAll";
    internal const string MenuResumeAll = "menu.resumeAll";
    internal const string NoticeConnection = "notice.connection";
    // Joins host names in a sentence.
    internal const string ListSeparator = "common.listSeparator";

    internal const string DurationUnderMinute = "duration.underMinute";
    internal const string DurationMinutes = "duration.minutes";
    internal const string DurationHours = "duration.hours";

    internal const string PairHeading = "pair.heading";
    internal const string PairAccess = "pair.access";
    internal const string PairUnencrypted = "pair.unencrypted";
    internal const string PairReplaces = "pair.replaces";
    internal const string PairConnect = "pair.connect";
    internal const string PairInvalid = "pair.invalid";
    internal const string PairCopyAgain = "pair.copyAgain";
    internal const string PairClipboardEmpty = "pair.clipboardEmpty";
    internal const string PairUpdateRequired = "pair.updateRequired";
    internal const string PairAlreadyConnected = "pair.alreadyConnected";
    internal const string PairKeeps = "pair.keeps";
    internal const string PairLimit = "pair.limit";
    internal const string PairSaveFailed = "pair.saveFailed";

    internal const string StopHeading = "stop.heading";
    internal const string StopNote = "stop.note";
    internal const string StopConfirm = "stop.confirm";
    internal const string StopAllHeading = "stopAll.heading";
    internal const string StopAllBody = "stopAll.body";
    internal const string StopAllConfirm = "stopAll.confirm";

    internal const string ForgetHeading = "forget.heading";
    internal const string ForgetBody = "forget.body";
    internal const string ForgetRunning = "forget.running";
    internal const string ForgetConfirm = "forget.confirm";

    internal const string QuitHeading = "quit.heading";
    internal const string QuitBody = "quit.body";
    internal const string QuitConfirm = "quit.confirm";

    internal const string UpdateNone = "update.none";
    internal const string UpdateFailed = "update.failed";
    internal const string UpdateAvailable = "update.available";
    internal const string UpdateDownload = "update.download";

    internal const string LoginStartFailed = "loginStart.failed";
    internal const string OpenFailed = "open.failed";
    internal const string NoticeRunning = "notice.running";
    internal const string NoticeMenuBar = "notice.menuBar";

    // macOS: the More submenu, Uninstall and the translocation notice.
    internal const string MenuMore = "menu.more";
    internal const string MenuAbout = "menu.about";
    internal const string MenuUninstall = "menu.uninstall";
    internal const string UninstallHeading = "uninstall.heading";
    internal const string UninstallBody = "uninstall.body";
    internal const string UninstallConfirm = "uninstall.confirm";
    internal const string UninstallRemoveHeading = "uninstall.removeHeading";
    internal const string UninstallRemoveBody = "uninstall.removeBody";
    internal const string UninstallRemoveHeadingMany = "uninstall.removeHeadingMany";
    internal const string UninstallRemoveBodyMany = "uninstall.removeBodyMany";
    internal const string UninstallRemove = "uninstall.remove";
    internal const string UninstallKeep = "uninstall.keep";
    internal const string UninstallFailed = "uninstall.failed";
    internal const string TranslocatedHeading = "translocated.heading";
    internal const string TranslocatedBody = "translocated.body";

    internal const string Cancel = "common.cancel";
    internal const string Ok = "common.ok";
}
