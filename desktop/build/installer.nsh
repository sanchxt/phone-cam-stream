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

!macro customInstall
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

  ; The app has no auto-updater, so drop the copy of the installer that would otherwise stay in the user profile.
  SetShellVarContext current
  RMDir /r "$LOCALAPPDATA\phone-cam-stream-updater"
  SetShellVarContext all
!macroend

!macro customUnInstall
  ${DisableX64FSRedirection}
  ExecWait '"$SYSDIR\regsvr32.exe" /u /s "$INSTDIR\resources\vcam\PhoneCamSource.dll"'
  ${EnableX64FSRedirection}
!macroend
