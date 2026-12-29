namespace Foxwarm.DesktopControl;

// Person-facing copy for desktop sharing in the Node app (English and Simplified Chinese).
internal sealed class DesktopSharingText(bool chinese)
{
    internal string Control => chinese ? "桌面控制" : "Desktop control";
    internal string Off => chinese ? "关闭" : "Off";
    internal string Selected => chinese ? "仅选中的窗口" : "Selected windows";
    internal string All => chinese ? "整个桌面" : "Entire desktop";
    internal string Choose => chinese ? "共享…" : "Share…";
    internal string Sharing => chinese ? "正在共享" : "Sharing";
    internal string StopWindow(string title) => chinese ? $"停止共享“{title}”" : $"Stop sharing “{title}”";
    internal string StopApp(string app) => chinese ? $"停止共享 {app}" : $"Stop sharing {app}";
    internal string StopAll => chinese ? "全部停止共享" : "Stop sharing all";
    internal string ThisWindow => chinese ? "这个窗口" : "This window";
    internal string AllWindows(string app) => chinese ? $"{app} 的所有窗口" : $"All windows of {app}";
    internal string NoWindows => chinese ? "没有可用窗口" : "No windows available";
    internal string ScreenRecordingRequired =>
        chinese ? "请先允许录制屏幕和系统音频" : "Allow Screen & System Audio Recording first";
    internal string ListWindowsFailed => chinese ? "暂时无法列出窗口" : "Can't list windows right now";
    internal string Empty => chinese ? "尚未共享" : "Nothing shared";
    internal string AppTitle(string app, string server) =>
        chinese ? $"与 {server} 共享 {app} 的所有窗口？" : $"Share all windows of {app} with {server}?";
    internal string AppBody => chinese
        ? "包括它的对话框、文件选择框和新窗口，重启后仍然共享。"
        : "This includes its dialogs, file pickers and new windows, and stays shared after a restart.";
    internal string AllTitle(string server) =>
        chinese ? $"与 {server} 共享整个桌面？" : $"Share the entire desktop with {server}?";
    internal string AllBody => chinese
        ? "Agent 可以查看和控制所有显示器和窗口。"
        : "Agents can see and control all displays and windows.";
    internal string Share => chinese ? "共享" : "Share";
    internal string Cancel => chinese ? "取消" : "Cancel";
    internal string SelectedTitle(string server) =>
        chinese ? $"只与 {server} 共享选中的窗口？" : $"Share only selected windows with {server}?";
    internal string SelectedBody => chinese
        ? "Agent 只能查看和控制你共享的窗口和应用。这只限制桌面工具：能在这台电脑上执行命令的 Agent 仍可能访问其他窗口。"
        : "Agents can see and control only the windows and apps you share. This limits the desktop tools only: Agents that can run commands on this computer may still reach other windows.";
    internal string Continue => chinese ? "继续" : "Continue";
}
