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

    def run_job(self, src_size, out_size, out_info=None, encode_error=None, src_info=None):
        src = write(os.path.join(self.dir, "Show S01E01.mkv"), src_size)
        sc.probe = lambda path: out_info if path.endswith("out.mkv") and out_info else src_info or info()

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

    def test_hdr_is_skipped_before_encoding(self):
        cases = {
            "Dolby Vision": {"side_data_list": [{"dv_profile": 5}]},
            "HDR": {"color_transfer": "smpte2084"},
            "HLG HDR": {"color_transfer": "arib-std-b67"},
        }
        for kind, extra in cases.items():
            src_info = info()
            src_info["video"][0].update(extra)
            job, src = self.run_job(4 * 1024 * 1024, 0, encode_error=AssertionError("encoded HDR"), src_info=src_info)
            self.assertEqual(job["status"], "skipped", kind)
            self.assertTrue(job["error"].startswith(kind + ":"), job["error"])
            self.assertEqual(os.path.getsize(src), 4 * 1024 * 1024)

    def test_sdr_4k_is_not_hdr(self):
        i = info()
        i["video"][0].update(color_transfer="bt709", width=3840, height=2160)
        self.assertIsNone(sc.hdr_kind(i))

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


def mkv(path, body, declared=None):
    """A minimal Matroska file: EBML header, then a Segment declaring `declared` bytes."""
    n = len(body) if declared is None else declared
    with open(path, "wb") as f:
        f.write(b"\x1aE\xdf\xa3\x84abcd" + b"\x18\x53\x80\x67\x01" + n.to_bytes(7, "big") + body)
    return path


def box(kind, size, body=b""):
    return size.to_bytes(4, "big") + kind + body


SDR = {"color_transfer": "bt709", "color_primaries": "bt709", "color_space": "bt709", "color_range": "tv", "pix_fmt": "yuv420p", "height": 1080}
HDR = {"color_transfer": "smpte2084", "color_primaries": "bt2020", "color_space": "bt2020nc", "color_range": "tv", "pix_fmt": "yuv420p10le", "height": 2160}
MASTERING = {"side_data_type": "Mastering display metadata"}
RPU = {"side_data_type": "Dolby Vision RPU Data"}


def dovi(profile, compat):
    return {"side_data_type": "DOVI configuration record", "dv_profile": profile, "dv_bl_signal_compatibility_id": compat}


class ColorCheck(unittest.TestCase):
    def problems(self, stream, side=()):
        return sc.color_check(stream, list(side))["problems"]

    def test_good_files_raise_nothing(self):
        for stream, side in [
            (SDR, []), ({}, []), (HDR, [MASTERING]), (HDR, [dovi(8, 1), MASTERING, RPU]), (HDR, [dovi(7, 6), MASTERING, RPU]),
            ({**HDR, "color_transfer": "arib-std-b67"}, [dovi(8, 4), RPU]),
            (HDR, [dovi(8, 1), MASTERING]),   # newer Dolby Vision data this ffmpeg can't read
        ]:
            self.assertEqual(sc.color_check(stream, side)["problems"], [], (stream, side))
            self.assertEqual(sc.color_check(stream, side)["notes"], [], (stream, side))

    def test_dolby_vision_without_a_fallback(self):
        self.assertEqual(len(self.problems({"color_range": "pc"}, [dovi(5, 0), RPU])), 1)
        self.assertIn("no regular HDR", self.problems({}, [dovi(5, 0)])[0])

    def test_dolby_vision_label_left_behind_by_a_re_encode(self):
        self.assertIn("no Dolby Vision or brightness data", self.problems(HDR, [dovi(8, 1)])[0])

    def test_contradicting_or_missing_labels(self):
        self.assertIn("labeled bt709", self.problems(SDR, [dovi(8, 1), MASTERING])[0])
        self.assertIn("bt709/bt2020nc", self.problems({**HDR, "color_primaries": "bt709"}, [MASTERING])[0])
        self.assertIn("missing", self.problems({**HDR, "color_primaries": None}, [MASTERING])[0])
        self.assertIn("isn't labeled HDR", self.problems(SDR, [MASTERING])[0])
        self.assertIn("full-range", self.problems({**HDR, "color_range": "pc"}, [MASTERING])[0])

    def test_milder_things_are_only_notes(self):
        r = sc.color_check(HDR, [])
        self.assertEqual((r["problems"], len(r["notes"])), ([], 1))
        r = sc.color_check({"pix_fmt": "yuv420p10le", "height": 2160}, [])
        self.assertEqual((r["problems"], len(r["notes"])), ([], 1))


