-- Source for Teleprompter.app (built by scripts/build-app.sh).
-- Starts the teleprompter server, opens the controller in ONE Chrome app window (no tabs or address
-- bar) (the page sizes it to fill the screen, or restores its last size), closes that window and stops the server when you quit.
property ownsServer : false
property thePort : ""
property chromePath : "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
property lastLaunchEpoch : 0

on projectDir()
	set appPath to POSIX path of (path to me)
	return do shell script "dirname " & quoted form of appPath
end projectDir

on logLine(msg)
	try
		do shell script "echo " & quoted form of ("app: " & msg) & " >> \"$HOME/Library/Logs/Teleprompter.log\""
	end try
end logLine

-- How many controller windows opened by this app are connected to the server right now.
on windowCount()
	try
		set n to do shell script "curl -fs --max-time 2 -H 'X-Requested-With: teleprompter' http://127.0.0.1:" & thePort & "/api/app-windows | tr -dc '0-9'"
		return n as integer
	on error
		return 0
	end try
end windowCount

-- Bring the existing app window to the front. Asking Chrome for the window needs a one-time macOS
-- permission; without it we fall back to bringing Chrome forward.
on focusWindow()
	try
		tell application "Google Chrome"
			repeat with w in windows
				try
					if (URL of active tab of w) contains "/control?app=1" then
						if minimized of w then set minimized of w to false
						set index of w to 1
						activate
						return true
					end if
				end try
			end repeat
		end tell
	end try
	try
		do shell script "open -a 'Google Chrome'"
	end try
	return false
end focusWindow

-- Close the controller window this app opened (other Chrome windows and tabs are left alone).
-- Needs the same one-time Chrome permission as focusWindow; without it the window just stays open.
on closeWindow()
	try
		if application "Google Chrome" is running then
			tell application "Google Chrome"
				repeat with w in (reverse of (get windows))
					try
						if (URL of active tab of w) contains "/control?app=1" then close w
					end try
				end repeat
			end tell
			my logLine("closed the Chrome app window")
		end if
	on error errMsg
		my logLine("could not close the Chrome window (" & errMsg & ")")
	end try
end closeWindow

on openWindow()
	if thePort is "" then return
	set nowEpoch to (do shell script "date +%s") as integer
	-- one window only: if one is open (or was opened a moment ago), just raise it
	if (nowEpoch - lastLaunchEpoch) < 6 or my windowCount() > 0 then
		my logLine("window already open, bringing it forward")
		my focusWindow()
		return
	end if
	set theURL to "http://127.0.0.1:" & thePort & "/control?app=1"
	try
		do shell script "test -x " & quoted form of chromePath
		do shell script quoted form of chromePath & " --app=" & quoted form of theURL & " >/dev/null 2>&1 &"
		set lastLaunchEpoch to nowEpoch
		my logLine("opened Chrome app window")
	on error errMsg
		my logLine("Chrome launch failed (" & errMsg & "), using the default browser")
		do shell script "open " & quoted form of theURL
	end try
end openWindow

on run
	my logLine("starting")
	set dir to projectDir()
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
	set thePort to item 1 of parts
	set ownsServer to ((item 2 of parts) is "started")
	my openWindow()
end run

-- Clicking the Dock icon again raises the existing window instead of opening another.
on reopen
	my openWindow()
end reopen

on quit
	my closeWindow()
	if ownsServer then
		try
			do shell script "bash " & quoted form of (my projectDir() & "/scripts/app-stop.sh")
		end try
	end if
	continue quit
end quit
