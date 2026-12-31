#!/usr/bin/env python3
"""
Encode sidecar for MediaOps Dashboard's Reclaim page: shrink a video in place
with the GPU.

MediaOps sends it a file path. Jobs run one at a time:

    1. copy      the file from the (spinning-disk) library to a fast local work dir
    2. encode    ffmpeg hevc_nvenc -rc vbr -cq N -preset p4, audio/subtitles copied
    3. verify    the output is HEVC, as long as the source, has every audio track,
                 and is actually smaller (if not, it's thrown away and the
                 original is left alone)
    4. replace   copy back next to the original under a hidden temp name, rename
                 it over the original (an .mp4/.avi source becomes .mkv and the
                 old file is removed)

The original is only touched in step 4, after every check has passed, and not
at all if it changed on disk while the job ran (say Radarr upgraded it).

Stdlib only. Needs ffmpeg/ffprobe with hevc_nvenc on the PATH, write access to
the library, and a shared token:

    ENCODE_SIDECAR_TOKEN=<long random string> python3 encode-sidecar.py      # 0.0.0.0:8768
    ENCODE_SIDECAR_TOKEN=... python3 encode-sidecar.py 9000                    # custom port

Environment:
    ENCODE_SIDECAR_TOKEN   required; every request needs "Authorization: Bearer <token>"
    ENCODE_ROOTS           colon-separated folders a job may touch (default /mnt/plex)
    ENCODE_WORK_DIR        scratch space on fast disk (default ~/mediaops-encode)
    ENCODE_AUTO_RESUME_AFTER  seconds Plex must be off the GPU before auto-pause lets go (default 60)

On plexgpu (.21) it runs as encode-sidecar.service (scripts/encode-sidecar.service).
It updates itself: scripts/deploy/autoupdate-sidecar.sh (cron) installs each new
version from master once its GitHub checks pass and no job is mid-flight.
Then in MediaOps: Settings -> Monitored Servers -> that server -> Encode.

API:
    GET  /jobs                 every job, newest first, plus work-dir free space
    GET  /history              every finished job ever (history.jsonl): totals + newest 1000
    POST /jobs                 {path, cq?, label?, meta?} -> the job (an existing
                               queued/running job for the same path is returned instead)
    POST /jobs/{id}/cancel     stop a queued or running job (the original is untouched)
    POST /jobs/{id}/ack        mark a finished job as handled by MediaOps
    POST /pause                {mode: "now" | "after"}: "now" freezes the running job
                               where it is (ffmpeg is SIGSTOPped, freeing the GPU);
                               "after" lets it finish. Either way nothing new starts.
                               Survives a sidecar restart.
    POST /resume               carry on (a frozen job continues from where it stopped)
    POST /autopause            {enabled}: freeze encoding while Plex transcodes on the
                               GPU (a "Plex Transcoder" in nvidia-smi), and carry on
                               AUTO_RESUME_AFTER seconds after the last one ends.
                               Streams that don't touch the GPU don't pause it. On by default.
    POST /tracks               {path, audio: [codes], subs: [codes]}: language clean-up of
                               one .mkv, run straight away (not queued). Keeps audio in the
                               given languages and subtitles in the given ones (untagged
                               tracks always stay), makes English audio the default (or,
                               with no English audio, turns on English subtitles), remuxes
                               with mkvmerge (nothing re-encoded) and swaps the file in
                               after checking it. -> {status: done|skipped, ...}
    POST /check                {path}: is this video whole and playable? Read-only. Compares
                               the size the container declares with the size on disk, then
                               decodes a couple of frames at several points.
                               -> {status: ok|suspect|bad|unsure, problems: [..], duration,
                               color}. color says whether the picture's color labels are
                               likely to look wrong on some devices: {kind, problems, notes},
                               or null if that couldn't be read. It never affects status.
    DELETE /jobs/{id}          forget a finished job
"""

import hmac
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

TOKEN = os.environ.get("ENCODE_SIDECAR_TOKEN", "")
ROOTS = [os.path.realpath(r) for r in os.environ.get("ENCODE_ROOTS", "/mnt/plex").split(":") if r]
WORK = os.path.expanduser(os.environ.get("ENCODE_WORK_DIR", "~/mediaops-encode"))
STATE = os.path.join(WORK, "jobs.json")
PAUSE_FILE = os.path.join(WORK, "pause.json")
HISTORY = os.path.join(WORK, "history.jsonl")

VIDEO_EXTS = {".mkv", ".mp4", ".m4v", ".avi", ".mov", ".wmv", ".ts", ".m2ts", ".mpg", ".mpeg", ".webm"}
# Containers whose text subtitles (mov_text) can't be copied into Matroska as-is.
MP4ISH = {".mp4", ".m4v", ".mov"}
ACTIVE = ("copying", "encoding", "verifying", "replacing")
FINISHED = ("done", "skipped", "failed", "cancelled")
KEEP_FINISHED = 300
CHUNK = 8 * 1024 * 1024
# Free space needed in the work dir: source + output (never larger than the
# source, or it's discarded) + headroom.
HEADROOM = 10 * 1024**3
# An output has to save at least this much to be worth swapping in.
MIN_SAVING = 0.05
CQ_RANGE = (15, 40)

