Unicode true
!include "MUI2.nsh"
!include "WinVer.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"

!ifndef STAGING_DIR
  !error "Set STAGING_DIR to the prepared Windows x64 payload"
!endif
!ifndef OUTPUT_FILE
  !error "Set OUTPUT_FILE to the Windows installer path"
!endif

!define PRODUCT_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\TideTrace"
!define LEGACY_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\{3AC183B1-F6C9-4BC5-8E62-78B14F41ED7A}_is1"
!define WEBVIEW_KEY "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

Name "TideTrace"
OutFile "${OUTPUT_FILE}"
InstallDir "$PROGRAMFILES64\TideTrace"
RequestExecutionLevel admin
SetCompressor zlib
VIProductVersion "0.3.0.1"
VIAddVersionKey "ProductName" "TideTrace"
VIAddVersionKey "LegalCopyright" "TideTrace Contributors"
VIAddVersionKey "FileDescription" "TideTrace Windows x64 Installer"
VIAddVersionKey "FileVersion" "0.3.0.1"
VIAddVersionKey "ProductVersion" "0.3.0"

!define MUI_FINISHPAGE_RUN "$INSTDIR\TideTrace.exe"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

LangString MainLabel ${LANG_SIMPCHINESE} "TideTrace 程序和离线运行组件"
LangString MainLabel ${LANG_ENGLISH} "TideTrace and offline runtime"
LangString DesktopLabel ${LANG_SIMPCHINESE} "创建桌面快捷方式"
LangString DesktopLabel ${LANG_ENGLISH} "Create desktop shortcut"
LangString CloseApp ${LANG_SIMPCHINESE} "请先退出正在运行的 TideTrace，再继续。"
LangString CloseApp ${LANG_ENGLISH} "Close TideTrace before continuing."
LangString Unsupported ${LANG_SIMPCHINESE} "此安装包需要 Windows 10 或更新版本及 x64 系统。"
LangString Unsupported ${LANG_ENGLISH} "Windows 10 or later on x64 is required."
LangString LegacyFailed ${LANG_SIMPCHINESE} "旧版程序卸载失败。请关闭 TideTrace 并重试。"
LangString LegacyFailed ${LANG_ENGLISH} "The previous install could not be removed. Close TideTrace and retry."
LangString RuntimeFailed ${LANG_SIMPCHINESE} "运行组件安装失败。退出代码：$0"
LangString RuntimeFailed ${LANG_ENGLISH} "Runtime installation failed. Exit code: $0"

Function .onInit
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP "$(Unsupported)" /SD IDOK
    Abort
  ${EndIf}
  SetRegView 64
  ReadRegStr $0 HKLM "${PRODUCT_KEY}" "InstallLocation"
  ${If} $0 == ""
    ReadRegStr $0 HKLM "${LEGACY_KEY}" "InstallLocation"
  ${EndIf}
  ${If} $0 != ""
    StrCpy $INSTDIR $0
  ${EndIf}
FunctionEnd

!macro RequireClosed
  System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\TideTrace.Desktop.Instance") p .r0'
  ${If} $0 P<> 0
    System::Call 'kernel32::CloseHandle(p r0)'
    MessageBox MB_ICONSTOP "$(CloseApp)" /SD IDOK
    Abort
  ${EndIf}
!macroend

Section "$(MainLabel)"
  SectionIn RO
  SetRegView 64
  SetShellVarContext all
  !insertmacro RequireClosed

  ReadRegStr $1 HKLM "${LEGACY_KEY}" "InstallLocation"
  ${If} $1 == "$INSTDIR"
  ${AndIf} ${FileExists} "$INSTDIR\unins000.exe"
    ExecWait '"$INSTDIR\unins000.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART' $0
    ${If} $0 != 0
      Abort "$(LegacyFailed)"
    ${EndIf}
  ${EndIf}

  SetOutPath "$INSTDIR"
  File /r "${STAGING_DIR}/*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "${PRODUCT_KEY}" "DisplayName" "TideTrace"
  WriteRegStr HKLM "${PRODUCT_KEY}" "DisplayVersion" "0.3.0"
  WriteRegStr HKLM "${PRODUCT_KEY}" "Publisher" "TideTrace"
  WriteRegStr HKLM "${PRODUCT_KEY}" "DisplayIcon" "$INSTDIR\TideTrace.exe"
  WriteRegStr HKLM "${PRODUCT_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${PRODUCT_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKLM "${PRODUCT_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${PRODUCT_KEY}" "NoRepair" 1
  CreateDirectory "$SMPROGRAMS\TideTrace"
  CreateShortCut "$SMPROGRAMS\TideTrace\TideTrace.lnk" "$INSTDIR\TideTrace.exe"

  ExecWait '"$INSTDIR\runtime\VC_redist.x64.exe" /install /quiet /norestart' $0
  ${If} $0 == 3010
    SetRebootFlag true
  ${ElseIf} $0 != 0
  ${AndIf} $0 != 1638
  ${AndIf} $0 != -2147023258
    Abort "$(RuntimeFailed)"
  ${EndIf}

  SetRegView 32
  ReadRegStr $1 HKLM "${WEBVIEW_KEY}" "pv"
  ${If} $1 == ""
  ${OrIf} $1 == "0.0.0.0"
    ReadRegStr $1 HKCU "${WEBVIEW_KEY}" "pv"
  ${EndIf}
  SetRegView 64
  ${If} $1 == ""
  ${OrIf} $1 == "0.0.0.0"
    ExecWait '"$INSTDIR\runtime\MicrosoftEdgeWebView2RuntimeInstallerX64.exe" /silent /install' $0
    ${If} $0 == 3010
      SetRebootFlag true
    ${ElseIf} $0 != 0
      Abort "$(RuntimeFailed)"
    ${EndIf}
  ${EndIf}
SectionEnd

Section /o "$(DesktopLabel)"
  CreateShortCut "$DESKTOP\TideTrace.lnk" "$INSTDIR\TideTrace.exe"
SectionEnd

Section "Uninstall"
  !insertmacro RequireClosed
  SetRegView 64
  SetShellVarContext all
  Delete "$DESKTOP\TideTrace.lnk"
  Delete "$SMPROGRAMS\TideTrace\TideTrace.lnk"
  RMDir "$SMPROGRAMS\TideTrace"
  Delete "$INSTDIR\TideTrace.exe"
  Delete "$INSTDIR\Microsoft.Web.WebView2.Core.xml"
  Delete "$INSTDIR\Microsoft.Web.WebView2.WinForms.xml"
  Delete "$INSTDIR\Microsoft.Web.WebView2.Wpf.xml"
  Delete "$INSTDIR\README.txt"
  RMDir /r "$INSTDIR\runtime"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKLM "${PRODUCT_KEY}"
SectionEnd
