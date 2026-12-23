#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
epaper_scheduler.py
====================
Node bot (maliklib/epaperEngine.js) is script ko subprocess ke tor par
chalata hai. Kaam:

  1. Diye gaye newspaper "keys" (ya --batch express/baqi) ke liye har
     script ko chalao (Heroku /tmp ke andar, per-script dedicated
     working directory mein -- taake koi do scripts ek dusre ki
     files overwrite na karein).
  2. Har script ki output PDFs dhoondo (argparse-wale scripts ke liye
     --outdir se, cwd-wale scripts ke liye unki working-dir ke andar
     recursively *.pdf dhoond kar).
  3. Har raw PDF ko wm.py (process_pdf) se watermark karke ek common
     "outbox" folder mein final naam ke sath rakh do.
  4. Aakhir mein STDOUT par EXACT ek line:
         EPAPER_RESULT_JSON:{...}
     print karo jisay Node parse karta hai. (Node stdout ke baaki
     lines sirf logs ki tarah dikha deta hai.)

Ye script kabhi bhi non-zero exit code nahi deta (jab tak startup hi
crash na ho jaye) -- har newspaper ki success/failure JSON ke andar
"status" field mein hoti hai, taake Node hamesha result parse kar sake.

Usage:
    python3 epaper_scheduler.py --batch express --workdir /tmp/epaper_work --outdir /tmp/epaper_outbox
    python3 epaper_scheduler.py --editions jang dawn ummat --workdir /tmp/epaper_work --outdir /tmp/epaper_outbox
