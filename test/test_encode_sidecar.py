"""Tests for scripts/encode-sidecar.py. No GPU or ffmpeg needed: probe and the
encode step are stubbed, everything else (copies, checks, the swap) runs for real
on temp files.

    python3 -m unittest discover -s test -p 'test_*.py'
"""

import atexit
import importlib.util
import os
import shutil
import signal
import tempfile
import threading
import unittest
from pathlib import Path

TMP = tempfile.mkdtemp(prefix="sidecar-test-")
atexit.register(shutil.rmtree, TMP, ignore_errors=True)
ROOT = os.path.join(TMP, "media")
os.makedirs(ROOT)
os.environ.update(ENCODE_SIDECAR_TOKEN="t", ENCODE_ROOTS=ROOT, ENCODE_WORK_DIR=os.path.join(TMP, "work"))
os.makedirs(os.environ["ENCODE_WORK_DIR"])

_spec = importlib.util.spec_from_file_location(
    "sidecar", Path(__file__).resolve().parent.parent / "scripts" / "encode-sidecar.py")
sc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sc)
REAL_PROBE, REAL_ENCODE = sc.probe, sc.encode


def write(path, size):
    with open(path, "wb") as f:
        f.write(os.urandom(size))
    return path


def info(duration=100.0, codec="h264", audio=1, subs=0):
    return {
        "duration": duration,
        "video": [{"index": 0, "codec_name": codec, "pix_fmt": "yuv420p"}],
        "audio": [{}] * audio, "subs": [{}] * subs, "attachments": [],
    }


class FakeProc:
    def __init__(self):
        self.signals = []

    def send_signal(self, sig):
        self.signals.append(sig)


class Base(unittest.TestCase):
    def setUp(self):
        sc.jobs.clear()
        sc.cancel_flags.clear()
        sc.current_proc.clear()
        sc.pause.update(mode=None, since=None)
        sc.auto.update(enabled=True, active=False, transcodes=0, since=None, clearSince=None)
        sc.running.set()
        self.dir = tempfile.mkdtemp(dir=ROOT)
        self.addCleanup(setattr, sc, "probe", REAL_PROBE)
        self.addCleanup(setattr, sc, "encode", REAL_ENCODE)


class AllowedPath(Base):
    def test_accepts_a_video_under_the_root(self):
        p = write(os.path.join(self.dir, "a.mkv"), 10)
        self.assertEqual(sc.allowed_path(p), os.path.realpath(p))

    def test_rejects_relative_outside_missing_and_non_video(self):
        outside = write(os.path.join(TMP, "outside.mkv"), 10)
        text = write(os.path.join(self.dir, "notes.txt"), 10)
        for bad in ["a.mkv", outside, text, os.path.join(self.dir, "missing.mkv"), None]:
            with self.assertRaises(sc.JobError, msg=bad):
                sc.allowed_path(bad)

    def test_rejects_a_symlink_that_escapes_the_root(self):
        target = write(os.path.join(TMP, "secret.mkv"), 10)
        link = os.path.join(self.dir, "link.mkv")
        os.symlink(target, link)
        with self.assertRaises(sc.JobError):
            sc.allowed_path(link)

    def test_rejects_a_sibling_folder_sharing_the_prefix(self):
        sibling = ROOT + "-other"
        os.makedirs(sibling, exist_ok=True)
        p = write(os.path.join(sibling, "a.mkv"), 10)
        with self.assertRaises(sc.JobError):
            sc.allowed_path(p)


class Verify(Base):
    def check(self, out_info, src=None, size=5 * 1024 * 1024):
        out = write(os.path.join(self.dir, "out.mkv"), size)
        sc.probe = lambda path: out_info
        job = {"id": "x"}
        return sc.verify(job, src or info(), out, size * 2)

    def test_passes_a_good_output(self):
        self.assertEqual(self.check(info(codec="hevc")), 5 * 1024 * 1024)

    def test_duration_within_tolerance(self):
        self.check(info(duration=101.5, codec="hevc"))   # 2 s floor
        long_src = info(duration=7200)
        self.check(info(duration=7260, codec="hevc"), src=long_src)   # 1% of 2 h = 72 s

    def test_rejects_bad_outputs(self):
        cases = {
            "not HEVC": info(codec="h264"),
            "no video": {**info(codec="hevc"), "video": []},
            "too short": info(duration=90, codec="hevc"),
            "audio track lost": info(codec="hevc", audio=0),
            "subtitle track lost": info(codec="hevc", subs=0),
        }
        for name, out_info in cases.items():
            with self.subTest(name), self.assertRaises(sc.JobError):
                self.check(out_info, src=info(audio=1, subs=1 if "subtitle" in name else 0))

    def test_rejects_a_tiny_output(self):
        with self.assertRaises(sc.JobError):
            self.check(info(codec="hevc"), size=1000)


