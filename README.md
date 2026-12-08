# PiBench: before/after storage benchmark for the TinyServerLab Pi 5

PiBench has two parts:

| Part | Where it runs | What it does |
|---|---|---|
| `runner/pibench-run.sh` | on the Pi host (not in Docker) | Runs the tests and saves a JSON file to `runner/results/`. It can also upload the file to the dashboard. |
| `app/` + `docker-compose.yml` | Docker, at `https://apps.tinyserverlab.in/pibench/` | Shows a side-by-side comparison, with a presentation mode for recording. |
| `runner/pibench-power.sh` | on the Pi host, as a systemd service | Measures power every 10 s and feeds the **Power** page (`/pibench/power`): live watts, kWh per day, and a month/quarter/year cost forecast. |

The runner works without the dashboard. **Capture the SD card baseline first.** You can deploy the dashboard and upload results at any time later.

---

## 1. Capture the SD card baseline now (before installing the HAT)

```bash
# on the Pi
sudo apt install -y fio jq hdparm sysbench curl
cd ~/pibench/runner
cp pibench.env.example pibench.env      # set PIBENCH_PG_CONTAINER / admin user if different
chmod +x pibench-run.sh

sudo reboot                             # clean boot -> meaningful boot-time number
# ...after it's back up and your containers have settled (~2 min):
sudo ./pibench-run.sh --label sd-card --no-upload --notes "Stock SD card, all apps running"
```

* A full run takes about 10–15 minutes on an SD card (3 iterations). For a quick dry run, use `--quick` (about 4 minutes).
* The result is saved to `runner/results/<timestamp>_sd-card.json`. **Keep this file.** When you clone the SD card to the SSD, the file goes with it.
* For extra safety, also copy the file to your PC: `scp pi@<pi>:~/pibench/runner/results/*.json .`

### What it measures

| Group | Tests |
|---|---|
| Random 4K | fio random read/write at QD1 and QD32 (IOPS), plus QD1 read latency |
| Sequential | fio 1M read/write (MB/s), plus `hdparm -t` |
| Real-world | boot time (`systemd-analyze`), `docker run` start time, writing/reading/deleting 5,000 small files |
| PostgreSQL | `pgbench` init + read/write + read-only TPS. Uses a **throwaway** `pibench_pgbench_db` database that is dropped afterwards. No other database is touched. |
| App latency | optional: set `PIBENCH_URLS` in `pibench.env` |
| Thermals | CPU and NVMe temperature, idle and peak (sampled every 2 s), plus throttle flags |
| Control | `sysbench cpu`. This should stay the same in every run, which shows only the storage changed. |

Each test runs `--iterations` times (default 3), and the **median** is reported. The raw samples are kept in the JSON file.

---

## 2. Deploy the dashboard (any time)

```bash
cd ~/pibench
cp .env.example .env
#  - SHARED_NETWORK: the network that Caddy + shared-postgres are on
#      docker inspect shared-postgres -f '{{json .NetworkSettings.Networks}}'
#  - DB_PASSWORD and INGEST_TOKEN:  openssl rand -hex 24

# One-time: create the role + database on the shared Postgres (touches nothing else)
docker exec -i shared-postgres psql -U postgres -v pw='<DB_PASSWORD from .env>' < db/init.sql

docker compose up -d --build
docker logs pibench          # -> "schema ready", "listening on :3000, base path /pibench"
```

Add `caddy/Caddyfile.snippet` to your `apps.tinyserverlab.in` site block and reload Caddy:

```bash
docker exec <caddy-container> caddy reload --config /etc/caddy/Caddyfile
```

Then put the same `INGEST_TOKEN` into `runner/pibench.env` as `PIBENCH_TOKEN` and upload the baseline:

```bash
./runner/pibench-run.sh --upload runner/results/*_sd-card.json
```

The dashboard is read-only for visitors. Uploading, renaming and deleting all need the token. If you'd rather keep it off the public internet between recordings, put it behind Cloudflare Access.

---

## 3. After the upgrade

1. Clone the SD card to the NVMe (for example with `rpi-clone`, or SD Card Copier), then set the boot order to NVMe first.
2. **Run 2: PCIe Gen 2 (default)**
   ```bash
   sudo reboot
   sudo ./pibench-run.sh --label nvme-gen2 --notes "M.2 HAT compact, 512GB, PCIe Gen2"
   ```
