# StemSplit

Paste any YouTube link to download the audio, separate it into **4 stems** (**Vocals**, **Drums**, **Bass**, and **Other**) using Meta's Demucs (`htdemucs`), and mix or download them in an interactive multi-track player.

## Features

- **YouTube Audio Extraction:** Downloads and converts audio to `.wav` via `yt-dlp` and `ffmpeg`.
- **AI Stem Separation:** Splits tracks into `vocals`, `drums`, `bass`, and `other` using Demucs (`htdemucs`).
- **Interactive Multi-Track Mixer:** Sample-accurate synchronized playback via the Web Audio API with Play/Pause, Seek, per-stem Mute (`M`), Solo (`S`), volume sliders, and `.wav` downloads.
- **Automatic Cleanup:** All downloaded audio and generated stem files in `backend/jobs/` are automatically deleted when the app shuts down or when `./stop-all.sh` is run.

## Tech Stack

- **Backend:** Python 3.13, FastAPI, Uvicorn, `yt-dlp`, `demucs`, `torch`, `torchaudio`, `ffmpeg`
- **Frontend:** React, Vite, Web Audio API

## Prerequisites

- **macOS / Linux** with **ffmpeg** installed:
  ```bash
  brew install ffmpeg
  ```
- **Python 3.13** (with `venv`)
- **Node.js & npm**

## Quick Start

If dependencies are already installed, run both the backend and frontend together from the project root:

```bash
./start-all.sh
```

- **Frontend:** `http://localhost:5173`
- **Backend:** `http://127.0.0.1:8000`
- **Logs:** `.logs/backend.log` and `.logs/frontend.log`

To stop both servers and clear all downloaded jobs/audio files:

```bash
./stop-all.sh
```

## Manual Setup

1. **Backend:**
   ```bash
   cd backend
   python3 -m venv .venv
   source .venv/bin/activate
   pip install -r requirements.txt
   uvicorn main:app --host 127.0.0.1 --port 8000
   ```

2. **Frontend:**
   ```bash
   cd frontend
   npm install
   npm run dev
   ```

## API Endpoints

- `POST /api/separate` — Submit `{"url": "<youtube_url>"}` to queue a separation job.
- `GET /api/jobs/{job_id}` — Poll job status (`queued`, `downloading`, `separating`, `completed`, `failed`), metadata, and stem URLs.
- `GET /api/jobs/{job_id}/stems/{stem_name}` — Stream a `.wav` stem (add `?download=1` to download as an attachment).
- `GET /api/health` — Health check.
