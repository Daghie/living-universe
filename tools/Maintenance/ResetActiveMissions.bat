@echo off
call "%~dp0ResetMissions.bat" %* -ActiveOnly
exit /b %errorlevel%
