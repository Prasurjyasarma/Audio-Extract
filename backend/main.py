import asyncio
from contextlib import asynccontextmanager
import json
import os
import shutil
import subprocess
import sys
import uuid
from pathlib import Path
from typing import Dict, Optional

from fastapi import BackgroundTasks, FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel, HttpUrl

BASE_DIR = Path(__file__).resolve().parent
JOBS_DIR = BASE_DIR / "jobs"
JOBS_DIR.mkdir(exist_ok=True)

VENV_BIN = Path(sys.executable).parent
YT_DLP_BIN = str(VENV_BIN / "yt-dlp") if (VENV_BIN / "yt-dlp").exists() else "yt-dlp"
DEMUCS_BIN = str(VENV_BIN / "demucs") if (VENV_BIN / "demucs").exists() else "demucs"

STEMS = ("vocals", "drums", "bass", "other")

# In-memory job store (persisted per-job via metadata.json as well)
jobs: Dict[str, dict] = {}


def _clear_jobs_dir() -> None:
    if JOBS_DIR.exists():
        shutil.rmtree(JOBS_DIR, ignore_errors=True)
    JOBS_DIR.mkdir(exist_ok=True)
    jobs.clear()


@asynccontextmanager
async def lifespan(app: FastAPI):
    _clear_jobs_dir()
    yield
    _clear_jobs_dir()


