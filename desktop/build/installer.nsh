!include x64.nsh

!macro customInstall
  ${DisableX64FSRedirection}
  ExecWait '"$SYSDIR\regsvr32.exe" /s "$INSTDIR\resources\vcam\PhoneCamSource.dll"'
  ${EnableX64FSRedirection}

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
