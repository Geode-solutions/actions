# Retry a command. A package just published on npm may be missing on some CDN
# nodes for several minutes (E404 on the tarball, ETARGET): retry those for up
# to ~5 min. Any other failure keeps the short retry (3 attempts, 15s).
retry() {
  local n=1 max=3 delay=15 log status
  log=$(mktemp)
  while true; do
    # The steps run with `bash -e -o pipefail`: a failing command piped to tee would end the shell before the retry
    status=0
    "$@" > "$log" 2>&1 || status=$?
    cat "$log"
    if [ "$status" -eq 0 ]; then
      rm -f "$log"
      return 0
    fi
    if grep -q -E "npm error (code E404|code ETARGET|404 Not Found)" "$log"; then
      max=6
      delay=60
    fi
    if [ $n -ge $max ]; then
      echo "Command failed after $n attempts: $*"
      rm -f "$log"
      return 1
    fi
    echo "Attempt $n failed, retrying in ${delay}s: $*"
    sleep $delay
    n=$((n + 1))
  done
}
