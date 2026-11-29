# Prints one "proc" line per process, at most 2000: process id, CPU seconds
# used so far, resident KiB, user, then the command line cut to 256 bytes
# with control characters as "?". The core turns CPU seconds into a share
# between two samples. Nothing is printed when ps fails.
sample_processes() {
    # ps reports whole seconds on Linux; /proc counts clock ticks.
    hz=0
    if [ "$system" = linux ]; then
        hz=$(getconf CLK_TCK 2>/dev/null)
        case $hz in '' | *[!0-9]* | 0) hz=100 ;; esac
    fi
    {
        if [ "$system" = linux ]; then
            cat /proc/[0-9]*/stat 2>/dev/null
            printf '@ps\n'
            ps -ww -A -o pid= -o user:32= -o rss= -o args= 2>/dev/null
        else
            printf '@ps\n'
            ps -ww -A -o pid= -o user= -o time= -o rss= -o args= 2>/dev/null
        fi
    } | awk -v hz="$hz" '
        function rest(line, skip,  i) {
            for (i = 0; i < skip; i++) sub(/^[[:space:]]*[^[:space:]]+/, "", line)
            sub(/^[[:space:]]+/, "", line)
            return line
        }
        # [days-][hours:]minutes:seconds[.fraction]
        function seconds(time,  days, parts, count, i, total) {
            days = 0
            if (index(time, "-")) {
                days = substr(time, 1, index(time, "-") - 1)
                time = substr(time, index(time, "-") + 1)
            }
            count = split(time, parts, ":")
            total = 0
            for (i = 1; i <= count; i++) total = total * 60 + parts[i]
            return days * 86400 + total
        }
        /^@ps$/ { listing = 1; next }
        # /proc/<pid>/stat: the name in parentheses may hold spaces, so the
        # fields are counted after its closing one: utime and stime are 12 and 13.
        !listing {
            pid = $1
            line = $0
            if (pid ~ /^[0-9]+$/ && sub(/^.*\) /, "", line)) {
                split(line, field, " ")
                if (field[12] ~ /^[0-9]+$/ && field[13] ~ /^[0-9]+$/)
                    ticks[pid] = field[12] + field[13]
            }
            next
        }
        $1 ~ /^[1-9][0-9]*$/ && shown < 2000 {
            if (hz > 0) {
                if (!($1 in ticks) || $3 !~ /^[0-9]+$/) next
                used = ticks[$1] / hz
                rss = $3
                skip = 3
            } else {
                if ($3 !~ /^([0-9]+-)?[0-9]+(:[0-9]+)*(\.[0-9]+)?$/ || $4 !~ /^[0-9]+$/) next
                used = seconds($3)
                rss = $4
                skip = 4
            }
            command = substr(rest($0, skip), 1, 256)
            gsub(/[[:cntrl:]]/, "?", command)
            printf "proc %s %.2f %s %s %s\n", $1, used, rss, $2, command
            shown++
        }
    '
}
