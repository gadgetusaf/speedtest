#!/bin/sh
# Installs the problem finder on this computer, checks that it runs and restarts,
# and removes it again. For GitHub's throwaway computers: it leaves results behind.
set -eu
[ -n "${CI:-}" ] || { echo "This changes the computer it runs on, so it only runs on GitHub."; exit 1; }
cd "$(dirname "$0")/../server"
case $(uname -s) in
  Linux | Darwin) finder=./finder admin=sudo ;;
  *) finder=./finder.exe admin= ;;
esac
go build -o $finder ./cmd/finder
own="$HOME/.config/speedtest-finder"
if [ "$(uname -s)" = Linux ]; then # settings from before the install must come along
  mkdir -p "$own"
  echo '{"address":"http://127.0.0.1:9/x","after":120000}' > "$own/alert.json"
fi
$admin $finder install -site 'https://example.com/?a=1&b=%20'
sleep 70 # it saves once a minute
report() { if [ "$(uname -s)" = Linux ]; then sudo $finder report; else $finder report; fi; }
report | tee report.txt
grep -q 'Watched for' report.txt
grep -q 'No outages' report.txt
if [ "$(uname -s)" = Linux ]; then
  echo "-- the installed finder must have those settings, and be able to read them"
  sudo journalctl -u speedtest-finder | grep 'Outage alerts are on'
  [ ! -e "$own/alert.json" ]
fi

echo "-- installing again must replace it, and keep the results"
$admin $finder install | tee install.txt
grep 'is running' install.txt
grep -F "Keeping the options from before: '-site=https://example.com/?a=1&b=%20'" install.txt
report | grep 'Watched for'
if [ -z "$admin" ]; then
  echo "-- on Windows it must run without anyone logged in, and come back after a crash"
  owner() { powershell -Command "Get-CimInstance Win32_Process -Filter \"name='speedtest-finder.exe'\" | Invoke-CimMethod -MethodName GetOwner | ForEach-Object User"; }
  owner | grep -i 'LOCAL SERVICE'
  powershell -Command 'icacls $env:ProgramData\speedtest-finder; Get-Content $env:ProgramData\speedtest-finder\finder.log'
  powershell -Command 'Stop-Process -Force -Name speedtest-finder'
  for _ in $(seq 34); do sleep 10; owner | grep -qi 'LOCAL SERVICE' && break; done
  owner | grep -i 'LOCAL SERVICE'
fi
if [ -n "$admin" ]; then
  echo "-- it must come back after a crash"
  sudo pkill -9 -f '[s]peedtest-finder run'
  sleep 25
  pgrep -f '[s]peedtest-finder run'
fi

if [ "$(uname -s)" = Linux ]; then
  echo "-- after \"sudo finder run\", which uses the same folder, it must still start"
  works() { sleep 5; [ "$(systemctl is-active speedtest-finder)" = active ] || { sudo journalctl -n 20 -u speedtest-finder; exit 1; }; }
  sudo systemctl stop speedtest-finder
  sudo timeout -s INT 10 $finder run || true # its own way to say that time is up
  sudo systemctl start speedtest-finder
  works
  echo "-- installing again must mend what an older finder left there as root's"
  sudo systemctl stop speedtest-finder
  sudo chown root:root /var/lib/speedtest-finder/results.jsonl
  $admin $finder install | grep 'is running'
  works
fi

echo "-- removing"
$admin $finder uninstall
# Not with "!", as "set -e" doesn't stop for that.
if [ -n "$admin" ]; then left=$(pgrep -f '[s]peedtest-finder run' || true); else tasklist >tasks.txt; left=$(grep -i speedtest-finder tasks.txt || true); fi
[ -z "$left" ] || { echo "it still runs after uninstall: $left"; exit 1; }
report | grep 'Watched for'
$admin $finder uninstall # nothing left to do is fine
rm -f $finder report.txt install.txt tasks.txt
