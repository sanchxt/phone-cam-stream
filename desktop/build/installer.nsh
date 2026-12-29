!include x64.nsh
!include LogicLib.nsh
!include nsDialogs.nsh

; VB-CABLE, VB-Audio's virtual audio cable, ships with the app exactly as VB-Audio publishes it. Installing it is
; optional: a page offers it, and a silent install takes /cable. It is left alone when the app is removed.
!define CABLE_KEY "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\VB:VBCABLE {87459874-1236-4469}"

!macro customPageAfterChangeDir
  Var CableBox
  Var CableWanted

  Page custom CablePage CablePageLeave

  Function CablePage
    ; Nothing to offer on a PC that already has it.
    SetRegView 64
    ReadRegStr $0 HKLM "${CABLE_KEY}" "UninstallString"
    SetRegView lastused
    ${If} $0 != ""
      Abort
    ${EndIf}

    !insertmacro MUI_HEADER_TEXT "Microphone" "Optional: a virtual audio cable"
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}

    ${NSD_CreateLabel} 0 0 100% 36u "Phone Cam Stream can pass your phone's microphone, or a delayed PC microphone, to other apps. Windows needs a virtual audio cable for that. The camera works without one."
    Pop $0
    ${NSD_CreateCheckbox} 0 44u 100% 12u "Install VB-CABLE, a virtual audio cable by VB-Audio"
    Pop $CableBox
    ${If} $CableWanted == ${BST_CHECKED}
      ${NSD_Check} $CableBox
    ${EndIf}
    ${NSD_CreateLabel} 0 66u 100% 48u "VB-CABLE is donationware from vb-cable.com: all participations are welcome. You can also install it later from the app, under Sound. Windows may need a restart before the cable shows up."
    Pop $0

    nsDialogs::Show
  FunctionEnd

  Function CablePageLeave
    ${NSD_GetState} $CableBox $CableWanted
  FunctionEnd
!macroend

; Installed outside the Windows drive, the app keeps its settings in a data folder beside itself, and the uninstaller
; that every update runs first empties that whole folder. So the data is copied out once the app has closed, and copied
; back when the new files are in place. The original stays put until then, so a failed update loses nothing.
!include LogicLib.nsh
!include getProcessInfo.nsh
Var pid
!ifndef BUILD_UNINSTALLER
  Var OldDir
  Var KeptData
!endif

!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
  !ifndef BUILD_UNINSTALLER
    !insertmacro keepData
    !insertmacro freeDriver $OldDir
  !else
    !insertmacro freeDriver $INSTDIR
  !endif
!macroend

; Windows' camera service keeps the virtual camera's file open long after the app has closed, and an open file cannot be
; replaced. Stopping the service releases it. Windows starts the service again when a camera is next used.
!macro freeDriver DIR
  ${If} ${FileExists} "${DIR}\resources\vcam\PhoneCamSource.dll"
    StrCpy $R8 0
    ${Do}
      ClearErrors
      FileOpen $R9 "${DIR}\resources\vcam\PhoneCamSource.dll" a
      ${IfNot} ${Errors}
        FileClose $R9
        ${ExitDo}
      ${EndIf}
      nsExec::Exec '"$SYSDIR\sc.exe" stop FrameServer'
      Pop $R9
      Sleep 500
      IntOp $R8 $R8 + 1
    ${LoopUntil} $R8 >= 30
    ClearErrors
  ${EndIf}
!macroend

!macro keepData
  ReadRegStr $OldDir SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $OldDir == ""
    StrCpy $OldDir $INSTDIR
  ${EndIf}
  StrCpy $KeptData "$OldDir.keep"

  ; Without settings to copy, leave a copy from an interrupted update alone: it is put back below.
  ${If} ${FileExists} "$OldDir\data\settings.json"
    DetailPrint "Keeping your settings"
    RMDir /r "$KeptData"
    CreateDirectory "$KeptData"
    CopyFiles /SILENT "$OldDir\data\*.*" "$KeptData"
    ${IfNot} ${FileExists} "$KeptData\settings.json"
      CopyFiles /SILENT "$OldDir\data\settings.json" "$KeptData"
    ${EndIf}
    ${IfNot} ${FileExists} "$KeptData\settings.json"
      MessageBox MB_OK|MB_ICONSTOP "Your settings could not be copied to a safe place, so nothing was changed. Check that the drive has free space and try again." /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
  ClearErrors
!macroend

!macro customInstall
  ${If} ${FileExists} "$KeptData\settings.json"
    CreateDirectory "$INSTDIR\data"
    CopyFiles /SILENT "$KeptData\*.*" "$INSTDIR\data"
    ${If} ${FileExists} "$INSTDIR\data\settings.json"
      RMDir /r "$KeptData"
    ${EndIf}
    ClearErrors
  ${EndIf}

  ${DisableX64FSRedirection}
  ExecWait '"$SYSDIR\regsvr32.exe" /s "$INSTDIR\resources\vcam\PhoneCamSource.dll"'
  ${EnableX64FSRedirection}

  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/cable" $R1
  ${IfNot} ${Errors}
    StrCpy $CableWanted ${BST_CHECKED}
  ${EndIf}
  ${If} $CableWanted == ${BST_CHECKED}
    DetailPrint "Installing VB-CABLE"
    ExecWait '"$INSTDIR\resources\vbcable\VBCABLE_Setup_x64.exe" -i -h'
  ${EndIf}
!macroend

!macro customUnInstall
  ${DisableX64FSRedirection}
  ExecWait '"$SYSDIR\regsvr32.exe" /u /s "$INSTDIR\resources\vcam\PhoneCamSource.dll"'
  ${EnableX64FSRedirection}
!macroend
