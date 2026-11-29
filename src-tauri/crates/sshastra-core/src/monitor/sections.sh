# The containers and GPUs sections. Each report prints nothing when its tool
# is not on the Host, "<section> unsampled" when the tool is there but the
# section was not asked for (only `command -v` runs), and otherwise what the
# tool said.

# Runs a tool that may hang (a stuck daemon or driver) under timeout(1)
# where the Host has it.
bounded() {
    bounded_seconds=$1
    shift
    if command -v timeout >/dev/null 2>&1; then
        timeout "$bounded_seconds" "$@"
    else
        "$@"
    fi
}

# "containers listed", then one "container" line per container (at most 200):
# id, name, image, state, status and ports, tab-separated, each cut to 256
# bytes with control characters as "?"; the state is empty from a Docker too
# old to report it. "containers denied" when the daemon refuses this user,
# "containers unavailable" when it cannot be asked.
report_containers() {
    command -v docker >/dev/null 2>&1 || return 0
    if [ -z "$1" ]; then
        printf 'containers unsampled\n'
        return 0
    fi
    tab=$(printf '\t')
    containers_failed=
    containers=$(bounded 2 docker ps -a --format \
        "{{.ID}}$tab{{.Names}}$tab{{.Image}}$tab{{.State}}$tab{{.Status}}$tab{{.Ports}}" 2>&1) ||
        case $containers in
            *"evaluate field"*)
                containers=$(bounded 2 docker ps -a --format \
                    "{{.ID}}$tab{{.Names}}$tab{{.Image}}$tab$tab{{.Status}}$tab{{.Ports}}" 2>&1) ||
                    containers_failed=1
                ;;
            *) containers_failed=1 ;;
        esac
    if [ -n "$containers_failed" ]; then
        case $containers in
            *[Pp]ermission\ denied*) printf 'containers denied\n' ;;
            *) printf 'containers unavailable\n' ;;
        esac
        return 0
    fi
    printf 'containers listed\n'
    # Warnings docker mixes in have no tabs.
    printf '%s\n' "$containers" | awk -F '\t' -v OFS='\t' '
        NF == 6 && $1 ~ /^[0-9a-f]+$/ && shown < 200 {
            for (i = 1; i <= NF; i++) {
                $i = substr($i, 1, 256)
                gsub(/[[:cntrl:]]/, "?", $i)
            }
            printf "container %s\n", $0
            shown++
        }
    '
}

# "gpus listed", then one "gpu" line per NVIDIA GPU (at most 64): index,
# name, use %, memory used and total MiB, temperature in °C, tab-separated,
# with what the card or driver does not report as nvidia-smi words it
# ("[N/A]") or empty. An nvidia-smi too old for a field is asked again for
# the basic ones. "gpus unavailable" when it fails (no driver, no GPU).
report_gpus() {
    command -v nvidia-smi >/dev/null 2>&1 || return 0
    if [ -z "$1" ]; then
        printf 'gpus unsampled\n'
        return 0
    fi
    gpu_fields=6
    gpus=$(bounded 3 nvidia-smi \
        --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu \
        --format=csv,noheader,nounits 2>&1) ||
        case $gpus in
            *"not a valid field"*)
                gpu_fields=4
                gpus=$(bounded 3 nvidia-smi --query-gpu=index,name,memory.used,memory.total \
                    --format=csv,noheader,nounits 2>&1) || gpu_fields=
                ;;
            *) gpu_fields= ;;
        esac
    if [ -z "$gpu_fields" ]; then
        printf 'gpus unavailable\n'
        return 0
    fi
    printf 'gpus listed\n'
    # A name may hold the separator, so the numbers are counted from the end.
    printf '%s\n' "$gpus" | awk -F ', ' -v fields="$gpu_fields" '
        $1 ~ /^[0-9]+$/ && NF >= fields && shown < 64 {
            name = $2
            for (i = 3; i <= NF - fields + 2; i++) name = name ", " $i
            name = substr(name, 1, 256)
            gsub(/[[:cntrl:]]/, "?", name)
            if (fields == 6)
                printf "gpu %s\t%s\t%s\t%s\t%s\t%s\n", $1, name, $(NF - 3), $(NF - 2), $(NF - 1), $NF
            else
                printf "gpu %s\t%s\t\t%s\t%s\t\n", $1, name, $(NF - 1), $NF
            shown++
        }
    '
}
