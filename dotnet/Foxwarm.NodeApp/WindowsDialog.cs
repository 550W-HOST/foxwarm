using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;

namespace Foxwarm.NodeApp;

// Shows a shared NodeAppDialog as a TaskDialog (Common Controls 6, from the manifest).
// Custom buttons carry the shared copy; Esc and the close button answer Cancel. The dialog
// has no owner, so it gets a taskbar button, and it asks for the foreground when created.
internal static unsafe class WindowsDialog
{
    private const int Accept = 1001;
    private const int Secondary = 1002;
    private const int Cancel = 2; // IDCANCEL

    private const int AllowCancellation = 0x0008;
    private const int TaskDialogCreated = 0;

    internal static NodeAppDialogResult Show(NodeAppDialog dialog)
    {
        var strings = new List<nint>();
        nint Text(string? value)
        {
            if (value is null)
                return 0;
            var pointer = Marshal.StringToHGlobalUni(value);
            strings.Add(pointer);
            return pointer;
        }
        var buttons = stackalloc Button[dialog.Buttons.Count];
        try
        {
            for (var index = 0; index < dialog.Buttons.Count; index++)
                buttons[index] = new Button
                {
                    Id = Id(dialog.Buttons[index].Result),
                    Text = Text(dialog.Buttons[index].Text),
                };
            var config = new Config
            {
                Size = (uint)sizeof(Config),
                Flags = AllowCancellation,
                WindowTitle = Text(dialog.Title),
                MainIcon = dialog.Icon switch
                {
                    NodeAppDialogIcon.Warning => 0xFFFF,
                    NodeAppDialogIcon.Error => 0xFFFE,
                    _ => 0xFFFD,
                },
                MainInstruction = Text(dialog.Heading),
                Content = dialog.Body.Count == 0 ? 0 : Text(string.Join("\n\n", dialog.Body)),
                ButtonCount = (uint)dialog.Buttons.Count,
                Buttons = buttons,
                DefaultButton = Id(dialog.DefaultButton),
                Callback = &Callback,
            };
            int chosen;
            var result = TaskDialogIndirect(&config, &chosen, null, null);
            if (result < 0)
                return NodeAppDialogResult.Cancel;
            return chosen switch
            {
                Accept => NodeAppDialogResult.Accept,
                Secondary => NodeAppDialogResult.Secondary,
                _ => NodeAppDialogResult.Cancel,
            };
        }
        finally
        {
            foreach (var pointer in strings)
                Marshal.FreeHGlobal(pointer);
        }
    }

    private static int Id(NodeAppDialogResult result) =>
        result switch
        {
            NodeAppDialogResult.Accept => Accept,
            NodeAppDialogResult.Secondary => Secondary,
            _ => Cancel,
        };

    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvStdcall)])]
    private static int Callback(nint window, uint notification, nuint wParam, nint lParam, nint data)
    {
        if (notification == TaskDialogCreated)
            Native.SetForegroundWindow(window);
        return 0;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct Button
    {
        public int Id;
        public nint Text;
    }

    // TASKDIALOGCONFIG, which commctrl.h declares with 1-byte packing.
    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct Config
    {
        public uint Size;
        public nint Parent;
        public nint Instance;
        public int Flags;
        public int CommonButtons;
        public nint WindowTitle;
        public nint MainIcon;
        public nint MainInstruction;
        public nint Content;
        public uint ButtonCount;
        public Button* Buttons;
        public int DefaultButton;
        public uint RadioButtonCount;
        public Button* RadioButtons;
        public int DefaultRadioButton;
        public nint VerificationText;
        public nint ExpandedInformation;
        public nint ExpandedControlText;
        public nint CollapsedControlText;
        public nint FooterIcon;
        public nint Footer;
        public delegate* unmanaged[Stdcall]<nint, uint, nuint, nint, nint, int> Callback;
        public nint CallbackData;
        public uint Width;
    }

    [DllImport("comctl32.dll")]
    private static extern int TaskDialogIndirect(Config* config, int* button, int* radio, int* verification);
}