3. **Run 3: PCIe Gen 3.** Add `dtparam=pciex1_gen=3` to `/boot/firmware/config.txt`, then:
   ```bash
   sudo reboot
   sudo ./pibench-run.sh --label nvme-gen3 --notes "Same SSD, PCIe Gen3"
   ```
   The dashboard's "Test setup" table shows the actual negotiated link (`5.0 GT/s` = Gen 2, `8.0 GT/s` = Gen 3), read from sysfs.

### Keep it fair
* Same containers running in every run (the runner records how many). Stop anything doing heavy background work.
* Same case, cooling and power supply. If throttle flags aren't `0x0`, the run is suspect.
* Reboot before each run, so the boot time is measured fresh.

---

## 4. Recording tips

* Run the benchmark in a large terminal font. The coloured `✔ metric value (samples)` lines read well on camera.
* On the dashboard, click the runs in the order you want: **the first one clicked is the baseline**. Each label keeps the same colour in every clip (SD card is amber).
* **P** = presentation mode (fullscreen, larger text, controls hidden). **R** = replay the bar and number animation, so you can do several takes. **Esc** = exit.
* You can bookmark exact views: `.../pibench/?runs=1,3&present=1` (SD vs Gen 3) or `?runs=1,2,3&present=1` (the full story).

### API (for scripting)
```
GET    /pibench/api/runs            list runs (no raw samples)
GET    /pibench/api/runs/:id        one run incl. samples
POST   /pibench/api/runs            Bearer token, body = runner JSON
PATCH  /pibench/api/runs/:id        Bearer token, {"label": "...", "notes": "..."}
DELETE /pibench/api/runs/:id        Bearer token
GET    /pibench/healthz
```

---

## 5. Power and running cost (`/pibench/power`)

### What it can and can't measure
The Pi 5's power chip (PMIC) reports current and voltage for its own rails. It **cannot see** the 5 V branch (the NVMe SSD/HAT, USB devices, the fan) or the power supply's losses, so its raw sum reads low. To get ±10% (≥90% accurate) you need one of these:

| Method | Accuracy | Extra hardware |
|---|---|---|
| **PMIC + 2-point calibration** (recommended) | ±10% once `verify` passes | USB-C power meter, used once |
| **Smart plug** (Shelly / Tasmota, local API) | what you're billed for (includes PSU loss); check the plug at low loads | a metering smart plug, stays in |
| PMIC, uncalibrated | reads low; the page labels it an estimate | none |

If you use a smart plug, the page also fits the PMIC against it. You can copy that calibration into `pibench-power.cal` and remove the plug later.

### Set up
```bash
cd ~/pibench/runner
# pibench.env: same PIBENCH_URL / PIBENCH_TOKEN as the benchmark runner, plus POWER_SOURCE
./pibench-power.sh read                  # one reading: checks the source works

# PMIC method: USB-C meter between the power supply and the Pi, everything connected as normal
sudo ./pibench-power.sh calibrate        # ~2.5 min: normal load, then CPU+SSD load; type the meter's watts
sudo ./pibench-power.sh verify           # a third reading: prints the % error, should be within ±10%

sudo ./pibench-power.sh install          # systemd service, starts now and on boot
./pibench-power.sh status                # running?, CPU it has used, minutes waiting for upload
```
Restart the app container once after updating (`docker compose up -d --build`); the two new tables (`power_minutes`, `power_meta`) are created in `pibench_db` automatically.

### Load on the Pi
The sampler takes one reading every 10 s (one `vcgencmd` call, or one HTTP request to the plug). It averages per minute and uploads every 5 minutes. The service runs at the lowest CPU and I/O priority, capped at 5% CPU and 48 MB of memory. `status` prints the CPU it has actually used, so you can check it on your Pi. If the dashboard is down, minutes are queued on disk (up to ~4 weeks) and sent later.

### Re-calibrate when
You add or remove a USB device, HAT or fan, or change the power supply. All of these change the power the PMIC can't see.

### Forecast maths
`kWh = average W × hours per day × days ÷ 1000` (month = 30.44 days, quarter = 91.31, year = 365.25). The basis defaults to the 7-day average. The page marks it as an early estimate until it has a full day of readings. For slab tariffs, enter the rate of the slab your bill usually ends in.
