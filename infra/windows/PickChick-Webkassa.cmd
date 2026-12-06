@echo off
rem PickChick: automatic Webkassa receipts (live server kkm.webkassa.kz). Double-click it on the point server; Windows asks for administrator rights.
rem The wizard (webkassa-wizard.ps1) lies next to this file. Runbook: docs/operations/owner-kit-kaspi-webkassa.md.
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath powershell.exe -Verb RunAs -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','\"%~dp0webkassa-wizard.ps1\"')"
