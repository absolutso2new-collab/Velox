!macro NSIS_HOOK_POSTINSTALL
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders" "My Video"
  StrCmp $0 "" 0 +2
    StrCpy $0 "$PROFILE\Videos"
  CreateDirectory "$0\compressions_video"
!macroend