lock = threading.Lock()
wake = threading.Event()
jobs = {}            # id -> job dict
cancel_flags = {}    # id -> threading.Event
current_proc = {}    # id -> subprocess.Popen
pause = {"mode": None, "since": None}   # mode: None | "after" | "now"
running = threading.Event()             # clear while frozen (manual "now" or auto)
running.set()
# Automatic pause while Plex uses the GPU. Separate from the manual pause above:
# either one holds the queue, and Resume only clears the manual one.
auto = {"enabled": True, "active": False, "transcodes": 0, "since": None, "clearSince": None}
AUTO_POLL = 10
AUTO_RESUME_AFTER = int(os.environ.get("ENCODE_AUTO_RESUME_AFTER", "60"))


class Cancelled(Exception):
    pass


class JobError(Exception):
    pass


class Busy(JobError):
    pass


# ── State ──────────────────────────────────────────────────────────────────

def now():
    return time.time()


def save_state():
    tmp = STATE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(list(jobs.values()), f)
    os.replace(tmp, STATE)


def load_state():
    try:
        with open(STATE) as f:
            for job in json.load(f):
                # A restart mid-job leaves only scratch files behind (the
                # original is never touched until the final rename), so the job
                # just starts over, keeping its place at the front of the queue.
                if job["status"] in ACTIVE:
                    job.update(status="queued", progress=None, speed=None, eta=None, started=None)
                jobs[job["id"]] = job
    except FileNotFoundError:
        pass
    except Exception as e:
        print(f"Couldn't read {STATE}: {e}", file=sys.stderr)


def update(job, **fields):
    with lock:
        job.update(fields)
        save_state()


def save_pause():
    tmp = PAUSE_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump({**pause, "autoEnabled": auto["enabled"]}, f)
    os.replace(tmp, PAUSE_FILE)


def load_pause():
    try:
        with open(PAUSE_FILE) as f:
            saved = json.load(f)
        if saved.get("mode") in ("now", "after"):
            # Whatever was running is gone after a restart, so either way the
            # queue just stays held.
            pause.update(mode="after", since=saved.get("since") or now())
        auto["enabled"] = saved.get("autoEnabled", True) is not False
    except (FileNotFoundError, ValueError):
        pass


def signal_procs(sig):
    for proc in list(current_proc.values()):
        try:
            proc.send_signal(sig)
        except (ProcessLookupError, OSError):
            pass


def auto_holding():
    return auto["enabled"] and auto["active"]


def frozen():
    """Should a running job be stopped where it is?"""
    return pause["mode"] == "now" or auto_holding()


def held():
    """Should the queue hold off starting the next job?"""
    return bool(pause["mode"]) or auto_holding()


def apply_pause():
    """Bring ffmpeg and the queue in line with the pause state. Call with the lock held."""
    if frozen():
        if running.is_set():
            running.clear()
            signal_procs(signal.SIGSTOP)
    elif not running.is_set():
        signal_procs(signal.SIGCONT)
        running.set()
    if not held():
        wake.set()


def set_pause(mode):
    """Call with the lock held."""
    pause["mode"] = mode
    pause["since"] = (pause["since"] or now()) if mode else None
    save_pause()
    apply_pause()