"""

import argparse
import concurrent.futures
import gc
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import time
import traceback
from datetime import datetime
from pypdf import PdfReader

try:
    from zoneinfo import ZoneInfo
    PKT = ZoneInfo("Asia/Karachi")
except Exception:
    PKT = None

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPT_DIR)

from epaper_registry import NEWSPAPERS, editions_for_batch  # noqa: E402
import wm  # noqa: E402  -- imported once; wm.process_pdf() is called per-PDF below

# Per-newspaper hard timeout (safety net so one stuck script can't hang
# the whole 3AM/4:30AM run forever).
PER_SCRIPT_TIMEOUT_SECONDS = int(os.environ.get("EPAPER_SCRIPT_TIMEOUT", "900"))  # 15 min

# Kitni newspapers ek sath (parallel) chal sakti hain. 512MB Heroku dyno par
# 3-parallel try kiya to memory 1344MB tak chali gayi (R15 crash) -- newspaper
# scan images bohat bade (high-res) hote hain, har script apni memory leta
# hai. Default ab 1 (fully sequential, sabse safe) -- agar dyno bara ho
# (1GB+) to EPAPER_MAX_CONCURRENCY=2 ya 3 try kiya ja sakta hai.
MAX_CONCURRENCY = int(os.environ.get("EPAPER_MAX_CONCURRENCY", "1"))


def now_pkt():
    if PKT:
        return datetime.now(PKT)
    return datetime.now()


def is_sunday_today():
    return now_pkt().weekday() == 6  # Monday=0 ... Sunday=6


def log(msg):
    print(f"[{now_pkt().strftime('%H:%M:%S')}] {msg}", flush=True)


def availability_error(cfg):
    available_after = cfg.get("available_after")
    if not available_after:
        return None
    hour, minute = (int(part) for part in available_after.split(":", 1))
    current = now_pkt()
    if (current.hour, current.minute) < (hour, minute):
        return f"today's edition is not expected before {available_after} PKT"
    return None


def has_current_date(filename):
    """Reject a PDF whose own filename explicitly identifies another day."""
    expected = now_pkt().date()
    name = os.path.splitext(os.path.basename(filename))[0]
    candidates = []
    patterns = (
        (r"(?<!\d)(\d{4})[-_](\d{1,2})[-_](\d{1,2})(?!\d)", "%Y-%m-%d"),
        (r"(?<!\d)(\d{1,2})[-_](\d{1,2})[-_](\d{4})(?!\d)", "%m-%d-%Y"),
        (r"(?<!\d)(\d{1,2})[-_](\d{1,2})[-_](\d{2})(?!\d)", "%m-%d-%y"),
        (r"(?<!\d)(\d{1,2})[-_](\d{1,2})[-_](\d{4})(?!\d)", "%d-%m-%Y"),
        (r"(?<!\d)(\d{1,2})[-_](\d{1,2})[-_](\d{2})(?!\d)", "%d-%m-%y"),
        (r"(?<!\d)(\d{8})(?!\d)", "%Y%m%d"),
    )
    for pattern, date_format in patterns:
        for value in re.findall(pattern, name, re.IGNORECASE):
            if isinstance(value, tuple):
                token = "-".join(part for part in value if part)
            else:
                token = value
            try:
                candidates.append(datetime.strptime(token, date_format).date())
            except ValueError:
                pass

    month_pattern = r"(?<!\d)(\d{1,2})[-_ ]?(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)(?![A-Za-z])"
    for day, month in re.findall(month_pattern, name, re.IGNORECASE):
        try:
            candidates.append(datetime.strptime(f"{day}{month}", "%d%B").replace(year=expected.year).date())
        except ValueError:
            try:
                candidates.append(datetime.strptime(f"{day}{month}", "%d%b").replace(year=expected.year).date())
            except ValueError:
                pass

    return bool(candidates) and any(candidate == expected for candidate in candidates)


def has_multiple_pdf_pages(filename):
    try:
        return len(PdfReader(filename).pages) > 1
    except Exception as exc:
        log(f"Could not check PDF page count for {os.path.basename(filename)}: {exc}")
        return False


def run_one(key, workdir_root, outbox_dir):
    cfg = NEWSPAPERS.get(key)
    if not cfg:
        return {"status": "failed", "display": key, "files": [], "error": "unknown newspaper key"}

    display = cfg["display"]
    not_ready = availability_error(cfg)
    if not_ready:
        log(f"{display}: {not_ready}; previous-date PDF will not be requested")
        return {"status": "failed", "display": display, "files": [], "error": not_ready}
    script_path = os.path.join(SCRIPT_DIR, cfg["script"])
    if not os.path.exists(script_path):
        return {"status": "failed", "display": display, "files": [], "error": f"script not found: {cfg['script']}"}

    workdir = os.path.join(workdir_root, key)
    shutil.rmtree(workdir, ignore_errors=True)
    os.makedirs(workdir, exist_ok=True)

    raw_out_dir = os.path.join(workdir, "raw_out")
    os.makedirs(raw_out_dir, exist_ok=True)

    cmd = [sys.executable, script_path]
    if cfg["mode"] == "argparse":
        cmd += ["--outdir", raw_out_dir]
    cmd += cfg.get("extra_args", [])

    log(f"▶️  {display} ({key}) start -> {' '.join(cmd)}")
    t0 = time.time()
    try:
        proc = subprocess.run(
            cmd,
            cwd=workdir,
            timeout=PER_SCRIPT_TIMEOUT_SECONDS,
            capture_output=True,
            text=True,
        )
        stdout_tail = "\n".join(proc.stdout.strip().splitlines()[-15:]) if proc.stdout else ""
        stderr_tail = "\n".join(proc.stderr.strip().splitlines()[-15:]) if proc.stderr else ""
        if proc.returncode != 0:
            log(f"⚠️  {display}: exit code {proc.returncode}\n{stderr_tail}")
    except subprocess.TimeoutExpired:
        log(f"⏱️  {display}: timed out after {PER_SCRIPT_TIMEOUT_SECONDS}s")
        stdout_tail, stderr_tail = "", "timeout"
    except Exception as e:
        log(f"❌ {display}: crashed launching script: {e}")
        return {"status": "failed", "display": display, "files": [], "error": str(e)}

    # Collect raw PDFs -- from --outdir (argparse mode) or anywhere under
    # the working dir (cwd mode, whatever relative folder the script used).
    search_root = raw_out_dir if cfg["mode"] == "argparse" else workdir
    raw_pdfs = sorted(glob.glob(os.path.join(search_root, "**", "*.pdf"), recursive=True))

    dated_pdfs = []
    for raw_pdf in raw_pdfs:
        if has_current_date(raw_pdf):
            dated_pdfs.append(raw_pdf)
        else:
            log(f"❌ {display}: rejecting explicit previous-date PDF {os.path.basename(raw_pdf)}")
            os.remove(raw_pdf)
    raw_pdfs = dated_pdfs

    # -----------------------------------------------------------------
    # MINIMUM PAGE COUNT GUARD (sirf Express ke liye)
    # Express kabhi kabhi sirf 1-2 page download hone ke baad PDF bana
    # deta hai. Isse rokein: agar Express PDF mein kam az kam MIN_PAGES
    # (default 5) nahi hain, toh use reject kar do taake incomplete
    # epaper WhatsApp par na jaye. Baaki newspapers par ye check nahi
    # lagta (wo apne normal page count ke sath upload hote hain).
    # -----------------------------------------------------------------
    if key == "express":
        MIN_PAGES = int(os.environ.get("EPAPER_MIN_PAGES", "5"))
        if MIN_PAGES > 1:
            complete_pdfs = []
            for raw_pdf in raw_pdfs:
                try:
                    npages = len(PdfReader(raw_pdf).pages)
                except Exception as exc:
                    log(f"⚠️  {display}: could not read page count for {os.path.basename(raw_pdf)}: {exc}")
                    npages = 0
                if npages >= MIN_PAGES:
                    complete_pdfs.append(raw_pdf)
                else:
                    log(
                        f"❌ {display}: incomplete edition rejected "
                        f"({os.path.basename(raw_pdf)} has only {npages} page(s), need {MIN_PAGES})"
                    )
                    os.remove(raw_pdf)
            raw_pdfs = complete_pdfs

    if key == "khabrain":
        complete_pdfs = []
        for raw_pdf in raw_pdfs:
            if has_multiple_pdf_pages(raw_pdf):
                complete_pdfs.append(raw_pdf)
            else:
                log(f"❌ {display}: incomplete edition ({os.path.basename(raw_pdf)} has fewer than 2 pages)")
                os.remove(raw_pdf)
        raw_pdfs = complete_pdfs

    elapsed = round(time.time() - t0, 1)

    if not raw_pdfs:
        log(f"❌ {display}: no PDF produced ({elapsed}s)")
        return {
            "status": "failed",
            "display": display,
            "files": [],
            "error": (stderr_tail or stdout_tail or "no pdf produced")[:500],
        }

    # Watermark each raw PDF -> outbox, keeping the script's own filename
    # (this preserves each script's own naming convention, e.g.
    # "Jasarat Karachi 19Jul.pdf").
    final_files = []
    for raw_pdf in raw_pdfs:
        out_name = os.path.basename(raw_pdf)
        out_path = os.path.join(outbox_dir, out_name)
        try:
            wm.process_pdf(raw_pdf, out_path)
            final_files.append(out_path)
        except Exception as e:
            log(f"⚠️  {display}: watermark failed for {out_name}: {e}")

    # Raw (un-watermarked) working files no longer needed -- keep temp dir
    # small; final watermarked copies already live in outbox_dir.
    shutil.rmtree(workdir, ignore_errors=True)

    # PIL/pypdf can leave decoded image buffers hanging around inside this
    # long-lived process until the next GC cycle -- force it now, after every
    # single newspaper, instead of letting RSS creep up across the batch.
    gc.collect()

    if not final_files:
        return {"status": "failed", "display": display, "files": [], "error": "watermark step failed for all pages"}

    log(f"✅ {display}: {len(final_files)} file(s) ready ({elapsed}s)")
    return {"status": "ok", "display": display, "files": final_files, "error": None}


def main():
    parser = argparse.ArgumentParser(description="Epaper download + watermark orchestrator")
    parser.add_argument("--batch", choices=["express", "baqi"], default=None,
                         help="Run the default edition-set for this batch (respects Sunday-only rules)")
    parser.add_argument("--editions", nargs="+", default=None,
                         help="Explicit list of newspaper keys to run (used for retries / manual run)")
    parser.add_argument("--list-batch", choices=["express", "baqi"], default=None,
                         help="Just print the resolved key list for this batch (JSON) and exit -- no downloading. "
                              "Node uses this to loop one newspaper at a time (separate process each) for max "
                              "memory isolation on small dynos.")
    parser.add_argument("--workdir", default="/tmp/epaper_work", help="Scratch working directory root")
    parser.add_argument("--outdir", default="/tmp/epaper_outbox", help="Final watermarked PDF output folder")
    args = parser.parse_args()

    if args.list_batch:
        keys = editions_for_batch(args.list_batch, is_sunday_today())
        print("EPAPER_KEYS_JSON:" + json.dumps(keys), flush=True)
        return

    os.makedirs(args.workdir, exist_ok=True)
    os.makedirs(args.outdir, exist_ok=True)

    if args.editions:
        keys = args.editions
    elif args.batch:
        keys = editions_for_batch(args.batch, is_sunday_today())
    else:
        print("EPAPER_RESULT_JSON:" + json.dumps({}))
        return

    log(f"=== Epaper run: {len(keys)} newspaper(s), up to {MAX_CONCURRENCY} at a time -> {keys}")

    results = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=MAX_CONCURRENCY) as executor:
        future_to_key = {
            executor.submit(run_one, key, args.workdir, args.outdir): key
            for key in keys
        }
        for future in concurrent.futures.as_completed(future_to_key):
            key = future_to_key[future]
            try:
                r = future.result()
            except Exception as e:
                log(f"❌ {key}: unexpected crash: {e}\n{traceback.format_exc()}")
                r = {"status": "failed", "display": key, "files": [], "error": str(e)}
            results[key] = r
            # Stream this ONE newspaper's result immediately -- Node acts on
            # it right away (send to WhatsApp) instead of waiting for every
            # other (possibly slower/failing) newspaper to also finish.
            print("EPAPER_ITEM_JSON:" + json.dumps({"key": key, **r}), flush=True)

    ok_count = sum(1 for r in results.values() if r["status"] == "ok")
    log(f"=== Done: {ok_count}/{len(keys)} succeeded")

    # Machine-readable aggregate result -- ALWAYS the last line of stdout
    # (kept for backward-compatible summary use).
    print("EPAPER_RESULT_JSON:" + json.dumps(results), flush=True)


if __name__ == "__main__":
    main()
