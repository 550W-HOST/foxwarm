# UI Automation for the Foxwarm Node qualification on Windows. It drives the app the way a user
# does: the notification icon's callback opens the menu (sent to the app's own window, so the
# check doesn't depend on where Explorer shows the icon), menu items and TaskDialog buttons are
# invoked through UI Automation, and their texts are read back. Prints JSON.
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
using System.Runtime.InteropServices;
public static class FoxwarmNodeUi {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string className, string windowName);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, UIntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
}
'@
$automation = [Windows.Automation.AutomationElement]
$tree = [Windows.Automation.TreeScope]
$type = [Windows.Automation.ControlType]

function App-Window {
  $window = [FoxwarmNodeUi]::FindWindow('Foxwarm.NodeApp', $null)
  if ($window -eq [IntPtr]::Zero) { throw 'The Foxwarm Node window was not found' }
  $window
}

function App-Process {
  $processId = 0
  [void][FoxwarmNodeUi]::GetWindowThreadProcessId((App-Window), [ref]$processId)
  [int]$processId
}

function Wait-For([scriptblock]$Probe, [string]$Label) {
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  while ([DateTime]::UtcNow -lt $deadline) {
    $value = & $Probe
    if ($null -ne $value) { return $value }
    Start-Sleep -Milliseconds 100
  }
  throw "Timed out waiting for $Label"
}

# Top-level elements of the app's process with a window class.
function Top-Level([string]$ClassName) {
  $processId = App-Process
  $condition = [Windows.Automation.AndCondition]::new(
    [Windows.Automation.PropertyCondition]::new($automation::ProcessIdProperty, $processId),
    [Windows.Automation.PropertyCondition]::new($automation::ClassNameProperty, $ClassName)
  )
  $automation::RootElement.FindAll($tree::Children, $condition)
}

function Open-Menu {
  # The tray callback message (WM_APP + 1) with WM_LBUTTONUP.
  [void][FoxwarmNodeUi]::PostMessage((App-Window), 0x8001, [UIntPtr]::Zero, [IntPtr]0x202)
  Wait-For { $menus = Top-Level '#32768'; if ($menus.Count -gt 0) { $menus[$menus.Count - 1] } } 'the menu'
}

function Close-Menu {
  # WM_CANCELMODE ends menu tracking.
  [void][FoxwarmNodeUi]::PostMessage((App-Window), 0x1F, [UIntPtr]::Zero, [IntPtr]::Zero)
}

function Items($Menu) {
  $Menu.FindAll($tree::Children, [Windows.Automation.Condition]::TrueCondition) | ForEach-Object {
    $name = $_.Current.Name
    if ($_.Current.ControlType -eq $type::Separator -or [string]::IsNullOrEmpty($name)) { '-' }
    elseif (-not $_.Current.IsEnabled) { '[' + $name + ']' }
    else { $name }
  }
}

function Find-Item($Menu, [string]$Name) {
  foreach ($item in $Menu.FindAll($tree::Children, [Windows.Automation.Condition]::TrueCondition)) {
    if ($item.Current.Name.Trim() -eq $Name.Trim()) { return $item }
  }
  throw "Menu item not found: $Name"
}

function Dialog {
  Wait-For { $dialogs = Top-Level '#32770'; if ($dialogs.Count -gt 0) { $dialogs[0] } } 'a dialog'
}

switch ($Command) {
  'menu' {
    $menu = Open-Menu
    try { ConvertTo-Json -Compress @(Items $menu) } finally { Close-Menu }
  }
  'invoke' {
    $menu = Open-Menu
    $parts = $Path.Split('>')
    try {
      for ($index = 0; $index -lt $parts.Length - 1; $index++) {
        $before = (Top-Level '#32768').Count
        $parent = Find-Item $menu $parts[$index]
        $parent.GetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern).Expand()
        $menu = Wait-For { $menus = Top-Level '#32768'; if ($menus.Count -gt $before) { $menus[$menus.Count - 1] } } 'the submenu'
      }
      $item = Find-Item $menu $parts[$parts.Length - 1]
      $item.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
      ConvertTo-Json -Compress @{ invoked = $Path }
    } catch {
      Close-Menu
      throw
    }
  }
  'dialog' {
    $dialog = Dialog
    $texts = @($dialog.FindAll($tree::Descendants, [Windows.Automation.PropertyCondition]::new($automation::ControlTypeProperty, $type::Text)) | ForEach-Object { $_.Current.Name })
    $buttons = @($dialog.FindAll($tree::Descendants, [Windows.Automation.PropertyCondition]::new($automation::ControlTypeProperty, $type::Button)) | ForEach-Object { $_.Current.Name })
    ConvertTo-Json -Compress @{ title = $dialog.Current.Name; texts = $texts; buttons = $buttons }
  }
  'press' {
    $dialog = Dialog
    $button = $dialog.FindFirst($tree::Descendants, [Windows.Automation.AndCondition]::new(
      [Windows.Automation.PropertyCondition]::new($automation::ControlTypeProperty, $type::Button),
      [Windows.Automation.PropertyCondition]::new($automation::NameProperty, $Path)
    ))
    if ($null -eq $button) { throw "Button not found: $Path" }
    $button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    ConvertTo-Json -Compress @{ pressed = $Path }
  }
  'no-dialog' {
    Start-Sleep -Seconds $TimeoutSeconds
    ConvertTo-Json -Compress @{ dialogs = (Top-Level '#32770').Count }
  }
}
