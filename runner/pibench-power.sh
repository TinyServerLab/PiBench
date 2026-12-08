#!/usr/bin/env bash
# ---------------------------------------------------------------------------
#  PiBench power sampler — TinyServerLab
#  Measures the Pi's power draw every few seconds, averages it per minute,
#  and uploads the minutes to the PiBench dashboard (Power page).
#
#  Sources (POWER_SOURCE in pibench.env):
#    pmic    – Pi 5 PMIC rails via vcgencmd, corrected by a calibration
#              (run "calibrate" once with a USB-C power meter for ±10%)
#    shelly  – Shelly Gen2+ plug, local API (/rpc/Switch.GetStatus)  = wall power
#    shelly1 – Shelly Gen1 plug (/meter/0)                           = wall power
#    tasmota – Tasmota plug (/cm?cmnd=Status 8)                      = wall power
#
#  Commands:
#    sudo ./pibench-power.sh install     install + start the systemd service
#    sudo ./pibench-power.sh calibrate   2-point calibration with a USB-C meter
#    sudo ./pibench-power.sh verify      check accuracy against the meter now
#    ./pibench-power.sh status           service state, last reading, CPU used
#    ./pibench-power.sh read             print one reading and exit
#    sudo ./pibench-power.sh uninstall   stop + remove the service
#    ./pibench-power.sh run              foreground loop (what the service runs)
# ---------------------------------------------------------------------------
set -uo pipefail

SCRIPT_PATH="$(readlink -f "$0")"
SCRIPT_DIR="$(dirname "$SCRIPT_PATH")"
ENV_FILE="$SCRIPT_DIR/pibench.env"
CAL_FILE="$SCRIPT_DIR/pibench-power.cal"
# shellcheck source=/dev/null
[[ -f "$ENV_FILE" ]] && source "$ENV_FILE"
# shellcheck source=/dev/null
[[ -f "$CAL_FILE" ]] && source "$CAL_FILE"

URL="${PIBENCH_URL:-http://127.0.0.1:8095/pibench}"; URL="${URL%/}"
TOKEN="${PIBENCH_TOKEN:-}"
SOURCE="${POWER_SOURCE:-pmic}"
PLUG_URL="${POWER_PLUG_URL:-}"; PLUG_URL="${PLUG_URL%/}"
INTERVAL="${POWER_INTERVAL:-10}"          # seconds between readings
POST_EVERY="${POWER_POST_EVERY:-300}"     # seconds between uploads
SPOOL_DIR="${POWER_SPOOL_DIR:-/var/lib/pibench-power}"
SPOOL="$SPOOL_DIR/spool.tsv"
SPOOL_MAX_LINES=40000                     # ~4 weeks of minutes if the dashboard is down
SERVICE=pibench-power

# Calibration: real_W = CAL_A * pmic_W + CAL_B
# Default = published bare-board fit (github.com/jfikar/RPi5-power). It does NOT
# include NVMe/HAT/USB draw, so it reads LOW on your setup until you calibrate.
CAL_A="${CAL_A:-1.1451}"
CAL_B="${CAL_B:-0.5879}"
CAL_METHOD="${CAL_METHOD:-generic}"       # generic | usb-meter | plug-fit
CAL_DATE="${CAL_DATE:-}"
CAL_VERIFY_ERR="${CAL_VERIFY_ERR:-}"      # last verify error in %

die()  { echo "✖ $*" >&2; exit 1; }
info() { echo "▶ $*" >&2; }
have() { command -v "$1" >/dev/null 2>&1; }