app = FastAPI(title="StemSplit API", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class SeparateRequest(BaseModel):
    url: HttpUrl


def _save_job(job_id: str) -> None:
    job_dir = JOBS_DIR / job_id
    job_dir.mkdir(parents=True, exist_ok=True)
    (job_dir / "status.json").write_text(json.dumps(jobs[job_id], indent=2))


def _run_separation(job_id: str, url: str) -> None:
    job_dir = JOBS_DIR / job_id
    job_dir.mkdir(parents=True, exist_ok=True)

    try:
        # 1. Fetch metadata & download audio with yt-dlp
        jobs[job_id]["status"] = "downloading"
        jobs[job_id]["message"] = "Fetching video info and downloading audio..."
        _save_job(job_id)

        info_cmd = [
            YT_DLP_BIN,
            "--no-playlist",
            "--dump-json",
            url,
        ]
        info_res = subprocess.run(
            info_cmd, capture_output=True, text=True, check=True
        )
        info = json.loads(info_res.stdout.splitlines()[0])
        jobs[job_id]["title"] = info.get("title", "Untitled Track")
        jobs[job_id]["thumbnail"] = info.get("thumbnail")
        jobs[job_id]["duration"] = info.get("duration")
        _save_job(job_id)

        video_path = job_dir / "video.mp4"
        dl_cmd = [
            YT_DLP_BIN,
            "--no-playlist",
            "--concurrent-fragments",
            "4",
            "-f",
            "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best",
            "--merge-output-format",
            "mp4",
            "-o",
            str(video_path),
            url,
        ]
        subprocess.run(dl_cmd, capture_output=True, text=True, check=True)

        if not video_path.exists():
            candidates = list(job_dir.glob("video.*"))
            if not candidates:
                raise RuntimeError("Video download failed: no output file found.")
            video_path = candidates[0]

        input_wav = job_dir / "input.wav"
        ffmpeg_cmd = [
            "ffmpeg",
            "-y",
            "-i",
            str(video_path),
            "-vn",
            "-acodec",
            "pcm_s16le",
            "-ar",
            "44100",
            "-ac",
            "2",
            str(input_wav),
        ]
        subprocess.run(ffmpeg_cmd, capture_output=True, text=True, check=True)

        # 2. Separate stems with Demucs (htdemucs -> 4 stems)
        jobs[job_id]["status"] = "separating"
        jobs[job_id]["message"] = "Separating audio into vocals, drums, bass, and other..."
        _save_job(job_id)

        import torch

        if torch.cuda.is_available():
            device_args = ["-d", "cuda"]
        elif torch.backends.mps.is_available():
            device_args = ["-d", "mps"]
        else:
            workers = max(1, min(4, (os.cpu_count() or 2) // 2))
            device_args = ["-d", "cpu", "-j", str(workers)]

        stems_out = job_dir / "stems"
        demucs_cmd = [
            DEMUCS_BIN,
            "-n",
            "htdemucs",
            *device_args,
            "-o",
            str(stems_out),
            str(input_wav),
        ]
        subprocess.run(demucs_cmd, capture_output=True, text=True, check=True)

        # Demucs outputs to stems/htdemucs/<input_stem>/<stem>.wav
        model_dir = stems_out / "htdemucs" / input_wav.stem
        if not model_dir.exists():
            raise RuntimeError("Demucs finished but stem directory was not found.")

        available_stems = {}
        for stem in STEMS:
            stem_file = model_dir / f"{stem}.wav"
            if stem_file.exists():
                available_stems[stem] = f"/api/jobs/{job_id}/stems/{stem}"

        if not available_stems:
            raise RuntimeError("No stem files were generated.")

        jobs[job_id]["status"] = "completed"
        jobs[job_id]["message"] = "Separation complete!"
        jobs[job_id]["stems"] = available_stems
        jobs[job_id]["video"] = f"/api/jobs/{job_id}/video"
        _save_job(job_id)

    except subprocess.CalledProcessError as exc:
        err_msg = exc.stderr.strip() if exc.stderr else str(exc)
        jobs[job_id]["status"] = "failed"
        jobs[job_id]["message"] = "Processing failed."
        jobs[job_id]["error"] = err_msg[-1000:]
        _save_job(job_id)
    except Exception as exc:
        jobs[job_id]["status"] = "failed"
        jobs[job_id]["message"] = "Processing failed."
        jobs[job_id]["error"] = str(exc)
        _save_job(job_id)


@app.get("/api/health")
def health() -> dict:
    return {"status": "ok"}


@app.post("/api/separate")
async def create_separation_job(
    payload: SeparateRequest, background_tasks: BackgroundTasks
) -> dict:
    job_id = uuid.uuid4().hex[:12]
    jobs[job_id] = {
        "job_id": job_id,
        "url": str(payload.url),
        "status": "queued",
        "message": "Job queued...",
        "title": None,
        "thumbnail": None,
        "duration": None,
        "stems": {},
        "video": None,
        "error": None,
    }
    _save_job(job_id)
    background_tasks.add_task(_run_separation, job_id, str(payload.url))
    return jobs[job_id]


@app.get("/api/jobs/{job_id}")
def get_job_status(job_id: str) -> dict:
    if job_id not in jobs:
        status_file = JOBS_DIR / job_id / "status.json"
        if status_file.exists():
            jobs[job_id] = json.loads(status_file.read_text())
        else:
            raise HTTPException(status_code=404, detail="Job not found")
    return jobs[job_id]


@app.get("/api/jobs/{job_id}/stems/{stem_name}")
def get_stem_audio(
    job_id: str,
    stem_name: str,
    download: Optional[bool] = Query(default=False),
):
    if stem_name not in STEMS:
        raise HTTPException(status_code=400, detail="Invalid stem name")

    stem_dir = JOBS_DIR / job_id / "stems" / "htdemucs"
    if not stem_dir.exists():
        raise HTTPException(status_code=404, detail="Stems not found")

    matches = list(stem_dir.glob(f"*/{stem_name}.wav"))
    if not matches:
        raise HTTPException(status_code=404, detail=f"Stem '{stem_name}' not found")

    file_path = matches[0]
    headers = {}
    if download:
        headers["Content-Disposition"] = f'attachment; filename="{stem_name}.wav"'

    return FileResponse(
        path=file_path,
        media_type="audio/wav",
        headers=headers,
    )


@app.get("/api/jobs/{job_id}/video")
def get_job_video(job_id: str):
    job_dir = JOBS_DIR / job_id
    if not job_dir.exists():
        raise HTTPException(status_code=404, detail="Job not found")

    video_path = job_dir / "video.mp4"
    if not video_path.exists():
        matches = list(job_dir.glob("video.*"))
        if not matches:
            raise HTTPException(status_code=404, detail="Video not found")
        video_path = matches[0]

    return FileResponse(path=video_path, media_type="video/mp4")
