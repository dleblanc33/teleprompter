-- Source for Teleprompter.app (built by scripts/build-app.sh).
-- Starts the teleprompter server, opens the controller in ONE Chrome app window (no tabs or address
-- bar) (the page sizes it to fill the screen, or restores its last size), closes that window and stops the server when you quit.
property ownsServer : false
property thePort : ""
property chromePath : "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
property lastLaunchEpoch : 0

-- Where the server files are: inside the app itself (DMG install) or next to it (project folder / zip).
on projectDir()
	set appPath to POSIX path of (path to me)
	set bundled to appPath & "Contents/Resources/teleprompter"
	try
		do shell script "test -f " & quoted form of (bundled & "/server/index.js")
		return bundled
	end try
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

-- The bundled Node runtime is built for Apple Silicon only. (hw.optional.arm64 is 1 on every Apple Silicon Mac,
-- even when this app is run under Rosetta, and missing on Intel Macs.)
on needsAppleSilicon()
	set dir to my projectDir()
	try
		do shell script "test -x " & quoted form of (dir & "/runtime/node")
	on error
		return false -- no bundled runtime: it uses the Node installed on this Mac, which runs on any Mac
	end try
	try
		return (do shell script "sysctl -n hw.optional.arm64 2>/dev/null || echo 0") is not "1"
	on error
		return false
	end try
end needsAppleSilicon

-- Look for Chrome in the usual places (the app window needs it).
on findChrome()
	repeat with c in {"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", (POSIX path of (path to home folder)) & "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}
		try
			do shell script "test -x " & quoted form of (c as text)
			set my chromePath to (c as text)
			return true
		end try
	end repeat
	return false
end findChrome

-- First launch only: say what macOS is about to ask for, and why.
on welcome()
	set marker to (POSIX path of (path to home folder)) & "Library/Application Support/lxblanc Teleprompter/welcome-done"
	set oldMarker to (POSIX path of (path to home folder)) & "Library/Application Support/ScreenCue Prompter/welcome-done" -- before the app was renamed
	try
		do shell script "test -f " & quoted form of marker & " || test -f " & quoted form of oldMarker
		return
	end try
	set msg to "Teleprompter opens in its own Chrome window on this Mac and shows a QR code, so your iPad can join over Wi-Fi (both on the same network)." & return & return & "macOS may ask you for a few things. Here is what each one is for:" & return & return & "• \"Teleprompter wants to control Google Chrome\": click OK. It only lets the app bring its window forward and close it when you quit." & return & return & "• \"Do you want node to accept incoming network connections?\": click Allow. Without it the iPad cannot connect." & return & return & "• Chrome asking to use the microphone: click Allow. It is only used by voice tracking."
	set r to display dialog msg with title "Welcome to Teleprompter" buttons {"Quit", "Continue"} default button "Continue" with icon note
	if button returned of r is "Quit" then
		quit
		error number -128
	end if
	try
		do shell script "mkdir -p \"$(dirname " & quoted form of marker & ")\" && touch " & quoted form of marker
	end try
end welcome

on run
	my logLine("starting")
	-- Opened straight from the disk image? It has to be copied to Applications first.
	if (POSIX path of (path to me)) starts with "/Volumes/" then
		display dialog "Please drag Teleprompter into the Applications folder first, then open it from there." & return & return & "(It cannot run from the disk image.)" with title "Teleprompter" buttons {"OK"} default button "OK" with icon caution
		quit
		return
	end if
	if my needsAppleSilicon() then
		display dialog "Teleprompter needs a Mac with Apple Silicon (M1 or newer)." & return & return & "This Mac has an Intel processor, so the app cannot run here. A Mac with an M-series chip will work." with title "Teleprompter" buttons {"OK"} default button "OK" with icon stop
		quit
		return
	end if
	if not my findChrome() then
		set r to display dialog "Teleprompter needs Google Chrome, which is not installed on this Mac." with title "Teleprompter" buttons {"Quit", "Get Chrome"} default button "Get Chrome" with icon caution
		if button returned of r is "Get Chrome" then do shell script "open https://www.google.com/chrome/"
		quit
		return
	end if
	my welcome()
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