class Replace(Base):
    def job(self):
        jid = "abcdef12-0000-0000-0000-000000000000"
        sc.cancel_flags[jid] = threading.Event()
        return {"id": jid}

    def test_swaps_in_the_new_file_keeping_the_name(self):
        src = write(os.path.join(self.dir, "Movie.mkv"), 2000)
        out = write(os.path.join(TMP, "out.mkv"), 1000)
        final = sc.replace(self.job(), src, out, os.stat(src))
        self.assertEqual(final, src)
        self.assertEqual(os.path.getsize(src), 1000)
        self.assertEqual(os.listdir(self.dir), ["Movie.mkv"])   # no temp file left

    def test_mp4_becomes_mkv_and_the_mp4_is_removed(self):
        src = write(os.path.join(self.dir, "Movie.mp4"), 2000)
        out = write(os.path.join(TMP, "out.mkv"), 1000)
        final = sc.replace(self.job(), src, out, os.stat(src))
        self.assertTrue(final.endswith("Movie.mkv"))
        self.assertEqual(sorted(os.listdir(self.dir)), ["Movie.mkv"])

    def test_leaves_the_original_alone_if_it_changed(self):
        src = write(os.path.join(self.dir, "Movie.mkv"), 2000)
        before = os.stat(src)
        write(src, 3000)   # replaced by an upgrade while encoding
        out = write(os.path.join(TMP, "out.mkv"), 1000)
        with self.assertRaises(sc.JobError):
            sc.replace(self.job(), src, out, before)
        self.assertEqual(os.path.getsize(src), 3000)

    def test_wont_overwrite_an_existing_mkv_next_to_an_mp4(self):
        src = write(os.path.join(self.dir, "Movie.mp4"), 2000)
        other = write(os.path.join(self.dir, "Movie.mkv"), 500)
        out = write(os.path.join(TMP, "out.mkv"), 1000)
        with self.assertRaises(sc.JobError):
            sc.replace(self.job(), src, out, os.stat(src))
        self.assertEqual(os.path.getsize(src), 2000)
        self.assertEqual(os.path.getsize(other), 500)

    def test_cancel_during_copy_back_removes_the_temp_file(self):
        src = write(os.path.join(self.dir, "Movie.mkv"), 2000)
        out = write(os.path.join(TMP, "out.mkv"), 1000)
        job = self.job()
        sc.cancel_flags[job["id"]].set()
        with self.assertRaises(sc.Cancelled):
            sc.replace(job, src, out, os.stat(src))
        self.assertEqual(os.listdir(self.dir), ["Movie.mkv"])
        self.assertEqual(os.path.getsize(src), 2000)


class Run(Base):
    """The whole job with the encode step stubbed to write an output of a chosen size."""

    def run_job(self, src_size, out_size, out_info=None, encode_error=None):
        src = write(os.path.join(self.dir, "Show S01E01.mkv"), src_size)
        sc.probe = lambda path: out_info if path.endswith("out.mkv") and out_info else info()

        def fake_encode(job, s, dst, i, ext):
            if encode_error:
                raise encode_error
            write(dst, out_size)
        sc.encode = fake_encode
        job = {"id": "11111111-2222-3333-4444-555555555555", "path": src, "cq": 30, "label": "x", "status": "copying"}
        sc.jobs[job["id"]] = job
        sc.cancel_flags[job["id"]] = threading.Event()
        sc.run(job)
        return job, src

    def test_done_replaces_the_original(self):
        job, src = self.run_job(4 * 1024 * 1024, 2 * 1024 * 1024, out_info=info(codec="hevc"))
        self.assertEqual(job["status"], "done", job.get("error"))
        self.assertEqual(os.path.getsize(src), 2 * 1024 * 1024)
        self.assertFalse(os.path.exists(os.path.join(sc.WORK, job["id"])))   # scratch cleaned up

    def test_too_little_saving_keeps_the_original(self):
        job, src = self.run_job(4 * 1024 * 1024, int(3.9 * 1024 * 1024), out_info=info(codec="hevc"))
        self.assertEqual(job["status"], "skipped")
        self.assertEqual(os.path.getsize(src), 4 * 1024 * 1024)

    def test_larger_output_keeps_the_original(self):
        job, src = self.run_job(2 * 1024 * 1024, 3 * 1024 * 1024, out_info=info(codec="hevc"))
        self.assertEqual(job["status"], "skipped")
        self.assertIn("larger", job["error"])

    def test_failed_check_keeps_the_original(self):
        job, src = self.run_job(4 * 1024 * 1024, 2 * 1024 * 1024, out_info=info(codec="hevc", audio=0))
        self.assertEqual(job["status"], "failed")
        self.assertEqual(os.path.getsize(src), 4 * 1024 * 1024)

    def test_cancel_keeps_the_original(self):
        job, src = self.run_job(4 * 1024 * 1024, 0, encode_error=sc.Cancelled())
        self.assertEqual(job["status"], "cancelled")
        self.assertEqual(os.path.getsize(src), 4 * 1024 * 1024)