def plex_gpu_transcodes():
    """How many Plex transcoders are on the GPU, or None if nvidia-smi can't say."""
    try:
        out = subprocess.run(["nvidia-smi", "--query-compute-apps=process_name", "--format=csv,noheader"],
                             capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if out.returncode != 0:
        return None
    return sum("plex transcoder" in line.lower() for line in out.stdout.splitlines())


def auto_tick(n, t):
    """One auto-pause check: `n` Plex transcoders on the GPU at time `t`. Call with the lock held."""
    auto["transcodes"] = n
    if n:
        auto["clearSince"] = None
        if not auto["active"]:
            auto.update(active=True, since=t)
            print(f"auto-pause: {n} Plex transcode(s) on the GPU", flush=True)
    elif auto["active"]:
        # Plex starts and stops transcoders while seeking and buffering; wait
        # a bit before carrying on.
        auto["clearSince"] = auto["clearSince"] or t
        if t - auto["clearSince"] >= AUTO_RESUME_AFTER:
            auto.update(active=False, since=None, clearSince=None)
            print("auto-pause: Plex is off the GPU, carrying on", flush=True)
    apply_pause()


def auto_monitor():
    while True:
        n = plex_gpu_transcodes()
        if n is not None:   # nvidia-smi failed: leave things as they are
            with lock:
                auto_tick(n, now())
        time.sleep(AUTO_POLL)


def wait_while_paused(flag):
    """Block while paused "now"; returns the seconds spent waiting. Cancel still works."""
    if running.is_set():
        return 0
    t = now()
    while not running.wait(1):
        if flag.is_set():
            raise Cancelled()
    return now() - t


def prune():
    finished = sorted((j for j in jobs.values() if j["status"] in FINISHED), key=lambda j: j.get("finished") or 0)
    for j in finished[:-KEEP_FINISHED] if len(finished) > KEEP_FINISHED else []:
        jobs.pop(j["id"], None)


def record_history(job):
    try:
        with open(HISTORY, "a") as f:
            f.write(json.dumps({k: job.get(k) for k in (
                "id", "path", "outPath", "status", "error", "cq", "origSize", "newSize", "started", "finished", "label")}) + "\n")
    except OSError:
        pass


HISTORY_LIMIT = 1000


def read_history():
    """Totals over every finished job ever, plus the newest HISTORY_LIMIT entries."""
    entries, totals = [], {s: 0 for s in FINISHED}
    saved = before = 0
    try:
        with open(HISTORY) as f:
            for line in f:
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                totals[e.get("status")] = totals.get(e.get("status"), 0) + 1
                if e.get("status") == "done" and e.get("origSize") and e.get("newSize"):
                    saved += e["origSize"] - e["newSize"]
                    before += e["origSize"]
                entries.append(e)
    except FileNotFoundError:
        pass
    entries.sort(key=lambda e: e.get("finished") or 0, reverse=True)
    return {"entries": entries[:HISTORY_LIMIT], "total": len(entries), "counts": totals,
            "savedBytes": saved, "originalBytes": before}


# ── Paths ──────────────────────────────────────────────────────────────────

def allowed_path(path):
    """The real path if it's an existing video file under one of ROOTS, else raises."""
    if not isinstance(path, str) or not path.startswith("/"):
        raise JobError("path must be absolute")
    real = os.path.realpath(path)
    if not any(real == r or real.startswith(r + os.sep) for r in ROOTS):
        raise JobError(f"{path} is outside {', '.join(ROOTS)}")
    if os.path.splitext(real)[1].lower() not in VIDEO_EXTS:
        raise JobError(f"{os.path.basename(path)} isn't a video file")
    if not os.path.isfile(real):
        raise JobError(f"{path} doesn't exist")
    return real


# ── Media probing ──────────────────────────────────────────────────────────

def probe(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
        capture_output=True, text=True, timeout=120,
    )
    if out.returncode != 0:
        raise JobError(f"ffprobe failed: {out.stderr.strip()[-300:]}")
    data = json.loads(out.stdout)
    streams = data.get("streams", [])
    return {
        "duration": float(data.get("format", {}).get("duration") or 0),
        "video": [s for s in streams if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")],
        "audio": [s for s in streams if s.get("codec_type") == "audio"],
        "subs": [s for s in streams if s.get("codec_type") == "subtitle"],
        "attachments": [s for s in streams if s.get("codec_type") == "attachment"],
    }


HDR_TRANSFERS = {"smpte2084": "HDR", "arib-std-b67": "HLG HDR"}


def hdr_kind(info):
    """What kind of HDR the picture is, or None. hevc_nvenc drops the Dolby Vision, HDR10+
    and brightness data, which leaves colors that look right on some devices only."""
    v = info["video"][0]
    side = v.get("side_data_list") or []
    if any("dv_profile" in d for d in side):
        return "Dolby Vision"
    if v.get("color_transfer") in HDR_TRANSFERS:
        return HDR_TRANSFERS[v["color_transfer"]]
    if any(d.get("side_data_type") == "Mastering display metadata" for d in side):
        return "HDR"
    return None


# ── Steps ──────────────────────────────────────────────────────────────────

def copy_with_progress(job, src, dst, phase):
    total = os.path.getsize(src) or 1
    done = 0
    last = 0
    flag = cancel_flags[job["id"]]
    update(job, status=phase, progress=0.0, speed=None, eta=None)
    started = now()
    with open(src, "rb") as fi, open(dst, "wb") as fo:
        while True:
            if flag.is_set():
                raise Cancelled()
            started += wait_while_paused(flag)
            buf = fi.read(CHUNK)
            if not buf:
                break
            fo.write(buf)
            done += len(buf)
            if now() - last > 1:
                last = now()
                rate = done / max(last - started, 0.001)
                update(job, progress=done / total, speed=f"{rate / 1024**2:.0f} MB/s",
                       eta=int((total - done) / rate) if rate else None)
        fo.flush()
        os.fsync(fo.fileno())
    if os.path.getsize(dst) != os.path.getsize(src):
        raise JobError(f"Copy to {dst} came out the wrong size")


def encode(job, src, dst, info, src_ext):
    video = info["video"][0]
    cmd = [
        "ffmpeg", "-nostdin", "-hide_banner", "-y", "-i", src,
        # The main video stream by index (skips embedded cover art), every audio
        # and subtitle track, and fonts that styled subtitles need.
        "-map", f"0:{video['index']}", "-map", "0:a?", "-map", "0:s?", "-map", "0:t?",
        "-c:v", "hevc_nvenc", "-rc", "vbr", "-cq", str(job["cq"]), "-preset", "p4",
    ]
    if "10" in (video.get("pix_fmt") or "") or video.get("bits_per_raw_sample") == "10":
        cmd += ["-profile:v", "main10", "-pix_fmt", "p010le"]
    cmd += ["-c:a", "copy", "-c:t", "copy"]
    cmd += ["-c:s", "srt"] if src_ext in MP4ISH and info["subs"] else ["-c:s", "copy"]
    cmd += ["-max_muxing_queue_size", "9999", "-progress", "pipe:1", "-nostats", dst]

    update(job, status="encoding", progress=0.0, speed=None, eta=None)
    log_path = os.path.join(os.path.dirname(dst), "ffmpeg.log")
    wait_while_paused(cancel_flags[job["id"]])
    with open(log_path, "w") as log:
        with lock:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=log, text=True)
            current_proc[job["id"]] = proc
            if frozen():   # paused between the check above and here
                proc.send_signal(signal.SIGSTOP)
        duration = info["duration"] or 1
        stats = {}
        last = 0
        # ffmpeg's own speed is an average since it started, which a pause drags
        # down; measure over the last 20 s of progress instead.
        recent = []
        try:
            for line in proc.stdout:
                key, _, value = line.strip().partition("=")
                stats[key] = value
                if key == "progress" and now() - last > 1:
                    last = now()
                    out_us = int(stats.get("out_time_us") or stats.get("out_time_ms") or 0)
                    pos = max(out_us / 1e6, 0)
                    recent = [(t, p) for t, p in recent if last - t <= 20] + [(last, pos)]
                    fields = {"progress": min(pos / duration, 1.0)}
                    span = last - recent[0][0]
                    if span >= 3:
                        x = (pos - recent[0][1]) / span
                        fields.update(speed=f"{x:.2f}x", eta=int((duration - pos) / x) if x > 0 else None)
                    update(job, **fields)
            proc.wait()
        finally:
            current_proc.pop(job["id"], None)
    if cancel_flags[job["id"]].is_set():
        raise Cancelled()
    if proc.returncode != 0:
        with open(log_path, errors="replace") as log:
            tail = log.read()[-600:]
        raise JobError(f"ffmpeg exited {proc.returncode}: {tail.strip().splitlines()[-1] if tail.strip() else ''}")


def verify(job, src_info, out_path, orig_size):
    update(job, status="verifying", progress=None, speed=None, eta=None)
    out = probe(out_path)
    if not out["video"] or out["video"][0].get("codec_name") != "hevc":
        raise JobError("Output has no HEVC video stream")
    src_dur, out_dur = src_info["duration"], out["duration"]
    if src_dur and abs(out_dur - src_dur) > max(2.0, src_dur * 0.01):
        raise JobError(f"Output runs {out_dur:.0f}s, source {src_dur:.0f}s")
    if len(out["audio"]) != len(src_info["audio"]):
        raise JobError(f"Output has {len(out['audio'])} audio tracks, source {len(src_info['audio'])}")
    if len(out["subs"]) != len(src_info["subs"]):
        raise JobError(f"Output has {len(out['subs'])} subtitle tracks, source {len(src_info['subs'])}")
    new_size = os.path.getsize(out_path)
    if new_size < 1024 * 1024:
        raise JobError("Output is suspiciously small")
    return new_size


def replace(job, src, out_path, src_stat):
    # The file the job was queued for has to still be the same file.
    st = os.stat(src)
    if st.st_size != src_stat.st_size or st.st_mtime != src_stat.st_mtime:
        raise JobError("The original changed on disk while encoding; left it alone")
    folder = os.path.dirname(src)
    final = os.path.splitext(src)[0] + ".mkv"
    if final != src and os.path.exists(final):
        raise JobError(f"{os.path.basename(final)} already exists next to the original")
    tmp = os.path.join(folder, f".{os.path.basename(final)}.mediaops-{job['id'][:8]}.tmp")
    try:
        copy_with_progress(job, out_path, tmp, "replacing")
        os.chmod(tmp, st.st_mode & 0o777)
        update(job, progress=None, speed=None, eta=None)
        os.replace(tmp, final)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise
    if final != src:
        os.remove(src)
    return final


def run(job):
    jid = job["id"]
    scratch = os.path.join(WORK, jid)
    os.makedirs(scratch, exist_ok=True)
    try:
        src = allowed_path(job["path"])
        src_stat = os.stat(src)
        orig_size = src_stat.st_size
        ext = os.path.splitext(src)[1].lower()
        update(job, origSize=orig_size, started=now())

        # Before the copy, and from the file itself: MediaOps goes by what the *arr says.
        src_info = probe(src)
        hdr = hdr_kind(src_info) if src_info["video"] else None
        if hdr:
            update(job, status="skipped", progress=None, speed=None, eta=None, finished=now(),
                   error=f"{hdr}: re-encoding would damage its colors; kept the original")
            return

        free = shutil.disk_usage(WORK).free
        need = orig_size * 2 + HEADROOM
        if free < need:
            raise JobError(f"Not enough space in {WORK}: {free / 1024**3:.0f} GB free, needs {need / 1024**3:.0f} GB")

        work_src = os.path.join(scratch, "src" + ext)
        work_out = os.path.join(scratch, "out.mkv")
        copy_with_progress(job, src, work_src, "copying")

        info = probe(work_src)
        if not info["video"]:
            raise JobError("No video stream found")
        encode(job, work_src, work_out, info, ext)
        new_size = verify(job, info, work_out, orig_size)

        if new_size > orig_size * (1 - MIN_SAVING):
            why = (f"Came out larger ({orig_size / 1024**3:.1f} → {new_size / 1024**3:.1f} GB)" if new_size >= orig_size
                   else f"Only {100 * (1 - new_size / orig_size):.0f}% smaller")
            update(job, status="skipped", newSize=new_size, progress=None, speed=None, eta=None, finished=now(),
                   error=f"{why}; kept the original")
            return

        final = replace(job, src, work_out, src_stat)
        update(job, status="done", newSize=new_size, outPath=final, progress=1.0, speed=None, eta=None, finished=now())
    except Cancelled:
        update(job, status="cancelled", progress=None, speed=None, eta=None, finished=now())
    except Exception as e:
        update(job, status="failed", error=str(e)[:500], progress=None, speed=None, eta=None, finished=now())
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
        cancel_flags.pop(jid, None)
        record_history(job)
        with lock:
            prune()
            save_state()


def worker():
    while True:
        with lock:
            queued = sorted((j for j in jobs.values() if j["status"] == "queued"), key=lambda j: j["created"])
            job = queued[0] if queued and not held() else None
            if job:
                cancel_flags.setdefault(job["id"], threading.Event())
                job["status"] = "copying"
                save_state()
        if job:
            run(job)
        else:
            wake.wait(30)
            wake.clear()


# ── HTTP ───────────────────────────────────────────────────────────────────

def public_auto():
    return {"enabled": auto["enabled"], "active": auto_holding(), "transcodes": auto["transcodes"], "since": auto["since"]}


def public(job):
    return dict(job)


# ── Language clean-up ─────────────────────────────────────────────────────
# MediaOps calls POST /tracks after Sonarr/Radarr import a file: keep English and
# the title's original language, drop the rest. A remux, so it takes as long as
# copying the file once. One at a time; never on a file an encode job holds.

UNTAGGED = {"", "und", "mul", "zxx", "qaa", "unknown"}
ENGLISH = {"eng", "en"}
tracks_lock = threading.Lock()


def track_lang(t):
    p = t.get("properties", {})
    return (p.get("language") or "").lower(), (p.get("language_ietf") or "").lower().split("-")[0]


def plan_tracks(tracks, audio_keep, subs_keep):
    """What to keep from mkvmerge -J's track list -> dict, or (None, reason) to leave the file alone."""
    audio_keep = {c.lower() for c in audio_keep} | ENGLISH
    subs_keep = {c.lower() for c in subs_keep} | ENGLISH
    def kept(t, keep):
        codes = [c for c in track_lang(t) if c]
        return not codes or any(c in UNTAGGED or c in keep for c in codes)

    is_eng = lambda t: any(c in ENGLISH for c in track_lang(t))
    audio = [t for t in tracks if t.get("type") == "audio"]
    subs = [t for t in tracks if t.get("type") == "subtitles"]
    if not audio:
        return None, "no audio tracks"
    keep_a = [t for t in audio if kept(t, audio_keep)]
    keep_s = [t for t in subs if kept(t, subs_keep)]
    if not keep_a:
        return None, "no audio in a language to keep"

    flags = {}
    main = next((t for t in keep_a if is_eng(t)), keep_a[0])
    for t in keep_a:
        flags[t["id"]] = t is main
    forced = lambda t: bool(t.get("properties", {}).get("forced_track"))
    if is_eng(main):
        # English audio: subtitles stay off, apart from forced English ones (signs, foreign lines).
        for t in keep_s:
            flags[t["id"]] = forced(t) and is_eng(t)
    else:
        # No English audio (Japanese-only anime): turn English subtitles on.
        on = next((t for t in keep_s if is_eng(t) and not forced(t)), None) or next((t for t in keep_s if is_eng(t)), None)
        for t in keep_s:
            flags[t["id"]] = t is on

    current = {t["id"]: bool(t.get("properties", {}).get("default_track")) for t in keep_a + keep_s}
    changed = len(keep_a) < len(audio) or len(keep_s) < len(subs) or current != flags
    args = ["--audio-tracks", ",".join(str(t["id"]) for t in keep_a)]
    args += ["--subtitle-tracks", ",".join(str(t["id"]) for t in keep_s)] if keep_s else (["--no-subtitles"] if subs else [])
    for tid, on in flags.items():
        args += ["--default-track-flag", f"{tid}:{1 if on else 0}"]
    label = lambda t: track_lang(t)[0] or track_lang(t)[1] or "und"
    return {
        "args": args, "changed": changed, "audio": len(keep_a), "subs": len(keep_s),
        "removed": {"audio": [label(t) for t in audio if t not in keep_a], "subs": [label(t) for t in subs if t not in keep_s]},
        "defaultAudio": label(main),
    }, None


def dv_profile(info):
    v = info["video"][0] if info["video"] else {}
    for d in v.get("side_data_list") or []:
        if "dv_profile" in d:
            return d["dv_profile"]
    return None


def clean_tracks(path, audio_keep, subs_keep):
    real = allowed_path(path)
    if os.path.splitext(real)[1].lower() != ".mkv":
        return {"status": "skipped", "reason": "not an MKV"}
    with lock:
        if any(j["path"] == real and j["status"] not in FINISHED for j in jobs.values()):
            raise Busy("a re-encode job has this file")
    if not shutil.which("mkvmerge"):
        raise JobError("mkvmerge isn't installed (apt install mkvtoolnix)")
    with tracks_lock:
        st = os.stat(real)
        out = subprocess.run(["mkvmerge", "-J", real], capture_output=True, text=True, timeout=120)
        if out.returncode != 0:
            raise JobError(f"mkvmerge -J failed: {out.stdout.strip()[-300:]}")
        plan, why = plan_tracks(json.loads(out.stdout).get("tracks", []), audio_keep, subs_keep)
        if plan is None:
            return {"status": "skipped", "reason": why}
        if not plan["changed"]:
            return {"status": "skipped", "reason": "nothing to change"}
        tmp = os.path.join(os.path.dirname(real), f".{os.path.basename(real)}.mediaops-tracks.tmp")
        try:
            nice = ["nice", "-n", "10"] + (["ionice", "-c2", "-n7"] if shutil.which("ionice") else [])
            res = subprocess.run(nice + ["mkvmerge", "-q", "-o", tmp] + plan["args"] + [real],
                                 capture_output=True, text=True, timeout=3 * 3600)
            if res.returncode not in (0, 1):   # 1 = warnings only
                raise JobError(f"mkvmerge failed: {(res.stdout + res.stderr).strip()[-300:]}")
            src, new = probe(real), probe(tmp)
            if abs(new["duration"] - src["duration"]) > 1.0:
                raise JobError(f"Remux runs {new['duration']:.0f}s, original {src['duration']:.0f}s")
            if len(new["video"]) != len(src["video"]) or dv_profile(new) != dv_profile(src):
                raise JobError("Remux lost a video stream or its Dolby Vision")
            if len(new["audio"]) != plan["audio"] or len(new["subs"]) != plan["subs"]:
                raise JobError("Remux has the wrong number of tracks")
            now_st = os.stat(real)
            if now_st.st_size != st.st_size or now_st.st_mtime != st.st_mtime:
                raise JobError("The file changed on disk during the remux; left it alone")
            os.chmod(tmp, st.st_mode & 0o777)
            try:
                os.chown(tmp, st.st_uid, st.st_gid)
            except PermissionError:
                pass
            new_size = os.path.getsize(tmp)
            os.replace(tmp, real)
        finally:
            if os.path.exists(tmp):
                os.remove(tmp)
    return {"status": "done", "origSize": st.st_size, "newSize": new_size, "removed": plan["removed"],
            "defaultAudio": plan["defaultAudio"]}


# ── File check ────────────────────────────────────────────────────────────
# MediaOps calls POST /check after Sonarr/Radarr import a file, before the language
# clean-up: a remux writes a fresh header, which would hide that a file was cut off.
# Only reads. "unsure" means the check itself couldn't tell (slow disk, a codec this
# ffmpeg lacks), which must never be reported as a broken file.

CHECK_POINTS = (0.03, 0.2, 0.4, 0.6, 0.8, 0.96)
CHECK_TIMEOUT = 60
check_lock = threading.Lock()


def _vint(b, i, keep_marker=False):
    n, mask = 1, 0x80
    while n <= 8 and not b[i] & mask:
        n, mask = n + 1, mask >> 1
    if n > 8:
        raise ValueError("bad EBML number")
    v = int.from_bytes(b[i:i + n], "big")
    if not keep_marker:
        v &= (1 << 7 * n) - 1
        if v == (1 << 7 * n) - 1:
            v = None   # "size unknown", as live recordings write
    return v, i + n


def declared_size(path):
    """The file size an MKV/WebM or MP4/MOV says it should have, or None if it doesn't say."""
    size = os.path.getsize(path)
    with open(path, "rb") as f:
        head = f.read(65536)
        if head[:4] == b"\x1aE\xdf\xa3":
            try:
                n, i = _vint(head, 4)
                i += n
                while True:
                    ident, i = _vint(head, i, keep_marker=True)
                    n, i = _vint(head, i)
                    if ident == 0x18538067:   # Segment: the rest of the file
                        return None if n is None else i + n
                    i += n
            except (IndexError, TypeError, ValueError):
                return None
        if head[4:8] in (b"ftyp", b"moov", b"mdat", b"free", b"wide", b"skip"):
            pos = 0
            while pos + 8 <= size:
                f.seek(pos)
                box = f.read(16)
                n = int.from_bytes(box[:4], "big")
                if n == 1 and len(box) == 16:
                    n = int.from_bytes(box[8:16], "big")
                if not box[4:8].isalnum():
                    return None       # padding or junk, not a box
                if n == 0:            # "to the end of the file"
                    return size
                if n < 8:
                    return None
                pos += n
            return pos
    return None


def video_seconds(info):
    """Length of the picture. A broken audio track can make the container claim far more."""
    v = info["video"][0]
    try:
        return float(v["duration"])
    except (KeyError, ValueError):
        pass
    for key, val in (v.get("tags") or {}).items():
        m = re.fullmatch(r"(\d+):(\d+):(\d+(?:\.\d+)?)", str(val)) if key.upper().startswith("DURATION") else None
        if m:
            return int(m[1]) * 3600 + int(m[2]) * 60 + float(m[3])
    return info["duration"]


def sample_frames(path, index, at):
    """None if a frame decodes at `at` seconds, else why not. Raises TimeoutExpired."""
    out = subprocess.run(
        ["nice", "-n", "10", "ffmpeg", "-nostdin", "-v", "error", "-threads", "2", "-noaccurate_seek", "-ss", f"{at:.1f}",
         "-i", path, "-map", f"0:{index}", "-frames:v", "2", "-f", "framemd5", "-"],
        capture_output=True, text=True, errors="replace", timeout=CHECK_TIMEOUT)
    if any(line and not line.startswith("#") for line in out.stdout.splitlines()):
        return None
    return out.stderr.strip()[-200:] or "no picture"


def color_probe(path, index):
    """The video stream plus its first frame, where HDR10 and Dolby Vision data often only live."""
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", str(index), "-read_intervals", "%+#1",
         "-show_streams", "-show_frames", "-print_format", "json", path],
        capture_output=True, text=True, errors="replace", timeout=CHECK_TIMEOUT)
    data = json.loads(out.stdout)
    stream, frame = data["streams"][0], (data.get("frames") or [{}])[0]
    return stream, (stream.get("side_data_list") or []) + (frame.get("side_data_list") or [])