# ---------- readings -------------------------------------------------------------
pmic_raw() {   # sum of V*I over all PMIC rails that report both, in W
  have vcgencmd || return 1
  vcgencmd pmic_read_adc 2>/dev/null | awk '
    { n=$1; split($0, p, "="); v=p[2]; sub(/[AV]$/, "", v)
      if (n ~ /_A$/) { a[substr(n, 1, length(n)-2)] = v }
      else if (n ~ /_V$/) { u[substr(n, 1, length(n)-2)] = v } }
    END { s=0; c=0; for (k in a) if (k in u) { s += a[k]*u[k]; c++ }
          if (c == 0) exit 1; printf "%.4f\n", s }'
}
plug_watts() {
  [[ -n "$PLUG_URL" ]] || return 1
  local j
  case "$SOURCE" in
    shelly)  j=$(curl -fsS --max-time 3 "$PLUG_URL/rpc/Switch.GetStatus?id=0") && jq -er '.apower' <<<"$j" ;;
    shelly1) j=$(curl -fsS --max-time 3 "$PLUG_URL/meter/0") && jq -er '.power' <<<"$j" ;;
    tasmota) j=$(curl -fsS --max-time 3 "$PLUG_URL/cm?cmnd=Status%208") && jq -er '.StatusSNS.ENERGY.Power' <<<"$j" ;;
    *) return 1 ;;
  esac
}
calibrated() { awk -v r="$1" -v a="$CAL_A" -v b="$CAL_B" 'BEGIN{printf "%.4f\n", a*r+b}'; }

# One reading -> "primary_W pmic_raw_W" (pmic part may be "-")
reading() {
  local raw w
  raw=$(pmic_raw 2>/dev/null) || raw="-"
  if [[ "$SOURCE" == "pmic" ]]; then
    [[ "$raw" == "-" ]] && return 1
    w=$(calibrated "$raw")
  else
    w=$(plug_watts 2>/dev/null) || return 1
  fi
  echo "$w $raw"
}

# Average raw PMIC (and optional plug) over N seconds, sampling every 2 s
avg_window() {   # $1 = seconds  -> "pmic_raw_avg plug_avg|-"
  local end=$(( $(date +%s) + $1 )) r p rs="" ps=""
  while (( $(date +%s) < end )); do
    r=$(pmic_raw) && rs+="$r "
    if [[ "$SOURCE" != "pmic" ]]; then p=$(plug_watts 2>/dev/null) && ps+="$p "; fi
    sleep 2
  done
  local ra pa
  ra=$(tr ' ' '\n' <<<"$rs" | awk 'NF{s+=$1;n++} END{if(n)printf "%.4f",s/n}')
  pa=$(tr ' ' '\n' <<<"$ps" | awk 'NF{s+=$1;n++} END{if(n)printf "%.4f",s/n; else printf "-"}')
  [[ -n "$ra" ]] || return 1
  echo "$ra $pa"
}

ask_watts() {   # prompt for a meter reading
  local v
  while true; do
    read -r -p "  Enter the watts shown on your USB-C meter (typical value, e.g. 6.4): " v
    [[ "$v" =~ ^[0-9]+(\.[0-9]+)?$ ]] && { echo "$v"; return; }
    echo "  Please type a number like 6.4" >&2
  done
}

start_load() {   # CPU + disk load so the busy point includes NVMe activity
  LOAD_PIDS=()
  if have sysbench; then sysbench cpu --threads=4 --time=600 run >/dev/null 2>&1 & LOAD_PIDS+=($!)
  else for _ in 1 2 3 4; do (while :; do :; done) & LOAD_PIDS+=($!); done; fi
  if have fio; then
    fio --name=pwrload --filename=/var/tmp/pibench-power-load.dat --size=256M --rw=randrw --bs=4k \
        --iodepth=16 --ioengine=libaio --direct=1 --time_based --runtime=600 >/dev/null 2>&1 & LOAD_PIDS+=($!)
  fi
}
stop_load() { kill "${LOAD_PIDS[@]}" 2>/dev/null; wait "${LOAD_PIDS[@]}" 2>/dev/null; rm -f /var/tmp/pibench-power-load.dat; }

write_cal() {   # a b method [verify_err]
  cat > "$CAL_FILE" <<EOF
# Written by pibench-power.sh calibrate on $(date -Is)
CAL_A=$1
CAL_B=$2
CAL_METHOD=$3
CAL_DATE=$(date +%F)
CAL_VERIFY_ERR=${4:-}
EOF
  [[ -n "${SUDO_USER:-}" ]] && chown "$SUDO_USER": "$CAL_FILE" 2>/dev/null
}