class CheckFile(Base):
    def setUp(self):
        super().setUp()
        self.addCleanup(setattr, sc, "probe", REAL_PROBE)
        self.addCleanup(setattr, sc, "sample_frames", sc.sample_frames)
        self.addCleanup(setattr, sc, "color_probe", sc.color_probe)
        sc.color_probe = lambda p, i: (SDR, [])
        sc.probe = lambda p: info(duration=1000.0)
        sc.sample_frames = lambda *a: None
        self.path = mkv(os.path.join(ROOT, "check.mkv"), b"x" * 5000)

    def test_a_good_file(self):
        self.assertEqual(sc.check_file(self.path), {
            "status": "ok", "problems": [], "duration": 1000.0, "color": {"kind": None, "problems": [], "notes": []}})

    def test_a_cut_off_mkv(self):
        mkv(self.path, b"x" * 5000, declared=20000)
        r = sc.check_file(self.path)
        self.assertEqual(r["status"], "bad")
        self.assertIn("cut off: only 25%", r["problems"][0])

    def test_mkv_without_a_declared_size(self):
        mkv(self.path, b"x" * 5000, declared=(1 << 56) - 1)
        self.assertIsNone(sc.declared_size(self.path))

    def test_mp4_sizes(self):
        p = os.path.join(ROOT, "check.mp4")
        def size(data):
            with open(p, "wb") as f:
                f.write(data)
            return sc.declared_size(p)
        start = box(b"ftyp", 16, b"isomiso2")
        self.assertEqual(size(start + box(b"mdat", 1008, b"x" * 1000)), 1024)
        self.assertEqual(size(start + box(b"mdat", 9008, b"x" * 1000)), 9024)
        self.assertEqual(size(start + box(b"mdat", 0, b"x" * 1000)), 1024)
        self.assertIsNone(size(start + b"\0" * 100))

    def test_missing_picture_at_one_point_is_suspect_at_two_is_bad(self):
        sc.sample_frames = lambda p, i, at: "no picture" if at > 900 else None
        self.assertEqual(sc.check_file(self.path)["status"], "suspect")
        sc.sample_frames = lambda p, i, at: "no picture" if at > 700 else None
        r = sc.check_file(self.path)
        self.assertEqual((r["status"], r["problems"]), ("bad", ["no picture at 0:13:20, 0:16:00"]))

    def test_no_picture_track_no_sound_and_unreadable(self):
        sc.probe = lambda p: {**info(), "video": []}
        self.assertEqual(sc.check_file(self.path)["status"], "bad")
        sc.probe = lambda p: info(audio=0)
        self.assertEqual(sc.check_file(self.path)["problems"], ["it has no sound"])
        def broken(p):
            raise sc.JobError("nope")
        sc.probe = broken
        self.assertEqual(sc.check_file(self.path)["status"], "bad")

    def test_slow_disk_or_missing_decoder_is_never_called_broken(self):
        def slow(*a):
            raise sc.subprocess.TimeoutExpired("ffmpeg", 1)
        sc.sample_frames = slow
        self.assertEqual(sc.check_file(self.path)["status"], "unsure")
        sc.sample_frames = lambda *a: "Decoder (codec av1) not found for input stream #0:0"
        self.assertEqual(sc.check_file(self.path)["status"], "unsure")

    def test_length_comes_from_the_picture_not_a_broken_audio_track(self):
        v = {**info(duration=26025.0)}
        v["video"] = [{"index": 0, "duration": "7781.5"}]
        self.assertEqual(sc.video_seconds(v), 7781.5)
        v["video"] = [{"index": 0, "tags": {"DURATION": "02:09:41.500000000"}}]
        self.assertEqual(sc.video_seconds(v), 7781.5)

    def test_a_color_problem_or_failed_color_read_never_changes_the_status(self):
        sc.color_probe = lambda p, i: (HDR, [dovi(5, 0)])
        r = sc.check_file(self.path)
        self.assertEqual((r["status"], len(r["color"]["problems"])), ("ok", 1))
        def broken(p, i):
            raise ValueError("not JSON")
        sc.color_probe = broken
        r = sc.check_file(self.path)
        self.assertEqual((r["status"], r["color"]), ("ok", None))

    def test_outside_roots_is_refused(self):
        with self.assertRaises(sc.JobError):
            sc.check_file("/etc/passwd.mkv")


if __name__ == "__main__":
    unittest.main()


def trk(tid, kind, lang, default=False, forced=False, ietf=None):
    props = {"language": lang, "default_track": default, "forced_track": forced}
    if ietf:
        props["language_ietf"] = ietf
    return {"id": tid, "type": kind, "properties": props}


