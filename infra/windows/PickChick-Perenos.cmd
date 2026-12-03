@echo off
rem PickChick: point server move. Double-click it; Windows asks for administrator rights.
rem The wizard (move-wizard.ps1) and the tool (move-point-server.ps1) lie next to this file.
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath powershell.exe -Verb RunAs -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','\"%~dp0move-wizard.ps1\"')"