# ---------- commands ---------------------------------------------------------------
cmd_read() {
  local r; r=$(reading) || die "No reading (source=$SOURCE). Is this a Pi 5 / is POWER_PLUG_URL right?"
  set -- $r
  echo "power_w=$1  pmic_raw_w=$2  source=$SOURCE  calibration=$CAL_METHOD (a=$CAL_A b=$CAL_B)"
}

cmd_calibrate() {
  [[ $EUID -eq 0 ]] || die "Run with sudo"
  have vcgencmd || die "vcgencmd not found — PMIC calibration needs a Raspberry Pi 5"
  cat <<'EOF'

PiBench power calibration (2 points)
------------------------------------
You need a USB-C power meter between the power supply and the Pi.
Keep everything connected as it normally runs (SSD, fan, apps).

EOF
  if [[ "$SOURCE" != "pmic" ]]; then
    echo "POWER_SOURCE=$SOURCE: the plug will be read automatically instead of asking you."
  fi
  read -r -p "Press Enter when the meter is connected and the Pi is in its normal state ... " _

  info "Point 1/2: normal load — measuring for 40 s. Watch the meter."
  local w1 r1 p1 w2 r2 p2
  read -r r1 p1 < <(avg_window 40) || die "PMIC read failed"
  if [[ "$SOURCE" != "pmic" && "$p1" != "-" ]]; then w1=$p1; echo "  plug: $w1 W"; else w1=$(ask_watts); fi

  info "Point 2/2: heavy load (CPU + SSD) — warming up 20 s, then measuring 40 s."
  start_load; trap 'stop_load' EXIT
  sleep 20
  read -r r2 p2 < <(avg_window 40) || { stop_load; die "PMIC read failed"; }
  if [[ "$SOURCE" != "pmic" && "$p2" != "-" ]]; then w2=$p2; echo "  plug: $w2 W"; else w2=$(ask_watts); fi
  stop_load; trap - EXIT

  awk -v r1="$r1" -v r2="$r2" 'BEGIN{exit !((r2-r1) >= 0.5)}' || die "Load point was not clearly higher (PMIC $r1 → $r2 W). Try again."
  local a b
  a=$(awk -v r1="$r1" -v r2="$r2" -v w1="$w1" -v w2="$w2" 'BEGIN{printf "%.4f", (w2-w1)/(r2-r1)}')
  b=$(awk -v r1="$r1" -v w1="$w1" -v a="$a" 'BEGIN{printf "%.4f", w1-a*r1}')
  awk -v a="$a" 'BEGIN{exit !(a > 0.5 && a < 3)}' || die "Fit looks wrong (a=$a). Check the meter readings and try again."
  local method="usb-meter"; [[ "$SOURCE" != "pmic" ]] && method="plug-fit"
  write_cal "$a" "$b" "$method"
  echo
  echo "  PMIC  : $r1 W (normal)  →  $r2 W (load)"
  echo "  Meter : $w1 W           →  $w2 W"
  echo "  Saved : real_W = $a × PMIC_W + $b   → $CAL_FILE"
  echo
  echo "Now check it at a third point:  sudo $0 verify"
  echo "Then restart the service:       sudo systemctl restart $SERVICE"
}

