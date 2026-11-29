LC_ALL=C
export LC_ALL
disk_options=
# The system detected after connecting, or empty to ask uname here.
system=$1
if [ -z "$system" ]; then
    case $(uname -s 2>/dev/null) in
        Linux) system=linux ;;
        Darwin) system=macos ;;
        FreeBSD) system=freebsd ;;
    esac
fi

sample_linux() {
    if ! [ -r /proc/stat ] || ! [ -r /proc/loadavg ] || ! [ -r /proc/meminfo ] ||
       ! [ -r /proc/net/dev ] || ! [ -r /proc/uptime ]; then
        printf 'unsupported\nend\n'
        exit
    fi

    printf 'snapshot\n'
    awk '
        FILENAME == "/proc/stat" && $1 == "cpu" {
            print "cpu", $2, $3, $4, $5, $6, $7, $8, $9
        }
        FILENAME == "/proc/stat" && $1 ~ /^cpu[0-9]+$/ { cores++ }
        FILENAME == "/proc/loadavg" { print "load", $1, $2, $3 }
        FILENAME == "/proc/uptime" { print "uptime", $1 }
        FILENAME == "/proc/meminfo" && $1 == "MemTotal:" { memory = $2 }
        FILENAME == "/proc/meminfo" && $1 == "MemAvailable:" { available = $2 }
        FILENAME == "/proc/meminfo" && $1 == "MemFree:" { free = $2 }
        FILENAME == "/proc/meminfo" && $1 == "SwapTotal:" { swap = $2 }
        FILENAME == "/proc/meminfo" && $1 == "SwapFree:" { swap_free = $2 }
        FILENAME == "/proc/net/dev" && FNR > 2 && interfaces < 512 {
            split($0, row, ":")
            sub(/^[[:space:]]+/, "", row[1])
            sub(/^[[:space:]]+/, "", row[2])
            split(row[2], counters, /[[:space:]]+/)
            if (row[1] != "lo" && row[1] != "") {
                print "net", row[1], counters[1], counters[9]
                interfaces++
            }
        }
        END {
            print "cores", cores + 0
            print "memory", memory, (available == "" ? free : available)
            print "swap", swap, swap_free
        }
    ' /proc/stat /proc/loadavg /proc/meminfo /proc/net/dev /proc/uptime || exit 1
}

