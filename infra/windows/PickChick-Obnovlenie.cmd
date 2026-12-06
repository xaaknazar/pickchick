@echo off
rem PickChick: point server upgrade to schema 038. Double-click it; Windows asks for administrator rights.
rem The wizard (upgrade-wizard.ps1) lies next to this file, the tools in the windows folder.
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath powershell.exe -Verb RunAs -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','\"%~dp0upgrade-wizard.ps1\"')"
