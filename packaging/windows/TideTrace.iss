#ifndef MyAppVersion
  #define MyAppVersion "0.3.0"
#endif
#ifndef StagingDir
  #error StagingDir must point to the prepared Windows runtime directory
#endif
#ifndef OutputDir
  #define OutputDir "."
#endif
#ifndef LanguageFileDir
  #error LanguageFileDir must point to the verified Inno Setup language files
#endif

#define MyAppName "TideTrace"
#define MyAppPublisher "TideTrace"
#define MyAppExeName "TideTrace.exe"

[Setup]
AppId={{3AC183B1-F6C9-4BC5-8E62-78B14F41ED7A}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\TideTrace
DefaultGroupName=TideTrace
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir={#OutputDir}
OutputBaseFilename=TideTrace-Setup-x64
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
SetupLogging=yes
CloseApplications=yes
RestartApplications=no
UsePreviousAppDir=yes
UsePreviousTasks=yes
UninstallDisplayIcon={app}\{#MyAppExeName}
AppMutex=Local\TideTrace.Desktop.Instance
VersionInfoVersion={#MyAppVersion}
VersionInfoProductName=TideTrace
VersionInfoCompany=TideTrace
VersionInfoDescription=TideTrace environmental evidence desktop application

[Languages]
Name: "chinesesimplified"; MessagesFile: "{#LanguageFileDir}\ChineseSimplified.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
; Copy the complete staging tree. Single-file publishing can include companion
; native/managed files in addition to TideTrace.exe; an allow-list would
; silently omit a runtime component if the .NET or WebView2 SDK changes.
Source: "{#StagingDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\TideTrace"; Filename: "{app}\{#MyAppExeName}"
Name: "{autodesktop}\TideTrace"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\runtime\VC_redist.x64.exe"; Parameters: "/install /quiet /norestart"; StatusMsg: "正在准备本地视觉计算组件…"; Flags: runhidden waituntilterminated
Filename: "{app}\runtime\MicrosoftEdgeWebView2RuntimeInstallerX64.exe"; Parameters: "/silent /install"; StatusMsg: "正在准备本地网页运行组件…"; Flags: runhidden waituntilterminated skipifdoesntexist; Check: NeedsWebView2
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,TideTrace}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; Runtime build artifacts inside the program directory are safe to remove.
Type: filesandordirs; Name: "{app}\runtime"

[Code]
function RuntimeVersionAt(Root: Integer; const SubKey: String): Boolean;
var
  Version: String;
begin
  Result := RegQueryStringValue(Root, SubKey, 'pv', Version)
    and (Version <> '')
    and (Version <> '0.0.0.0');
end;

function NeedsWebView2(): Boolean;
begin
  Result := not (
    RuntimeVersionAt(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}')
    or RuntimeVersionAt(HKCU, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}')
    or RuntimeVersionAt(HKCU, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}')
  );
end;
