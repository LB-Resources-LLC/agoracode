Option Explicit
Dim fso, shell, scriptDir, ps1, cmd, argStr, i
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = fso.BuildPath(scriptDir, "launch_app.ps1")
argStr = ""
For i = 0 To WScript.Arguments.Count - 1
  argStr = argStr & " " & WScript.Arguments(i)
Next
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """" & argStr
shell.Run cmd, 0, False
