# UI driving for the Foxwarm Node qualification on Windows, the way a user does it. The
# notification icon's callback opens the menu (sent to the app's own window, so the check doesn't
# depend on where Explorer shows the icon). The menu's items are read from the menu itself
# (MN_GETHMENU) and chosen with a real mouse click at the item, because UI Automation exposes a
# TrackPopupMenu menu as an empty pane. TaskDialog texts are read through UI Automation; its
# buttons (CCPushButton windows, exposed as panes without patterns) are pressed with BM_CLICK.
# Needs an unlocked interactive session. Prints JSON.
#   windows-ui.ps1 -Command menu
#   windows-ui.ps1 -Command invoke -Path 'Pause'            (or 'row text>Stop' for a submenu)
#   windows-ui.ps1 -Command dialog
#   windows-ui.ps1 -Command press -Path 'Connect'
param(
  [Parameter(Mandatory = $true)][ValidateSet('menu', 'invoke', 'dialog', 'press', 'no-dialog')][string]$Command,
  [string]$Path = '',
  [int]$TimeoutSeconds = 20
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class FoxwarmNodeUi {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string className, string windowName);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string className, string windowName);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, UIntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] static extern int GetMenuItemCount(IntPtr menu);
  [DllImport("user32.dll")] static extern uint GetMenuState(IntPtr menu, uint item, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetMenuString(IntPtr menu, uint item, StringBuilder text, int length, uint flags);
  [DllImport("user32.dll")] static extern bool GetMenuItemRect(IntPtr window, IntPtr menu, uint item, out Rect rect);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags, int x, int y, uint data, UIntPtr extra);
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }

  // Visible popup menus of a process as {window, HMENU}, in z-order (top-most first).
  public static List<IntPtr[]> Menus(uint processId) {
    var result = new List<IntPtr[]>();
    IntPtr window = IntPtr.Zero;
    while ((window = FindWindowEx(IntPtr.Zero, window, "#32768", null)) != IntPtr.Zero) {
      uint owner;
      GetWindowThreadProcessId(window, out owner);
      if (owner != processId || !IsWindowVisible(window)) continue;
      var menu = SendMessage(window, 0x01E1, IntPtr.Zero, IntPtr.Zero); // MN_GETHMENU
      if (menu != IntPtr.Zero) result.Add(new[] { window, menu });
    }
    return result;
  }

  // "-" for a separator, "[text]" for a disabled item, "text >" for a submenu.
  public static string[] Items(IntPtr menu) {
    var count = GetMenuItemCount(menu);
    var items = new string[Math.Max(count, 0)];
    for (uint index = 0; index < items.Length; index++) {
      var state = GetMenuState(menu, index, 0x400); // MF_BYPOSITION
      var text = new StringBuilder(512);
      GetMenuString(menu, index, text, 512, 0x400);
      var name = text.ToString().Replace("&&", "&");
      // For a submenu (MF_POPUP) the high byte holds its item count, not flags.
      var popup = (state & 0x10) != 0;
      var flags = popup ? state & 0xFF : state;
      if ((flags & 0x800) != 0) items[index] = "-";
      else if ((flags & 0x3) != 0) items[index] = "[" + name + "]";
      else if (popup) items[index] = name + " >";
      else items[index] = name;
    }
    return items;
  }

  // Moves the pointer to an item and clicks it (hovering opens a submenu).
  public static void Click(IntPtr menu, uint index, bool click) {
    Rect rect;
    if (!GetMenuItemRect(IntPtr.Zero, menu, index, out rect)) throw new InvalidOperationException("No rectangle for menu item " + index);
    SetCursorPos((rect.Left + rect.Right) / 2, (rect.Top + rect.Bottom) / 2);
    System.Threading.Thread.Sleep(150);
    if (click) {
      mouse_event(0x2, 0, 0, 0, UIntPtr.Zero); // LEFTDOWN
      mouse_event(0x4, 0, 0, 0, UIntPtr.Zero); // LEFTUP
    }
  }
}
'@
$automation = [Windows.Automation.AutomationElement]
$tree = [Windows.Automation.TreeScope]
$type = [Windows.Automation.ControlType]

function Wait-For([scriptblock]$Probe, [string]$Label) {
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  while ([DateTime]::UtcNow -lt $deadline) {
    $value = & $Probe
    if ($null -ne $value) { return $value }
    Start-Sleep -Milliseconds 100
  }
  throw "Timed out waiting for $Label"
}

function App-Window {
  # A copy that is still starting has no window yet.
  Wait-For { $window = [FoxwarmNodeUi]::FindWindow('Foxwarm.NodeApp', [NullString]::Value); if ($window -ne [IntPtr]::Zero) { $window } } 'the Foxwarm Node window'
}

function App-Process {
  $processId = 0
  [void][FoxwarmNodeUi]::GetWindowThreadProcessId((App-Window), [ref]$processId)
  [uint32]$processId
}

