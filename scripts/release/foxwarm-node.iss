; Foxwarm Node for Windows: a per-user Inno Setup installer for the published FoxwarmNode.exe
; directory. The node-app workflow compiles it from the NativeAOT publication:
;   ISCC.exe /DAppVersion=<version> /DSourceDir=<publication> /O<output> foxwarm-node.iss
; State (the protected credential, settings, logs) lives in %LOCALAPPDATA%\Foxwarm\Node and the
; Agents' files in %USERPROFILE%\Foxwarm; upgrades keep both. An interactive uninstallation
; asks whether to remove the state; it never removes %USERPROFILE%\Foxwarm.

#ifndef AppVersion
  #error Define AppVersion, the release version
#endif
#ifndef SourceDir
  #error Define SourceDir, the published Foxwarm Node directory
#endif
#define AppExe "FoxwarmNode.exe"
; Identifies the installation for upgrades and uninstallation; never change it.
#define AppGuid "D319C5AA-1188-473A-BB37-68B1BCF21D77"

[Setup]
AppId={{{#AppGuid}}
AppName=Foxwarm Node
AppVersion={#AppVersion}
AppVerName=Foxwarm Node {#AppVersion}
AppPublisher=Foxwarm Contributors
AppPublisherURL=https://foxwarm.net/
AppSupportURL=https://github.com/550W-HOST/foxwarm/issues
VersionInfoVersion={#AppVersion}
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
DefaultDirName={autopf}\Foxwarm Node
DisableProgramGroupPage=yes
UninstallDisplayName=Foxwarm Node
UninstallDisplayIcon={app}\{#AppExe}
SetupIconFile={#SourceDir}\FoxwarmNode.ico
WizardStyle=modern
OutputBaseFilename=foxwarm-node-win-x64-setup
Compression=lzma2/max
SolidCompression=yes
SetupMutex=FoxwarmNodeSetup
; Simplified Chinese for a Chinese Windows display language, English otherwise; /LANG= overrides it.
ShowLanguageDialog=no
LanguageDetectionMethod=uilanguage
; [Code] stops Foxwarm Node through its own exit path; the Restart Manager would not.
CloseApplications=no

[Languages]
; English comes first: it is the language when no other matches.
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[CustomMessages]
english.AutostartTask=Start Foxwarm Node when I sign in to Windows
english.StillRunning=Foxwarm Node is still running and could not be closed. Quit Foxwarm Node from its icon in the notification area, then try again.
english.RemoveConnection=Also remove this computer's connections to Foxwarm servers?%n%nThis deletes the saved pairings, settings and logs. Files in the Agent folders under %1 are kept.
chinesesimplified.AutostartTask=登录 Windows 时启动 Foxwarm Node
chinesesimplified.StillRunning=Foxwarm Node 仍在运行，无法关闭。请在通知区域图标的菜单中退出 Foxwarm Node，然后重试。
chinesesimplified.RemoveConnection=同时移除这台电脑与 Foxwarm 服务器的所有连接？%n%n这会删除保存的配对信息、设置和日志。%1 下各 Agent 文件夹中的文件会保留。

[Tasks]
Name: "autostart"; Description: "{cm:AutostartTask}"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Foxwarm Node"; Filename: "{app}\{#AppExe}"; WorkingDir: "{app}"

[Registry]
; The pairing link handler. The URL reaches the app as one argument; the app forwards it to the
; running copy and exits.
Root: HKCU; Subkey: "Software\Classes\foxwarm-node"; ValueType: string; ValueName: ""; ValueData: "URL:Foxwarm Node"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\foxwarm-node"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\foxwarm-node\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: """{app}\{#AppExe}"",0"
Root: HKCU; Subkey: "Software\Classes\foxwarm-node\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#AppExe}"" --open-url ""%1"""
; A sign-in start stays in the notification area. The menu's Start at login toggles the same value.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "FoxwarmNode"; ValueData: """{app}\{#AppExe}"" --background"; Flags: uninsdeletevalue; Tasks: autostart

[Run]
Filename: "{app}\{#AppExe}"; Description: "{cm:LaunchProgram,Foxwarm Node}"; Flags: nowait postinstall skipifsilent

[Code]
const
  RunKey = 'Software\Microsoft\Windows\CurrentVersion\Run';
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{{#AppGuid}}_is1';

// Asks the Foxwarm Node started from Directory to exit as its Quit menu item does (without the
// running-commands question), and waits until no process runs its executable.
function StopNode(Directory: String): Boolean;
var
  Executable: String;
  ResultCode: Integer;
begin
  Result := True;
  Executable := AddBackslash(Directory) + '{#AppExe}';
  if (Directory = '') or not FileExists(Executable) then
    exit;
  Log('Asking Foxwarm Node to exit: ' + Executable);
  // An executable that cannot be started is not running either.
  if not Exec(Executable, '--exit', ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    Log(Format('Could not run %s --exit (error %d)', [Executable, ResultCode]))
  else if ResultCode <> 0 then
  begin
    Log(Format('Foxwarm Node is still running (exit code %d)', [ResultCode]));
    Result := False;
  end;
end;

// Removes the previous version's files, recorded by its uninstaller, so files that a release no
// longer ships do not remain. A silent uninstallation keeps the state.
procedure RemovePreviousVersion;
var
  Command: String;
  ResultCode, Waited: Integer;
begin
  if not RegQueryStringValue(HKCU, UninstallKey, 'UninstallString', Command) or (Command = '') then
    exit;
  Log('Removing the previous version: ' + Command);
  if not Exec('>', Command + ' /VERYSILENT /SUPPRESSMSGBOXES /NORESTART', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) or (ResultCode <> 0) then
  begin
    Log(Format('The previous version was not removed (code %d); its files are replaced in place', [ResultCode]));
    exit;
  end;
  // The uninstaller's last step, removing itself and the empty directory, finishes after it exits.
  Waited := 0;
  while FileExists(RemoveQuotes(Command)) and (Waited < 10000) do
  begin
    Sleep(100);
    Waited := Waited + 100;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Previous: String;
begin
  Result := CustomMessage('StillRunning');
  if not StopNode(ExpandConstant('{app}')) then
    exit;
  // The previous installation is normally {app}; a /DIR parameter can choose another directory.
  if RegQueryStringValue(HKCU, UninstallKey, 'InstallLocation', Previous) then
    if CompareText(AddBackslash(Previous), AddBackslash(ExpandConstant('{app}'))) <> 0 then
      if not StopNode(Previous) then
        exit;
  RemovePreviousVersion;
  Result := '';
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  // A reinstall without the task removes an earlier sign-in start.
  if (CurStep = ssPostInstall) and not WizardIsTaskSelected('autostart') then
    RegDeleteValue(HKCU, RunKey, 'FoxwarmNode');
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  State: String;
begin
  // After the confirmation and before anything is removed; Abort ends the uninstallation here.
  if CurUninstallStep = usAppMutexCheck then
    while not StopNode(ExpandConstant('{app}')) do
      if SuppressibleMsgBox(CustomMessage('StillRunning'), mbError, MB_RETRYCANCEL, IDCANCEL) <> IDRETRY then
        Abort;
  if CurUninstallStep = usPostUninstall then
  begin
    // The menu may have written the sign-in start without the installer's task.
    RegDeleteValue(HKCU, RunKey, 'FoxwarmNode');
    // An upgrade runs this silently: the connection stays. Interactively, ask (default Yes).
    State := ExpandConstant('{localappdata}\Foxwarm\Node');
    if not UninstallSilent and DirExists(State) then
      if MsgBox(FmtMessage(CustomMessage('RemoveConnection'), [ExpandConstant('{%USERPROFILE}\Foxwarm')]), mbConfirmation, MB_YESNO) = IDYES then
      begin
        Log('Removing the connection and app state: ' + State);
        DelTree(State, True, True, True);
      end;
  end;
end;