class PlanTracks(unittest.TestCase):
    def ids(self, plan, flag):
        i = plan["args"].index(flag)
        return plan["args"][i + 1]

    def defaults(self, plan):
        out = {}
        for i, a in enumerate(plan["args"]):
            if a == "--default-track-flag":
                tid, on = plan["args"][i + 1].split(":")
                out[int(tid)] = on == "1"
        return out

    def test_english_show_drops_other_languages_and_defaults_english(self):
        # The Harry Potter E01 layout: Portuguese audio first and default, a forced Portuguese sub.
        tracks = [trk(0, "video", "und"), trk(1, "audio", "por", default=True), trk(2, "audio", "eng"),
                  trk(3, "subtitles", "por"), trk(4, "subtitles", "por", default=True, forced=True), trk(5, "subtitles", "eng")]
        plan, why = sc.plan_tracks(tracks, ["eng", "en"], ["eng", "en"])
        self.assertIsNone(why)
        self.assertTrue(plan["changed"])
        self.assertEqual(self.ids(plan, "--audio-tracks"), "2")
        self.assertEqual(self.ids(plan, "--subtitle-tracks"), "5")
        self.assertEqual(self.defaults(plan), {2: True, 5: False})
        self.assertEqual(plan["removed"], {"audio": ["por"], "subs": ["por", "por"]})
        self.assertEqual(plan["defaultAudio"], "eng")

    def test_anime_keeps_original_audio_and_turns_on_english_subs(self):
        tracks = [trk(0, "video", "und"), trk(1, "audio", "jpn", default=True), trk(2, "audio", "fre"),
                  trk(3, "subtitles", "fre", default=True), trk(4, "subtitles", "eng", forced=True), trk(5, "subtitles", "eng")]
        plan, _ = sc.plan_tracks(tracks, ["eng", "en", "jpn", "ja"], ["eng", "en"])
        self.assertEqual(self.ids(plan, "--audio-tracks"), "1")
        self.assertEqual(self.ids(plan, "--subtitle-tracks"), "4,5")
        # The full English track goes on, not the forced one.
        self.assertEqual(self.defaults(plan), {1: True, 4: False, 5: True})

    def test_english_dub_of_anime_becomes_default_and_original_stays(self):
        tracks = [trk(1, "audio", "jpn", default=True), trk(2, "audio", "eng"), trk(3, "subtitles", "eng", forced=True)]
        plan, _ = sc.plan_tracks(tracks, ["eng", "jpn"], ["eng"])
        self.assertEqual(self.ids(plan, "--audio-tracks"), "1,2")
        self.assertEqual(self.defaults(plan), {1: False, 2: True, 3: True})

    def test_untagged_tracks_always_stay(self):
        tracks = [trk(1, "audio", "und", default=True), trk(2, "audio", "ger"), trk(3, "subtitles", "")]
        plan, _ = sc.plan_tracks(tracks, ["eng"], ["eng"])
        self.assertEqual(self.ids(plan, "--audio-tracks"), "1")
        self.assertEqual(self.ids(plan, "--subtitle-tracks"), "3")

    def test_wrong_language_file_is_left_alone(self):
        # A German-only dub of an English show: removing the audio would leave nothing.
        plan, why = sc.plan_tracks([trk(1, "audio", "ger", default=True), trk(2, "subtitles", "eng")], ["eng"], ["eng"])
        self.assertIsNone(plan)
        self.assertIn("no audio", why)

    def test_clean_file_needs_no_change(self):
        tracks = [trk(0, "video", "und"), trk(1, "audio", "eng", default=True), trk(2, "subtitles", "eng")]
        plan, _ = sc.plan_tracks(tracks, ["eng"], ["eng"])
        self.assertFalse(plan["changed"])

    def test_only_foreign_subs_are_all_dropped(self):
        tracks = [trk(1, "audio", "eng", default=True), trk(2, "subtitles", "spa"), trk(3, "subtitles", "fre")]
        plan, _ = sc.plan_tracks(tracks, ["eng"], ["eng"])
        self.assertIn("--no-subtitles", plan["args"])
        self.assertNotIn("--subtitle-tracks", plan["args"])

    def test_ietf_tag_counts(self):
        # mkvmerge can report language "und" with a real IETF tag.
        tracks = [trk(1, "audio", "und", ietf="en-US", default=True), trk(2, "audio", "spa", ietf="es")]
        plan, _ = sc.plan_tracks(tracks, ["eng", "en"], ["eng", "en"])
        self.assertEqual(self.ids(plan, "--audio-tracks"), "1")


class CleanTracks(Base):
    def test_non_mkv_is_skipped(self):
        p = write(os.path.join(ROOT, "movie.mp4"), 1000)
        self.assertEqual(sc.clean_tracks(p, ["eng"], ["eng"])["status"], "skipped")

    def test_file_held_by_an_encode_job_is_busy(self):
        p = os.path.realpath(write(os.path.join(ROOT, "busy.mkv"), 1000))
        sc.jobs["x"] = {"id": "x", "path": p, "status": "encoding"}
        try:
            with self.assertRaises(sc.Busy):
                sc.clean_tracks(p, ["eng"], ["eng"])
        finally:
            sc.jobs.pop("x", None)

    def test_outside_roots_is_refused(self):
        with self.assertRaises(sc.JobError):
            sc.clean_tracks("/etc/passwd.mkv", ["eng"], ["eng"])