# Top-level elements of the app's process with a window class.
function Top-Level([string]$ClassName) {
  $condition = [Windows.Automation.AndCondition]::new(
    [Windows.Automation.PropertyCondition]::new($automation::ProcessIdProperty, [int](App-Process)),
    [Windows.Automation.PropertyCondition]::new($automation::ClassNameProperty, $ClassName)
  )
  $automation::RootElement.FindAll($tree::Children, $condition)
}

# The open menus, outermost first.
function Menus {
  $found = [FoxwarmNodeUi]::Menus((App-Process))
  $found.Reverse()
  , $found
}

function Open-Menu {
  # The tray callback message (WM_APP + 1) with WM_LBUTTONUP.
  [void][FoxwarmNodeUi]::PostMessage((App-Window), 0x8001, [UIntPtr]::Zero, [IntPtr]0x202)
  Wait-For { $menus = Menus; if ($menus.Count -gt 0) { , $menus[0] } } 'the menu'
}

function Close-Menu {
  # WM_CANCELMODE ends menu tracking.
  [void][FoxwarmNodeUi]::PostMessage((App-Window), 0x1F, [UIntPtr]::Zero, [IntPtr]::Zero)
}

function Index-Of([IntPtr]$Menu, [string]$Name) {
  $items = [FoxwarmNodeUi]::Items($Menu)
  for ($index = 0; $index -lt $items.Length; $index++) {
    $text = $items[$index] -replace ' >$', ''
    if ($text.Trim() -eq $Name.Trim()) { return $index }
  }
  throw "Menu item not found: $Name (have: $($items -join ' | '))"
}

# The TaskDialog's buttons in order: CCPushButton windows (or Button elements elsewhere).
function Buttons($Dialog) {
  $Dialog.FindAll($tree::Descendants, [Windows.Automation.OrCondition]::new(
    [Windows.Automation.PropertyCondition]::new($automation::ClassNameProperty, 'CCPushButton'),
    [Windows.Automation.PropertyCondition]::new($automation::ControlTypeProperty, $type::Button)
  ))
}

function Dialog {
  Wait-For { $dialogs = Top-Level '#32770'; if ($dialogs.Count -gt 0) { $dialogs[0] } } 'a dialog'
}

switch ($Command) {
  'menu' {
    $menu = Open-Menu
    try { ConvertTo-Json -Compress @([FoxwarmNodeUi]::Items($menu[1]) | ForEach-Object { $_ -replace ' >$', '' }) } finally { Close-Menu }
  }
  'invoke' {
    $menu = Open-Menu
    $parts = $Path.Split('>')
    try {
      for ($level = 0; $level -lt $parts.Length - 1; $level++) {
        $index = Index-Of $menu[1] $parts[$level]
        [FoxwarmNodeUi]::Click($menu[1], [uint32]$index, $false)
        $depth = $level + 2
        $menu = Wait-For { $menus = Menus; if ($menus.Count -ge $depth) { , $menus[$depth - 1] } } 'the submenu'
      }
      $index = Index-Of $menu[1] $parts[$parts.Length - 1]
      # A click during the menu's fade-in animation can be lost: the menu then stays open, and
      # the click is repeated once.
      Start-Sleep -Milliseconds 300
      $owner = App-Process
      [FoxwarmNodeUi]::Click($menu[1], [uint32]$index, $true)
      $closed = $false
      # The app may exit on this click (Quit); its window is then gone.
      for ($wait = 0; $wait -lt 15 -and -not $closed; $wait++) { Start-Sleep -Milliseconds 100; $closed = [FoxwarmNodeUi]::Menus($owner).Count -eq 0 }
      if (-not $closed) { [FoxwarmNodeUi]::Click($menu[1], [uint32]$index, $true) }
      ConvertTo-Json -Compress @{ invoked = $Path }
    } catch {
      Close-Menu
      throw
    }
  }
  'dialog' {
    $dialog = Dialog
    $texts = @($dialog.FindAll($tree::Descendants, [Windows.Automation.PropertyCondition]::new($automation::ControlTypeProperty, $type::Text)) | ForEach-Object { $_.Current.Name })
    $buttons = @(Buttons $dialog | ForEach-Object { $_.Current.Name })
    ConvertTo-Json -Compress @{ title = $dialog.Current.Name; texts = $texts; buttons = $buttons }
  }
  'press' {
    $dialog = Dialog
    $button = Buttons $dialog | Where-Object { $_.Current.Name -eq $Path } | Select-Object -First 1
    if ($null -eq $button) { throw "Button not found: $Path" }
    # BM_CLICK, as a click on the button.
    [void][FoxwarmNodeUi]::PostMessage([IntPtr]$button.Current.NativeWindowHandle, 0xF5, [UIntPtr]::Zero, [IntPtr]::Zero)
    ConvertTo-Json -Compress @{ pressed = $Path }
  }
  'no-dialog' {
    Start-Sleep -Seconds $TimeoutSeconds
    ConvertTo-Json -Compress @{ dialogs = (Top-Level '#32770').Count }
  }
}
