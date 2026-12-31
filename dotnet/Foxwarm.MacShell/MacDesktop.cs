using System.Globalization;
using System.Runtime.InteropServices;
using AppKit;
using CoreGraphics;
using Foundation;
using Foxwarm.DesktopControl;
using Foxwarm.Nodes;
using ImageIO;
using ScreenCaptureKit;

namespace Foxwarm.MacShell;

// Both AppKit hosts use global Quartz points for display bounds, the cursor and CGEvent.
// ScreenCaptureKit scales the source display (including Retina) to the requested image size.
internal sealed partial class MacDesktop : IDesktopDriver
{
    private const string Graphics = "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics";
    private readonly MacInput input = new();

    public string Platform => "macos";
    public DesktopOverlay Overlay { get; } = new(action => NSApplication.SharedApplication.BeginInvokeOnMainThread(action), MacAnnotations.Show);

    public DesktopUnavailable Check()
    {
        var session = CGSession.GetProperties()?.Dictionary;
        if (session is null || session[CGSessionKeys.LoginDoneKey] is NSNumber { BoolValue: false })
            return DesktopUnavailable.NoInteractiveDesktop;
        if (session[CGSessionKeys.OnConsoleKey] is NSNumber { BoolValue: false })
            return DesktopUnavailable.Disconnected;
        if (session["CGSSessionScreenIsLocked"] is NSNumber { BoolValue: true })
            return DesktopUnavailable.Locked;
        // Preflight only: a tool call must not open a permission dialog on the user's Mac.
        return (CGPreflightScreenCaptureAccess(), AXIsProcessTrusted()) switch
        {
            (false, false) => DesktopUnavailable.ScreenRecordingAndAccessibilityRequired,
            (false, true) => DesktopUnavailable.ScreenRecordingRequired,
            (true, false) => DesktopUnavailable.AccessibilityRequired,
            _ => DesktopUnavailable.None,
        };
    }

    public IReadOnlyList<DesktopMonitor> Monitors()
    {
        if (CGGetActiveDisplayList(0, null, out var count) != 0 || count == 0)
            return [];
        var ids = new uint[count];
        if (CGGetActiveDisplayList(count, ids, out count) != 0)
            return [];
        var monitors = new List<DesktopMonitor>();
        for (var i = 0; i < count; i++)
        {
            var id = ids[i];
            var rect = CGDisplay.GetBounds((int)id);
            if (rect.Width > 0 && rect.Height > 0)
                monitors.Add(new DesktopMonitor(id.ToString(CultureInfo.InvariantCulture), (int)rect.X, (int)rect.Y,
                    (int)rect.Width, (int)rect.Height, id == CGDisplay.MainDisplayID));
        }
        return monitors;
    }

    public (int X, int Y)? Cursor()
    {
        using var pointer = new CGEvent((CGEventSource?)null);
        var location = pointer.Location;
        return ((int)Math.Floor(location.X), (int)Math.Floor(location.Y));
    }

    public bool CanPress(string key) => MacInput.Resolve(key) is not null;

    public bool Send(DesktopInput step) => input.Send(step);

    public async Task<DesktopImage> Capture(DesktopMonitor monitor, int width, int height, int maxBytes)
    {
        try
        {
            using var content = await SCShareableContent.GetShareableContentAsync(false, true);
            var id = uint.Parse(monitor.Device, CultureInfo.InvariantCulture);
            var display = content.Displays.FirstOrDefault(display => display.DisplayId == id)
                ?? throw new HostToolException("display_changed", "The display is no longer available. Check desktop_status and take a new screenshot.");
            using var filter = new SCContentFilter(display, Array.Empty<SCWindow>(), SCContentFilterOption.Exclude);
            using var config = new SCStreamConfiguration
            {
                Width = (nuint)width,
                Height = (nuint)height,
                ScalesToFit = true,
                ShowsCursor = false,
            };
            using var image = await SCScreenshotManager.CaptureImageAsync(filter, config);
            return Encode(image, maxBytes);
        }
        catch (NSErrorException error)
        {
            var state = Check();
            if (state is not (DesktopUnavailable.None or DesktopUnavailable.AccessibilityRequired))
                throw DesktopTools.Unavailable(state);
            if (error.Code == -3801) // SCStreamErrorUserDeclined
                throw DesktopTools.Unavailable(DesktopUnavailable.ScreenRecordingRequired);
            throw new HostToolException("desktop_unavailable", "ScreenCaptureKit couldn't capture this display: " + error.Error.LocalizedDescription);
        }
    }

    private static DesktopImage Encode(CGImage image, int maxBytes)
    {
        // Same size budget and lossless-first behavior as the Windows driver.
        foreach (var quality in new[] { 0f, 0.88f, 0.7f, 0.5f })
        {
            using var bytes = new NSMutableData();
            using var destination = CGImageDestination.Create(bytes, quality == 0 ? "public.png" : "public.jpeg", 1)
                ?? throw new IOException("Couldn't create a screenshot encoder.");
            var options = new CGImageDestinationOptions();
            if (quality != 0)
                options.LossyCompressionQuality = quality;
            destination.AddImage(image, options);
            if (destination.Close() && bytes.Length > 0 && bytes.Length <= (nuint)maxBytes)
                return new DesktopImage(bytes.ToArray(), quality == 0 ? "image/png" : "image/jpeg", (int)image.Width, (int)image.Height);
        }
        throw new IOException("Couldn't encode the screenshot within the image size limit.");
    }

    [DllImport(Graphics)]
    private static extern int CGGetActiveDisplayList(uint capacity, [Out] uint[]? displays, out uint count);

    [DllImport(Graphics)]
    [return: MarshalAs(UnmanagedType.I1)]
    private static extern bool CGPreflightScreenCaptureAccess();

    [DllImport("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices")]
    [return: MarshalAs(UnmanagedType.I1)]
    internal static extern bool AXIsProcessTrusted();
}