class Pause(Base):
    def test_manual_pause_now_freezes_and_resume_continues(self):
        proc = FakeProc()
        sc.current_proc["j"] = proc
        sc.set_pause("now")
        self.assertTrue(sc.frozen() and sc.held())
        self.assertFalse(sc.running.is_set())
        sc.set_pause(None)
        self.assertFalse(sc.frozen() or sc.held())
        self.assertEqual(proc.signals, [signal.SIGSTOP, signal.SIGCONT])

    def test_pause_after_holds_the_queue_but_keeps_running(self):
        sc.set_pause("after")
        self.assertTrue(sc.held())
        self.assertFalse(sc.frozen())

    def test_pause_survives_a_restart_as_held(self):
        sc.set_pause("now")
        sc.pause.update(mode=None, since=None)
        sc.load_pause()
        self.assertEqual(sc.pause["mode"], "after")


class AutoPause(Base):
    def test_freezes_while_plex_transcodes_and_waits_before_resuming(self):
        proc = FakeProc()
        sc.current_proc["j"] = proc
        sc.auto_tick(0, 0)
        self.assertFalse(sc.frozen())
        sc.auto_tick(2, 10)
        self.assertTrue(sc.frozen())
        sc.auto_tick(0, 20)
        self.assertTrue(sc.frozen(), "should wait before resuming")
        sc.auto_tick(1, 30)   # a transcode came back: the wait starts over
        sc.auto_tick(0, 40)
        sc.auto_tick(0, 40 + sc.AUTO_RESUME_AFTER - 1)
        self.assertTrue(sc.frozen())
        sc.auto_tick(0, 40 + sc.AUTO_RESUME_AFTER)
        self.assertFalse(sc.frozen())
        self.assertEqual(proc.signals, [signal.SIGSTOP, signal.SIGCONT])

    def test_manual_resume_does_not_override_it(self):
        sc.auto_tick(1, 0)
        sc.set_pause(None)
        self.assertTrue(sc.frozen())

    def test_turning_it_off_lets_encoding_run(self):
        sc.auto_tick(1, 0)
        sc.auto["enabled"] = False
        sc.apply_pause()
        self.assertFalse(sc.frozen())
        self.assertTrue(sc.running.is_set())

    def test_manual_pause_stays_after_auto_lets_go(self):
        sc.set_pause("now")
        sc.auto_tick(1, 0)
        sc.auto_tick(0, 1 + sc.AUTO_RESUME_AFTER)
        sc.auto_tick(0, 2 + sc.AUTO_RESUME_AFTER)
        self.assertTrue(sc.frozen())

    def test_counts_only_plex_transcoders(self):
        import subprocess
        real = subprocess.run
        try:
            subprocess.run = lambda *a, **k: subprocess.CompletedProcess(a, 0, "ffmpeg\n/usr/lib/plexmediaserver/Plex Transcoder\nPlex Transcoder\n", "")
            self.assertEqual(sc.plex_gpu_transcodes(), 2)
            subprocess.run = lambda *a, **k: subprocess.CompletedProcess(a, 9, "", "NVML error")
            self.assertIsNone(sc.plex_gpu_transcodes())
        finally:
            subprocess.run = real


if __name__ == "__main__":
    unittest.main()
