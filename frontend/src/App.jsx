import { useEffect, useRef, useState } from "react";

const STEM_META = {
  vocals: { label: "Vocals", color: "#ec4899" },
  drums: { label: "Drums", color: "#f97316" },
  bass: { label: "Bass", color: "#3b82f6" },
  other: { label: "Other", color: "#10b981" },
};

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export default function App() {
  const [url, setUrl] = useState("");
  const [job, setJob] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  // Audio mixer state
  const [audioReady, setAudioReady] = useState(false);
  const [loadingAudio, setLoadingAudio] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  const [volumes, setVolumes] = useState({
    vocals: 1,
    drums: 1,
    bass: 1,
    other: 1,
  });
  const [muted, setMuted] = useState({
    vocals: false,
    drums: false,
    bass: false,
    other: false,
  });
  const [soloed, setSoloed] = useState({
    vocals: false,
    drums: false,
    bass: false,
    other: false,
  });

  // Web Audio refs
  const ctxRef = useRef(null);
  const buffersRef = useRef({});
  const sourcesRef = useRef({});
  const gainsRef = useRef({});
  const startTimeRef = useRef(0);
  const offsetRef = useRef(0);
  const rafRef = useRef(null);

  // Cleanup audio on unmount
  useEffect(() => {
    return () => {
      stopPlayback();
      if (ctxRef.current) {
        ctxRef.current.close();
      }
    };
  }, []);

  // Poll job status while processing
  useEffect(() => {
    if (!job || job.status === "completed" || job.status === "failed") return;

    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/jobs/${job.job_id}`);
        if (!res.ok) return;
        const data = await res.json();
        setJob(data);
      } catch {
        // ignore transient poll errors
      }
    }, 2000);

    return () => clearInterval(timer);
  }, [job?.job_id, job?.status]);

  // Load decoded audio buffers when job completes
  useEffect(() => {
    if (job?.status !== "completed" || !job.stems) return;

    let cancelled = false;
    async function loadStems() {
      setLoadingAudio(true);
      setAudioReady(false);
      stopPlayback();

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!ctxRef.current) {
        ctxRef.current = new AudioCtx();
      }
      const ctx = ctxRef.current;

      const entries = Object.entries(job.stems);
      const loaded = {};
      let maxDur = 0;

      await Promise.all(
        entries.map(async ([name, stemUrl]) => {
          const res = await fetch(stemUrl);
          const arr = await res.arrayBuffer();
          const decoded = await ctx.decodeAudioData(arr);
          loaded[name] = decoded;
          if (decoded.duration > maxDur) maxDur = decoded.duration;
        })
      );

      if (!cancelled) {
        buffersRef.current = loaded;
        setDuration(maxDur);
        setCurrentTime(0);
        offsetRef.current = 0;
        setAudioReady(true);
        setLoadingAudio(false);
      }
    }

    loadStems().catch((err) => {
      if (!cancelled) {
        setError(`Failed to load audio stems: ${err.message}`);
        setLoadingAudio(false);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [job?.status, job?.job_id]);

  // Update GainNodes whenever volume, mute, or solo changes
  useEffect(() => {
    const anySolo = Object.values(soloed).some(Boolean);
    Object.keys(gainsRef.current).forEach((name) => {
      const gainNode = gainsRef.current[name];
      if (!gainNode) return;
      const isMuted = muted[name] || (anySolo && !soloed[name]);
      gainNode.gain.value = isMuted ? 0 : volumes[name];
    });
  }, [volumes, muted, soloed, isPlaying]);

  function stopPlayback() {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    Object.values(sourcesRef.current).forEach((src) => {
      try {
        src.stop();
      } catch {
        // already stopped
      }
    });
    sourcesRef.current = {};
    gainsRef.current = {};
    setIsPlaying(false);
  }

  function startPlayback(fromOffset = offsetRef.current) {
    const ctx = ctxRef.current;
    if (!ctx) return;
    if (ctx.state === "suspended") {
      ctx.resume();
    }

    stopPlayback();

    const anySolo = Object.values(soloed).some(Boolean);
    const now = ctx.currentTime;
    startTimeRef.current = now - fromOffset;
    offsetRef.current = fromOffset;

    Object.entries(buffersRef.current).forEach(([name, buffer]) => {
      const src = ctx.createBufferSource();
      src.buffer = buffer;

      const gain = ctx.createGain();
      const isMuted = muted[name] || (anySolo && !soloed[name]);
      gain.gain.value = isMuted ? 0 : volumes[name];

      src.connect(gain);
      gain.connect(ctx.destination);
      src.start(0, fromOffset);

      sourcesRef.current[name] = src;
      gainsRef.current[name] = gain;
    });

    setIsPlaying(true);

    const tick = () => {
      const elapsed = ctx.currentTime - startTimeRef.current;
      if (elapsed >= duration) {
        offsetRef.current = 0;
        setCurrentTime(0);
        stopPlayback();
        return;
      }
      offsetRef.current = elapsed;
      setCurrentTime(elapsed);
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }

  function togglePlay() {
    if (!audioReady) return;
    if (isPlaying) {
      stopPlayback();
    } else {
      startPlayback(offsetRef.current);
    }
  }

  function handleSeek(e) {
    const newTime = parseFloat(e.target.value);
    offsetRef.current = newTime;
    setCurrentTime(newTime);
    if (isPlaying) {
      startPlayback(newTime);
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (!url.trim()) return;

    setError(null);
    setSubmitting(true);
    stopPlayback();
    setAudioReady(false);
    setJob(null);

    try {
      const res = await fetch("/api/separate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: url.trim() }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.detail || "Failed to start separation job");
      }
      const data = await res.json();
      setJob(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="container">
      <header>
        <h1>StemSplit</h1>
        <p>Paste a YouTube link to separate Vocals, Drums, Bass, and Other.</p>
      </header>

      <form className="url-form" onSubmit={handleSubmit}>
        <input
          type="url"
          placeholder="https://www.youtube.com/watch?v=..."
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          required
        />
        <button type="submit" disabled={submitting}>
          {submitting ? "Starting..." : "Extract Stems"}
        </button>
      </form>

      {error && (
        <div className="status-card">
          <span className="status-badge failed">Error</span>
          <p className="error-text">{error}</p>
        </div>
      )}

      {job && job.status !== "completed" && (
        <div className="status-card">
          <span className={`status-badge ${job.status}`}>{job.status}</span>
          <p>{job.message}</p>
          {job.error && <p className="error-text">{job.error}</p>}
        </div>
      )}

      {job?.status === "completed" && (
        <div className="mixer-card">
          <div className="track-header">
            {job.thumbnail && (
              <img
                className="track-thumb"
                src={job.thumbnail}
                alt={job.title || "Track thumbnail"}
              />
            )}
            <div>
              <div className="track-title">{job.title || "Separated Track"}</div>
              <div className="track-meta">
                {loadingAudio
                  ? "Loading stems into mixer..."
                  : `${Object.keys(job.stems).length} stems ready`}
              </div>
            </div>
          </div>

          <div className="transport">
            <button
              className="play-btn"
              onClick={togglePlay}
              disabled={!audioReady}
            >
              {isPlaying ? "Pause" : "Play"}
            </button>
            <input
              type="range"
              className="seek-bar"
              min={0}
              max={duration || 1}
              step={0.05}
              value={currentTime}
              onChange={handleSeek}
              disabled={!audioReady}
            />
            <span className="time-display">
              {formatTime(currentTime)} / {formatTime(duration)}
            </span>
          </div>

          <div className="stems-list">
            {Object.entries(job.stems).map(([name, stemUrl]) => {
              const meta = STEM_META[name] || { label: name, color: "#6366f1" };
              return (
                <div className="stem-row" key={name}>
                  <div className="stem-label">
                    <span
                      className="stem-dot"
                      style={{ backgroundColor: meta.color }}
                    />
                    {meta.label}
                  </div>

                  <div className="stem-controls">
                    <button
                      type="button"
                      className={`ctrl-btn ${muted[name] ? "active-mute" : ""}`}
                      onClick={() =>
                        setMuted((prev) => ({ ...prev, [name]: !prev[name] }))
                      }
                      title="Mute"
                    >
                      M
                    </button>
                    <button
                      type="button"
                      className={`ctrl-btn ${soloed[name] ? "active-solo" : ""}`}
                      onClick={() =>
                        setSoloed((prev) => ({ ...prev, [name]: !prev[name] }))
                      }
                      title="Solo"
                    >
                      S
                    </button>
                  </div>

                  <input
                    type="range"
                    className="volume-slider"
                    min={0}
                    max={1}
                    step={0.01}
                    value={volumes[name]}
                    onChange={(e) =>
                      setVolumes((prev) => ({
                        ...prev,
                        [name]: parseFloat(e.target.value),
                      }))
                    }
                  />

                  <a
                    className="download-link"
                    href={`${stemUrl}?download=1`}
                    download={`${name}.wav`}
                  >
                    Download
                  </a>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