# The base picture a Dolby Vision file promises to devices without Dolby Vision, by
# its bl_signal_compatibility_id. 0 = none.
DV_FALLBACK = {1: "smpte2084", 2: "bt709", 4: "arib-std-b67", 6: "smpte2084"}


def color_check(stream, side):
    """{kind, problems, notes}. problems: labels that make players show wrong colors.
    notes: milder or unproven, only worth writing down."""
    dv = next((d for d in side if "dv_profile" in d), None)
    types = {d.get("side_data_type") for d in side}
    mastering = "Mastering display metadata" in types
    transfer, primaries, matrix = (stream.get(k) for k in ("color_transfer", "color_primaries", "color_space"))
    unset = (None, "unknown", "reserved")
    is_hdr = transfer in HDR_TRANSFERS
    kind = "Dolby Vision" if dv else HDR_TRANSFERS.get(transfer) or ("HDR" if mastering else None)
    problems, notes = [], []
    if dv:
        fallback = DV_FALLBACK.get(dv.get("dv_bl_signal_compatibility_id"))
        if not fallback:
            # Its labels are meant to be odd: only a Dolby Vision player can read it.
            return {"kind": kind, "notes": [], "problems": [
                "Dolby Vision with no regular HDR to fall back on: green or purple on devices without Dolby Vision"]}
        if transfer not in unset and transfer != fallback:
            problems.append(f"labeled Dolby Vision, but its colors are labeled {transfer}")
        # This ffmpeg can't read some newer Dolby Vision data, so only call it missing
        # when the brightness info is gone too, as after a careless re-encode.
        if not mastering and not types & {"Dolby Vision RPU Data", "Dolby Vision Metadata"}:
            problems.append("labeled Dolby Vision, but no Dolby Vision or brightness data was found in it")
    elif mastering and not is_hdr:
        problems.append("has HDR brightness data, but isn't labeled HDR: washed out or too dark")
    if is_hdr:
        if primaries in unset or matrix in unset:
            problems.append("HDR with some color labels missing")
        elif primaries != "bt2020" or not matrix.startswith("bt2020"):
            problems.append(f"HDR, but its colors are labeled {primaries}/{matrix}")
        if stream.get("color_range") == "pc":
            problems.append("HDR with an unusual full-range label: washed out or too dark on some devices")
        if transfer == "smpte2084" and not mastering and not problems:
            notes.append("HDR without brightness data: each device guesses how bright to show it")
    elif not kind and transfer in unset and primaries in unset and (stream.get("height") or 0) > 1200 and "10" in (stream.get("pix_fmt") or ""):
        notes.append("10-bit 4K with no color labels")
    return {"kind": kind, "problems": problems, "notes": notes}