cmd_verify() {
  [[ $EUID -eq 0 ]] || die "Run with sudo"
  info "Measuring for 40 s at the current load. Watch the meter."
  local r p est m err
  read -r r p < <(avg_window 40) || die "PMIC read failed"
  est=$(calibrated "$r")
  if [[ "$SOURCE" != "pmic" && "$p" != "-" ]]; then m=$p; echo "  plug: $m W"; else m=$(ask_watts); fi
  err=$(awk -v e="$est" -v m="$m" 'BEGIN{printf "%.1f", (e-m)/m*100}')
  echo
  echo "  Estimate: $est W   Meter: $m W   Error: $err %"
  if awk -v e="$err" 'BEGIN{exit !(e<=10 && e>=-10)}'; then
    echo "  ✔ Within ±10% (≥90% accurate)."
  else
    echo "  ✖ Outside ±10%. Run calibrate again, keeping the same devices connected."
  fi
  if [[ -f "$CAL_FILE" ]]; then sed -i "s/^CAL_VERIFY_ERR=.*/CAL_VERIFY_ERR=$err/" "$CAL_FILE"; fi
  echo "  (Restart the service to send the new verify result: sudo systemctl restart $SERVICE)"
}

meta_json() {
  jq -nc --arg s "$SOURCE" --arg m "$CAL_METHOD" --arg d "$CAL_DATE" --arg e "$CAL_VERIFY_ERR" \
     --arg a "$CAL_A" --arg b "$CAL_B" --arg i "$INTERVAL" '
     {source:$s, interval_s:($i|tonumber),
      calibration:{a:($a|tonumber), b:($b|tonumber), method:$m,
                   date:(if $d=="" then null else $d end),
                   verify_error_pct:(if $e=="" then null else ($e|tonumber) end)}}'
}

