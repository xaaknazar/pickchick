@echo off
rem PickChick: Kaspi terminal link to a cash desk. Double-click it on the point server; Windows asks for administrator rights.
rem The wizard (kaspi-wizard.ps1) lies next to this file. Runbook: docs/operations/owner-kit-kaspi-webkassa.md.
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath powershell.exe -Verb RunAs -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','\"%~dp0kaspi-wizard.ps1\"')"