# macOS and FreeBSD have no /proc: each tool's output follows an "@tool" line
# into one awk. Large counts are printed with %.0f, as awk numbers are doubles.
# A missing value leaves its line out, which makes the frame invalid.
sample_bsd() {
    now=$(date +%s) || exit 1
    printf 'snapshot\n'
    {
        printf '@sysctl\n'
        if [ "$system" = macos ]; then
            sysctl hw.ncpu hw.memsize vm.loadavg vm.swapusage kern.boottime \
                kern.monotonicclock_usecs
            printf '@vm_stat\n'
            vm_stat
            # The second report covers the last second.
            printf '@iostat\n'
            iostat -n 0 -c 2 -w 1
        else
            sysctl -i hw.ncpu hw.pagesize hw.physmem vm.loadavg kern.boottime \
                kern.cp_time kern.clockrate vm.stats.vm.v_free_count \
                vm.stats.vm.v_inactive_count vm.stats.vm.v_cache_count
            printf '@swapinfo\n'
            swapinfo -k
        fi
        printf '@netstat\n'
        netstat -ibn
    } 2>/dev/null | awk -v now="$now" '
        function kib(size,  unit, n) {
            n = size + 0
            unit = substr(size, length(size))
            if (unit == "K") return n
            if (unit == "M") return n * 1024
            if (unit == "G") return n * 1048576
            if (unit == "T") return n * 1073741824
            return n / 1024
        }
        /^@/ { tool = substr($0, 2); next }
        tool == "sysctl" {
            name = $1
            sub(/:$/, "", name)
            value = $0
            sub(/^[^:]*:[[:space:]]*/, "", value)
            count = split(value, field, /[[:space:]]+/)
            if (name == "hw.ncpu") cores = value + 0
            else if (name == "hw.pagesize") page = value + 0
            else if (name == "hw.memsize" || name == "hw.physmem") memory = value / 1024
            else if (name == "vm.loadavg") load = field[2] " " field[3] " " field[4]
            else if (name == "kern.boottime" && match(value, /sec = [0-9]+/))
                boot = substr(value, RSTART + 6, RLENGTH - 6) + 0
            else if (name == "kern.monotonicclock_usecs") clock = field[1] / 1000000
            else if (name == "kern.cp_time" && count == 5) {
                # user nice system interrupt idle, laid out as /proc/stat is
                cpu = field[1] " " field[2] " " field[3] " " field[5] " 0 " field[4] " 0 0"
                ticks = field[1] + field[2] + field[3] + field[4] + field[5]
            }
            else if (name == "kern.clockrate" && match(value, /stathz = [0-9]+/))
                stathz = substr(value, RSTART + 9, RLENGTH - 9) + 0
            else if (name ~ /^vm\.stats\.vm\.v_(free|inactive|cache)_count$/) {
                available_pages += value
                counted = 1
            }
            else if (name == "vm.swapusage") {
                for (i = 1; i + 2 <= count; i++) {
                    if (field[i] == "total" && field[i + 1] == "=") swap = kib(field[i + 2])
                    if (field[i] == "free" && field[i + 1] == "=") swap_free = kib(field[i + 2])
                }
            }
        }
        tool == "vm_stat" && match($0, /page size of [0-9]+ bytes/) {
            vm_page = substr($0, RSTART + 13, RLENGTH - 19) + 0
        }
        tool == "vm_stat" && /^Pages (free|inactive|speculative):/ {
            pages = $NF
            sub(/\.$/, "", pages)
            vm_available += pages
            vm_seen++
        }
        tool == "iostat" && $1 ~ /^[0-9]+$/ && $3 ~ /^[0-9]+$/ { idle = $3 }
        tool == "swapinfo" && $1 == "Device" { swap_seen = 1 }
        tool == "swapinfo" && $1 != "Device" && $1 != "Total" && $2 ~ /^[0-9]+$/ {
            swap += $2
            swap_free += $2 - $3
        }
        tool == "netstat" && $3 ~ /^<Link#/ && interfaces < 512 {
            link = $1
            sub(/\*$/, "", link)
            if (link !~ /^lo[0-9]*$/ && !seen[link]++ &&
                $(NF - 4) ~ /^[0-9]+$/ && $(NF - 1) ~ /^[0-9]+$/) {
                print "net", link, $(NF - 4), $(NF - 1)
                interfaces++
            }
        }
        END {
            if (cores > 0) print "cores", cores
            if (load != "") print "load", load
            if (boot > 0 && now + 0 >= boot) printf "uptime %.0f\n", now - boot
            if (cpu != "") print "cpu", cpu
            if (idle != "") printf "busy %.0f\n", 100 - idle
            if (clock != "") printf "clock %.6f\n", clock
            else if (ticks > 0 && stathz > 0 && cores > 0)
                printf "clock %.6f\n", ticks / (stathz * cores)
            if (memory > 0 && vm_seen == 3 && vm_page > 0)
                printf "memory %.0f %.0f\n", memory, int(vm_available * vm_page / 1024)
            else if (memory > 0 && counted && page > 0)
                printf "memory %.0f %.0f\n", memory, int(available_pages * page / 1024)
            if (swap != "" && swap_free != "")
                printf "swap %.0f %.0f\n", int(swap), int(swap_free)
            else if (swap_seen) print "swap 0 0"
        }
    ' || exit 1
}

sample_disks() {
    # /proc describes mount points but does not report filesystem space.
    # Prefer local mounts when df has -l. BusyBox supports the POSIX flags.
    if [ -z "$disk_options" ]; then
        disk_options=-kP
        if df -kPl / >/dev/null 2>&1; then disk_options=-kPl; fi
    fi
    # Leaves out mounts that belong to the system rather than to the user:
    # macOS's other system volumes, Recovery and simulator images, and
    # FreeBSD's pseudo file systems.
    df "$disk_options" 2>/dev/null | awk -v os="$system" '
        NR > 1 && $2 ~ /^[0-9]+$/ && $3 ~ /^[0-9]+$/ && mounts < 5 {
            mount = $0
            for (i = 0; i < 5; i++)
                sub(/^[[:space:]]*[^[:space:]]+[[:space:]]+/, "", mount)
            if (os == "macos" && (mount == "/Volumes/Recovery" ||
                mount ~ /^\/Library\/Developer\/CoreSimulator\// ||
                (mount ~ /^\/System\/Volumes\// && mount != "/System/Volumes/Data")))
                next
            if (os == "freebsd" && $1 ~ /^(devfs|fdescfs|procfs|linprocfs|linsysfs)$/)
                next
            if (substr(mount, 1, 1) == "/" && mount !~ /[[:cntrl:]]/ && !seen[mount]++) {
                print "disk", $2, $3, mount
                mounts++
            }
        }
    '
}

# One line requests one sample, naming the optional sections to add (see
# ResourceSections). Closing SSH stdin ends the loop even when the machine is
# idle and there would be no subsequent stdout to break a pipe.
while IFS= read -r sections; do
    case $system in
        linux) sample_linux ;;
        macos | freebsd) sample_bsd ;;
        *)
            printf 'unsupported\nend\n'
            exit
            ;;
    esac
    case " $sections " in *" processes "*) sample_processes ;; esac
    case " $sections " in
        *" containers "*) report_containers sample ;;
        *) report_containers ;;
    esac
    case " $sections " in
        *" gpus "*) report_gpus sample ;;
        *) report_gpus ;;
    esac
    sample_disks
    printf 'end\n'
done