def color_result(path, index):
    try:
        return color_check(*color_probe(path, index))
    except (subprocess.TimeoutExpired, OSError, ValueError, KeyError, IndexError):
        return None


def clock(t):
    return f"{int(t) // 3600}:{int(t) % 3600 // 60:02d}:{int(t) % 60:02d}"


def check_file(path):
    real = allowed_path(path)
    color = None
    result = lambda status, problems, duration=None: {"status": status, "problems": problems, "duration": duration, "color": color}
    with check_lock:
        size, declared = os.path.getsize(real), declared_size(real)
        if declared and size < declared - 1024:
            return result("bad", [f"cut off: only {100 * size / declared:.0f}% of the file is there"])
        try:
            info = probe(real)
        except JobError:
            return result("bad", ["it can't be opened as a video"])
        except subprocess.TimeoutExpired:
            return result("unsure", ["opening it took too long"])
        if not info["video"]:
            return result("bad", ["it has no picture"])
        color = color_result(real, info["video"][0]["index"])
        length = video_seconds(info)
        if length <= 0:
            return result("unsure", ["its length is unknown"])
        failed, slow, why = [], 0, []
        for p in CHECK_POINTS:
            try:
                err = sample_frames(real, info["video"][0]["index"], length * p)
            except subprocess.TimeoutExpired:
                slow += 1
                continue
            if err:
                failed.append(length * p)
                why.append(err)
        if failed and all(re.search(r"decoder.*not found|no decoder|unknown decoder", w, re.I) for w in why):
            return result("unsure", ["this server can't play its video format"], length)
        problems = [f"no picture at {', '.join(clock(t) for t in failed)}"] if failed else []
        if not info["audio"]:
            problems.append("it has no sound")
        if len(failed) >= 2:
            return result("bad", problems, length)
        if problems:
            return result("suspect", problems, length)
        if slow:
            return result("unsure", ["reading it took too long"], length)
        return result("ok", [], length)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def authorized(self):
        got = self.headers.get("Authorization", "")
        ok = bool(TOKEN) and hmac.compare_digest(got.encode(), f"Bearer {TOKEN}".encode())
        if not ok:
            self.send(401, {"error": "unauthorized"})
        return ok

    def body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > 64 * 1024:
            raise JobError("body too large")
        return json.loads(self.rfile.read(length) or b"{}")

    def do_GET(self):
        if not self.authorized():
            return
        path = urlsplit(self.path).path
        if path == "/jobs":
            with lock:
                listing = sorted((public(j) for j in jobs.values()), key=lambda j: j["created"], reverse=True)
            disk = shutil.disk_usage(WORK)
            return self.send(200, {"jobs": listing, "workDir": WORK, "workFree": disk.free, "roots": ROOTS,
                                   "paused": pause["mode"], "pausedSince": pause["since"],
                                   "autoPause": public_auto()})
        if path == "/history":
            return self.send(200, read_history())
        self.send(404, {"error": "not found"})

    def do_POST(self):
        if not self.authorized():
            return
        path = urlsplit(self.path).path
        try:
            if path == "/jobs":
                return self.create(self.body())
            if path in ("/pause", "/resume"):
                mode = self.body().get("mode", "now") if path == "/pause" else None
                if mode not in ("now", "after", None):
                    raise JobError('mode must be "now" or "after"')
                with lock:
                    set_pause(mode)
                    return self.send(200, {"paused": pause["mode"], "pausedSince": pause["since"], "autoPause": public_auto()})
            if path == "/tracks":
                b = self.body()
                codes = lambda v: [c for c in v if isinstance(c, str) and re.fullmatch(r"[a-z]{2,3}", c)] if isinstance(v, list) else []
                return self.send(200, clean_tracks(b.get("path"), codes(b.get("audio")), codes(b.get("subs"))))
            if path == "/check":
                return self.send(200, check_file(self.body().get("path")))
            if path == "/autopause":
                enabled = self.body().get("enabled")
                if not isinstance(enabled, bool):
                    raise JobError("enabled must be true or false")
                with lock:
                    auto["enabled"] = enabled
                    save_pause()
                    apply_pause()
                    return self.send(200, {"autoPause": public_auto()})
            m = re.fullmatch(r"/jobs/([0-9a-f-]{36})/(cancel|ack)", path)
            if m:
                return self.act(m.group(1), m.group(2))
        except Busy as e:
            return self.send(409, {"error": str(e)})
        except JobError as e:
            return self.send(400, {"error": str(e)})
        except subprocess.TimeoutExpired:
            return self.send(500, {"error": "timed out"})
        except (ValueError, json.JSONDecodeError):
            return self.send(400, {"error": "bad request"})
        self.send(404, {"error": "not found"})

    def do_DELETE(self):
        if not self.authorized():
            return
        m = re.fullmatch(r"/jobs/([0-9a-f-]{36})", urlsplit(self.path).path)
        if not m:
            return self.send(404, {"error": "not found"})
        with lock:
            job = jobs.get(m.group(1))
            if not job:
                return self.send(404, {"error": "no such job"})
            if job["status"] not in FINISHED:
                return self.send(409, {"error": "cancel it first"})
            jobs.pop(job["id"])
            save_state()
        self.send(200, {"ok": True})

    def create(self, b):
        real = allowed_path(b.get("path"))
        cq = int(b.get("cq", 24))
        if not CQ_RANGE[0] <= cq <= CQ_RANGE[1]:
            raise JobError(f"cq must be between {CQ_RANGE[0]} and {CQ_RANGE[1]}")
        meta = b.get("meta") if isinstance(b.get("meta"), dict) else {}
        with lock:
            for j in jobs.values():
                if j["path"] == real and j["status"] not in FINISHED:
                    return self.send(200, public(j))
            job = {
                "id": str(uuid.uuid4()), "path": real, "label": str(b.get("label") or os.path.basename(real))[:200],
                "cq": cq, "meta": meta, "status": "queued", "created": now(), "started": None, "finished": None,
                "progress": None, "speed": None, "eta": None, "error": None,
                "origSize": os.path.getsize(real), "newSize": None, "outPath": None, "acked": False,
            }
            jobs[job["id"]] = job
            save_state()
        wake.set()
        self.send(201, public(job))

    def act(self, jid, action):
        with lock:
            job = jobs.get(jid)
            if not job:
                return self.send(404, {"error": "no such job"})
            if action == "ack":
                job["acked"] = True
            elif job["status"] == "queued":
                job.update(status="cancelled", finished=now())
            elif job["status"] in ACTIVE:
                # "replacing" is the copy back and the rename; cancelling there
                # removes the temp copy and leaves the original in place.
                cancel_flags.setdefault(jid, threading.Event()).set()
                proc = current_proc.get(jid)
                if proc:
                    proc.terminate()
                    if frozen():   # a stopped process only sees SIGTERM once continued
                        proc.send_signal(signal.SIGCONT)
            save_state()
            self.send(200, public(job))


if __name__ == "__main__":
    if not TOKEN:
        sys.exit("Set ENCODE_SIDECAR_TOKEN")
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        sys.exit("ffmpeg and ffprobe must be on the PATH")
    os.makedirs(WORK, exist_ok=True)
    # Scratch folders left by a crash.
    for name in os.listdir(WORK):
        p = os.path.join(WORK, name)
        if os.path.isdir(p):
            shutil.rmtree(p, ignore_errors=True)
    load_state()
    save_state()
    load_pause()
    threading.Thread(target=worker, daemon=True).start()
    threading.Thread(target=auto_monitor, daemon=True).start()
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8768
    print(f"encode sidecar on :{port}, roots {ROOTS}, work {WORK}")
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
