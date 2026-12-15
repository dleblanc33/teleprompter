-- Source for Teleprompter.app (built by scripts/build-app.sh).
-- Starts the teleprompter server, opens the controller in a Chrome app window (no tabs or address
-- bar), and stops the server again when you quit the app.
property ownsServer : false
property theURL : ""
property chromePath : "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

on projectDir()
	set appPath to POSIX path of (path to me)
	return do shell script "dirname " & quoted form of appPath
end projectDir

on logLine(msg)
	try
		do shell script "echo " & quoted form of ("app: " & msg) & " >> \"$HOME/Library/Logs/Teleprompter.log\""
	end try
end logLine

on openWindow()
	if theURL is "" then return
	try
		do shell script "test -x " & quoted form of chromePath
		do shell script quoted form of chromePath & " --app=" & quoted form of theURL & " >/dev/null 2>&1 &"
		my logLine("opened Chrome app window for " & theURL)
	on error errMsg
		my logLine("Chrome launch failed (" & errMsg & "), using the default browser")
		do shell script "open " & quoted form of theURL
	end try
end openWindow

on run
	my logLine("starting")
	set dir to projectDir()
	my logLine("project folder: " & dir)
	try
		set res to do shell script "bash " & quoted form of (dir & "/scripts/app-start.sh")
	on error errMsg
		set res to "ERROR " & errMsg
	end try
	my logLine("start script said: " & res)
	if res starts with "ERROR" then
		display dialog "Teleprompter could not start." & return & return & (text 7 thru -1 of res) with title "Teleprompter" buttons {"OK"} default button "OK" with icon stop
		quit
		return
	end if
	set AppleScript's text item delimiters to " "
	set parts to text items of res
	set theURL to "http://127.0.0.1:" & (item 1 of parts) & "/control"
	set ownsServer to ((item 2 of parts) is "started")
	my openWindow()
end run

-- Clicking the Dock icon again brings the window back.
on reopen
	my openWindow()
end reopen

on quit
	if ownsServer then
		try
			do shell script "bash " & quoted form of (my projectDir() & "/scripts/app-stop.sh")
		end try
	end if
	continue quit
end quit
