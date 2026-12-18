; Morse's additions to the Tauri NSIS installer (tauri.conf.json:
; bundle.windows.nsis.installerHooks). Checked by tests/app/nsis-hooks.test.js.
;
; 1. Before installing: take away the Electron Morse (2.0.7 and earlier).
;    It was a per-user electron-builder install, usually in
;    %LOCALAPPDATA%\Programs\morse, recorded under HKCU\Software\<its GUID>
;    (InstallLocation). Its own uninstaller runs silently and waits
;    (_?= keeps it in place, so ExecWait really waits): it ends Morse's
;    processes running from that folder (the app and its service), removes
;    the files, the shortcuts and its uninstall entry, and keeps the person's
;    data (%APPDATA%\Morse and ~\.morse are never touched). Nothing is done
;    unless that folder holds "Uninstall Morse.exe".
;
; 2. After installing: open Morse again when asked. The Electron builds'
;    updater runs this installer as `<installer> --updated /S --force-run`
;    for Restart to update. Tauri's installer reads only /R for that, so
;    --force-run is read here. (`--updated /S` alone, the update on quit,
;    installs without opening Morse, as before.)
;
; The GUID is electron-builder's: UUID v5 of the appId (app.morse.desktop) in
; its namespace 50e065bc-3134-11e6-9bab-38c9862bdaf3.

!define MORSE_ELECTRON_GUID "9dd29b8a-9b05-54b3-978f-fc113c057e9e"
!define MORSE_ELECTRON_UNINSTALLER "Uninstall Morse.exe"

!macro NSIS_HOOK_PREINSTALL
  Push $0
  Push $1
  ReadRegStr $0 HKCU "Software\${MORSE_ELECTRON_GUID}" "InstallLocation"
  ${If} $0 == ""
    StrCpy $0 "$LOCALAPPDATA\Programs\morse"
  ${EndIf}
  ; Never the folder this installer writes to.
  ${If} $0 != $INSTDIR
  ${AndIf} ${FileExists} "$0\${MORSE_ELECTRON_UNINSTALLER}"
    DetailPrint "Removing the previous Morse from $0"
    ClearErrors
    ExecWait '"$0\${MORSE_ELECTRON_UNINSTALLER}" /S /currentuser _?=$0' $1
    ${If} ${Errors}
    ${OrIf} $1 != 0
      DetailPrint "The previous Morse's uninstaller stopped ($1); its folder stays"
    ${Else}
      ; _?= leaves the uninstaller itself behind; the folder goes only if that was all.
      Delete "$0\${MORSE_ELECTRON_UNINSTALLER}"
      RMDir "$0"
      DeleteRegKey HKCU "Software\${MORSE_ELECTRON_GUID}"
      DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${MORSE_ELECTRON_GUID}"
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Push $0
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "--force-run" $0
  ${IfNot} ${Errors}
    ; As the person, not elevated (the same call Tauri's own /R uses).
    nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
    Pop $0 ; RunAsUser leaves its result on the stack
  ${EndIf}
  Pop $0
!macroend