upload_spool() {
  [[ -s "$SPOOL" && -n "$TOKEN" ]] || return 0
  local body code
  body=$(jq -Rn --argjson meta "$(meta_json)" '
    def num: (if . == "-" or . == "" then null else tonumber end);
    $meta + {rows: [inputs | split("\t") | select(length >= 5)
      | {ts: .[0], w: (.[1]|num), min: (.[2]|num), max: (.[3]|num), n: (.[4]|num), pmic: ((.[5] // "-")|num)}]}' < "$SPOOL") || return 1
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -X POST \
          -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
          --data-binary "$body" "$URL/api/power/samples" 2>/dev/null) || code=000
  if [[ "$code" == "201" ]]; then : > "$SPOOL"; return 0; fi
  echo "upload failed (HTTP $code), keeping $(wc -l < "$SPOOL") minute(s) for retry" >&2
  if (( $(wc -l < "$SPOOL") > SPOOL_MAX_LINES )); then
    tail -n "$SPOOL_MAX_LINES" "$SPOOL" > "$SPOOL.tmp" && mv "$SPOOL.tmp" "$SPOOL"
  fi
  return 1
}

cmd_run() {
  mkdir -p "$SPOOL_DIR"
  [[ -n "$TOKEN" ]] || echo "warning: PIBENCH_TOKEN not set — readings are kept in $SPOOL only" >&2
  reading >/dev/null || die "No reading from source '$SOURCE'"
  echo "pibench-power: source=$SOURCE interval=${INTERVAL}s calibration=$CAL_METHOD (a=$CAL_A b=$CAL_B) → $URL" >&2

  local cur_min=0 acc="0 0 999999 0 0 0" last_post now minute r w raw
  last_post=$(date +%s)
  flush() {
    # acc = sum n min max psum pn
    set -- $acc
    (( $2 > 0 )) || return 0
    awk -v ts="$(date -u -d "@$cur_min" +%FT%TZ)" -v s="$1" -v n="$2" -v mn="$3" -v mx="$4" -v ps="$5" -v pn="$6" \
      'BEGIN{ printf "%s\t%.4f\t%.4f\t%.4f\t%d\t%s\n", ts, s/n, mn, mx, n, (pn>0 ? sprintf("%.4f", ps/pn) : "-") }' >> "$SPOOL"
  }
  trap 'flush; upload_spool; exit 0' TERM INT

  while true; do
    now=$(date +%s); minute=$(( now / 60 * 60 ))
    if (( minute != cur_min )); then
      (( cur_min > 0 )) && flush
      cur_min=$minute; acc="0 0 999999 0 0 0"
    fi
    if r=$(reading 2>/dev/null); then
      read -r w raw <<<"$r"
      acc=$(awk -v w="$w" -v raw="$raw" -v acc="$acc" 'BEGIN{ split(acc, a, " ");
        a[1]+=w; a[2]++; if (w<a[3]) a[3]=w; if (w>a[4]) a[4]=w;
        if (raw != "-") { a[5]+=raw; a[6]++ }
        printf "%s %d %s %s %s %d", a[1], a[2], a[3], a[4], a[5], a[6] }')
    fi
    if (( now - last_post >= POST_EVERY )); then upload_spool; last_post=$now; fi
    sleep $(( INTERVAL - ( $(date +%s) - now ) > 0 ? INTERVAL - ( $(date +%s) - now ) : 1 ))
  done
}

cmd_install() {
  [[ $EUID -eq 0 ]] || die "Run with sudo"
  have jq || die "jq is required: sudo apt install -y jq"
  reading >/dev/null || die "No reading from source '$SOURCE' — fix that first (./pibench-power.sh read)"
  cat > "/etc/systemd/system/$SERVICE.service" <<EOF
[Unit]
Description=PiBench power sampler (TinyServerLab)
After=network-online.target docker.service
Wants=network-online.target

[Service]
ExecStart=$SCRIPT_PATH run
Restart=always
RestartSec=15
# keep it out of the way of real work
Nice=19
CPUSchedulingPolicy=idle
IOSchedulingClass=idle
CPUAccounting=yes
CPUQuota=5%
MemoryMax=48M

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now "$SERVICE"
  echo "✔ $SERVICE installed and started. Check: $0 status"
}

cmd_uninstall() {
  [[ $EUID -eq 0 ]] || die "Run with sudo"
  systemctl disable --now "$SERVICE" 2>/dev/null
  rm -f "/etc/systemd/system/$SERVICE.service"; systemctl daemon-reload
  echo "✔ removed (spool kept in $SPOOL_DIR)"
}

cmd_status() {
  echo "Source      : $SOURCE${PLUG_URL:+ ($PLUG_URL)}"
  echo "Calibration : $CAL_METHOD  a=$CAL_A b=$CAL_B ${CAL_DATE:+ (on $CAL_DATE)}${CAL_VERIFY_ERR:+, last verify error $CAL_VERIFY_ERR%}"
  if systemctl is-active --quiet "$SERVICE" 2>/dev/null; then
    local cpu_ns since_us now_us
    cpu_ns=$(systemctl show "$SERVICE" -p CPUUsageNSec --value 2>/dev/null)
    since_us=$(systemctl show "$SERVICE" -p ActiveEnterTimestampMonotonic --value 2>/dev/null)
    now_us=$(awk '{printf "%d", $1*1000000}' /proc/uptime)
    echo "Service     : running"
    if [[ "$cpu_ns" =~ ^[0-9]+$ && "$since_us" =~ ^[0-9]+$ ]] && (( now_us > since_us )); then
      awk -v c="$cpu_ns" -v s="$since_us" -v n="$now_us" -v cores="$(nproc)" 'BEGIN{
        el=(n-s)/1e6; pct=(c/1e9)/el*100
        printf "Load        : %.3f%% of one core (%.4f%% of all %d cores) over %.1f h\n", pct, pct/cores, cores, el/3600 }'
    fi
    echo "Memory      : $(systemctl show "$SERVICE" -p MemoryCurrent --value 2>/dev/null | awk '{ if ($1 ~ /^[0-9]+$/) printf "%.1f MB", $1/1048576; else print "?" }')"
  else
    echo "Service     : not running (sudo $0 install)"
  fi
  echo "Spool       : $( [[ -f "$SPOOL" ]] && wc -l < "$SPOOL" || echo 0) minute(s) waiting for upload"
  cmd_read 2>/dev/null || true
}

case "${1:-}" in
  run) cmd_run ;;
  read) cmd_read ;;
  calibrate) cmd_calibrate ;;
  verify) cmd_verify ;;
  status) cmd_status ;;
  install) cmd_install ;;
  uninstall) cmd_uninstall ;;
  *) sed -n '2,22p' "$SCRIPT_PATH" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
