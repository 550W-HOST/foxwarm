using System.Text.Json.Nodes;
using Foxwarm.Code;
using Foxwarm.Nodes;

namespace Foxwarm.DesktopControl;

internal sealed partial class DesktopTools
{
    internal const string SharingService = "desktop-sharing";

    // Only the management service uses these operations. The request tool needs
    // just the mode and picker readiness; it never receives titles or grants.
    internal async Task<JsonObject> SharingServiceRequest(string operation, JsonObject args, CancellationToken token)
    {
        try { return await ManageSharing(operation, args, token); }
        catch (HostToolException error)
        {
            throw new CodeServiceException(error.Code, error.Message, error.Code == "invalid_request" ? 400 : 409);
        }
    }

    internal async Task<JsonObject> ManageSharing(string operation, JsonObject args, CancellationToken token)
    {
        static HostToolException Invalid() => new("invalid_request", "Invalid desktop sharing request.");
        static void Selected(DesktopAccess current)
        {
            if (current.Mode != DesktopMode.Selected)
                throw new HostToolException("desktop_access_changed", "Desktop sharing changed.");
        }
        static string Required(JsonNode? node) => node is JsonValue value && value.TryGetValue<string>(out var text)
            && text.Length > 0 ? text : throw Invalid();
        static bool App(JsonObject args) => Required(args["scope"]) switch
        {
            "app" => true,
            "window" => false,
            _ => throw Invalid(),
        };

        if (operation == "mode")
        {
            var current = Access;
            if (current.Mode == DesktopMode.Selected)
                Ready();
            return new JsonObject { ["mode"] = current.ModeName };
        }
        if (operation == "stop")
        {
            var id = Required(args["id"]);
            var app = App(args);
            ChangeAccess(current => app ? current.StopApp(id) : current.StopWindow(id));
        }
        else if (operation is "windows" or "share")
        {
            Selected(Access);
            var windows = await Choices(token);
            var current = Access;
            Selected(current);
            if (operation == "windows")
            {
                var list = new JsonArray();
                foreach (var window in windows)
                {
                    var entry = WindowInfo(window);
                    entry["canShareApp"] = window.AppId.Length > 0;
                    if (window.AppId.Length > 0)
                        entry["appId"] = window.AppId;
                    if (current.Apps.Any(a => DesktopAccess.Matches(a.Id, window.AppId)))
                        entry["shared"] = "app";
                    else if (current.Allows(window))
                        entry["shared"] = "window";
                    list.Add((JsonNode)entry);
                }
                return new JsonObject { ["windows"] = list };
            }
            var id = Required(args["window"]);
            var app = App(args);
            var target = windows.FirstOrDefault(w => w.Id == id);
            ChangeAccess(access =>
            {
                Selected(access);
                if (target is null || !driver.IsOpen(target) || (app && target.AppId.Length == 0))
                    throw new HostToolException("window_unavailable", "This window is no longer available.");
                return access.Share(target, app);
            });
        }
        else if (operation != "status")
            throw Invalid();
        var sharing = CurrentSharing();
        var result = sharing.ToJson();
        result["windows"] = new JsonArray(sharing.Windows.Select(w => (JsonNode)WindowInfo(w)).ToArray());
        return result;
    }

    private static JsonObject WindowInfo(DesktopWindow window)
    {
        var entry = new JsonObject { ["id"] = window.Id, ["application"] = window.Application, ["title"] = window.Title };
        if (window.Minimized is { } minimized)
            entry["minimized"] = minimized;
        return entry;
    }
}
