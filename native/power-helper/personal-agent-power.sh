#!/bin/sh
# Runs as root every 30 seconds (local.personal-agent.power). It keeps `pmset disablesleep` matched to the owner's
# setting: on while charging or above the chosen battery level, off otherwise. The only change it makes is that one.
# The setting file sits in a folder the user can write, so it is treated as hostile: never sourced or expanded,
# opened without following a link or waiting on a pipe, and read as "off" unless it is exactly the two lines.
set -u
PATH=/usr/bin:/bin:/usr/sbin:/sbin
LC_ALL=C
export PATH LC_ALL
unset IFS CDPATH PERL5LIB PERLLIB PERL5OPT

pmset=/usr/bin/pmset
log=/var/log/personal-agent-power.log
conf=
# Test overrides. Root never reads them.
if [ "$(/usr/bin/id -u)" != 0 ]; then
  pmset=${PMSET:-$pmset}
  conf=${CONF:-}
  log=${LOG:-$log}
fi
if [ -z "$conf" ]; then
  user=$(/usr/bin/stat -f %Su /dev/console)
  case $user in
    ''|root|.*|*[!A-Za-z0-9._-]*) ;;
    *) conf="/Users/$user/Library/Application Support/Personal Agent/power.conf" ;;
  esac
fi

# A command that never answers is killed, so one hung read cannot stop every later run.
limit() { /usr/bin/perl -e 'alarm 5; exec @ARGV; exit 127' "$@"; }

setting=$(/usr/bin/perl -T -e '
  use strict;
  use Fcntl;
  alarm 5;
  sysopen(my $file, $ARGV[0], O_RDONLY | O_NONBLOCK | O_NOFOLLOW) or exit 0;
  exit 0 unless -f $file;
  my $size = sysread($file, my $text, 64);
  exit 0 unless defined $size && $size < 64;
  print "$1 $2" if $text =~ /\Aenabled=([01])\nthreshold=([1-8][0-9]|90)\n?\z/;
' "$conf" 2>/dev/null)

want=0
reason=off
case $setting in
  "1 "[1-9][0-9])
    threshold=${setting#1 }
    battery=$(limit "$pmset" -g batt)
    case $battery in
      *"Now drawing from 'AC Power'"*) want=1; reason=charging ;;
      *)
        percent=$(printf '%s\n' "$battery" | /usr/bin/sed -n 's/.*InternalBattery.*[[:space:]]\([0-9]\{1,3\}\)%.*/\1/p')
        case $percent in
          [0-9]|[0-9][0-9]|100)
            if [ "$percent" -gt "$threshold" ]; then want=1; reason=above-threshold; else reason=battery-low; fi ;;
          *) reason=battery-unknown ;;
        esac ;;
    esac ;;
esac

# No SleepDisabled line means the setting has never been turned on.
if settings=$(limit "$pmset" -g); then
  current=$(printf '%s\n' "$settings" | /usr/bin/sed -n 's/^[[:space:]]*SleepDisabled[[:space:]]*\([01]\).*/\1/p')
  current=${current:-0}
else
  current=
fi
if [ "$current" != "$want" ] && limit "$pmset" -a disablesleep "$want"; then
  printf '%s disablesleep %s (%s)\n' "$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ)" "$want" "$reason" >> "$log"
elif [ "$current" != "$want" ]; then
  printf '%s disablesleep %s FAILED (%s)\n' "$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ)" "$want" "$reason" >> "$log"
fi
exit 0
