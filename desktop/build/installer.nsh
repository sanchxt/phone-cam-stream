!include x64.nsh

!macro customInstall
  ${DisableX64FSRedirection}
  ExecWait '"$SYSDIR\regsvr32.exe" /s "$INSTDIR\resources\vcam\PhoneCamSource.dll"'
  ${EnableX64FSRedirection}
!macroend

!macro customUnInstall
  ${DisableX64FSRedirection}
  ExecWait '"$SYSDIR\regsvr32.exe" /u /s "$INSTDIR\resources\vcam\PhoneCamSource.dll"'
  ${EnableX64FSRedirection}
!macroend
