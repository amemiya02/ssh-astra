#!/bin/sh
# The port knocking daemon of the `knock` test service (test-only).
#
#   knock-gate.sh knock N   a knock on the sequence's N-th port arrived
#   knock-gate.sh ssh LAST  a connection to port 22: passed on to sshd
#                           (127.0.0.1:2222) only right after the whole
#                           sequence of LAST knocks, else closed at once
#
# The state is how many knocks of the sequence arrived in order. Any
# connection to port 22 uses it up, so every connect must knock again.
set -eu
dir=/run/knock
mkdir -p "$dir"
state="$dir/state"
exec 9>"$dir/lock"
flock 9
have=$(cat "$state" 2>/dev/null || echo 0)
case "$1" in
    knock)
        if [ "$2" -eq $((have + 1)) ]; then
            echo "$2" >"$state"
        elif [ "$2" -eq 1 ]; then
            echo 1 >"$state"
        else
            echo 0 >"$state"
        fi
        ;;
    ssh)
        echo 0 >"$state"
        flock -u 9
        if [ "$have" -eq "$2" ]; then
            exec socat - TCP:127.0.0.1:2222
        fi
        ;;
esac
