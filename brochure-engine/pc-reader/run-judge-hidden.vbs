' Runs the price alert judge for other sizes with no window (Task Scheduler,
' every minute; install-judge-task.ps1). Waits for it to finish, so runs
' never overlap.
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = fso.GetParentFolderName(WScript.ScriptFullName)
WScript.Quit shell.Run("node judge.mjs", 0, True)
