import { useEffect, useRef, useState } from "react";

const STEM_META = {
  vocals: { label: "Vocals", color: "#ec4899" },
  drums: { label: "Drums", color: "#f59e0b" },
  bass: { label: "Bass", color: "#06b6d4" },
  other: { label: "Other", color: "#84cc16" },
};

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

function extractYouTubeId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.hostname === "youtu.be") {
      return u.pathname.slice(1).split("/")[0] || null;
    }
    if (u.searchParams.has("v")) {
      return u.searchParams.get("v");
    }
    const match = u.pathname.match(/\/(?:embed|shorts|live)\/([^/?]+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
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
  const [loopEnabled, setLoopEnabled] = useState(false);
  const [loopStart, setLoopStart] = useState(0);
  const [loopEnd, setLoopEnd] = useState(0);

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
  const iframeRef = useRef(null);
  const loopEnabledRef = useRef(false);
  const loopStartRef = useRef(0);
  const loopEndRef = useRef(0);

  useEffect(() => {
    loopEnabledRef.current = loopEnabled;
    loopStartRef.current = loopStart;
    loopEndRef.current = loopEnd;
  }, [loopEnabled, loopStart, loopEnd]);

  function sendYtCommand(func, args = []) {
    iframeRef.current?.contentWindow?.postMessage(
      JSON.stringify({ event: "command", func, args }),
      "*"
    );
  }

  useEffect(() => {
    return () => {
      stopPlayback();
      if (ctxRef.current) {
        ctxRef.current.close();
      }
    };
  }, []);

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
        setLoopStart(0);
        setLoopEnd(maxDur);
        setLoopEnabled(false);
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

  useEffect(() => {
    const anySolo = Object.values(soloed).some(Boolean);
  const youtubeId = job?.url ? extractYouTubeId(job.url) : null;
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
    sendYtCommand("pauseVideo");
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
  const youtubeId = job?.url ? extractYouTubeId(job.url) : null;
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

    sendYtCommand("mute");
    sendYtCommand("seekTo", [fromOffset, true]);
    sendYtCommand("playVideo");

    setIsPlaying(true);

    const tick = () => {
      const elapsed = ctx.currentTime - startTimeRef.current;
      if (
        loopEnabledRef.current &&
        loopEndRef.current > loopStartRef.current &&
        elapsed >= loopEndRef.current
      ) {
        startPlayback(loopStartRef.current);
        return;
      }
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
    sendYtCommand("seekTo", [newTime, true]);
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

  const anySolo = Object.values(soloed).some(Boolean);
  const youtubeId = job?.url ? extractYouTubeId(job.url) : null;

  return (
    <main className="app-shell">
      <header className="hero-header">
        <div>
          <div className="brand-kicker">
            <span className="brand-led" aria-hidden="true" />
            4-Track Analog Rack // Demucs HT
          </div>
          <h1 className="hero-title">
            STEM<span>SPLIT</span>
          </h1>
          <p className="hero-subtitle">
            Drop a YouTube link. Tear the mix into Vocals, Drums, Bass &amp; Other.
          </p>
        </div>
        <div className="spec-badge">44.1kHz // WAV // 4-CH</div>
      </header>

      <form className="url-form" onSubmit={handleSubmit}>
        <input
          type="url"
          className="url-input"
          aria-label="YouTube URL"
          placeholder="https://www.youtube.com/watch?v=..."
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          required
        />
        <button className="btn-primary" type="submit" disabled={submitting}>
          {submitting ? "Routing..." : "Split Track"}
        </button>
      </form>

      {error && (
        <section className="rack-card status-card" role="alert">
          <div className="status-top">
            <span className="status-pill failed">Signal Error</span>
          </div>
          <p className="error-text">{error}</p>
        </section>
      )}

      {job && job.status !== "completed" && (
        <section className="rack-card status-card" aria-live="polite">
          <div className="status-top">
            <span className={`status-pill ${job.status}`}>{job.status}</span>
          </div>
          <p className="status-message">{job.message}</p>
          {job.error && <p className="error-text">{job.error}</p>}
        </section>
      )}

      {job?.status === "completed" && (
        <section className="rack-card mixer-card" aria-label="4-Channel Stem Mixer">
          <div className="track-header">
            <div className="track-info-wrap">
              {job.thumbnail && (
                <img
                  className="track-thumb"
                  src={job.thumbnail}
                  alt={job.title || "Track thumbnail"}
                />
              )}
              <div>
                <h2 className="track-title">{job.title || "Separated Track"}</h2>
                <div className="track-meta">
                  {loadingAudio
                    ? "Decoding 4-channel buffers..."
                    : `${Object.keys(job.stems).length} stems armed // ready`}
                </div>
              </div>
            </div>

            <div className={`vu-meter ${isPlaying ? "playing" : ""}`} aria-hidden="true">
              <span className="vu-bar" />
              <span className="vu-bar" />
              <span className="vu-bar" />
              <span className="vu-bar" />
              <span className="vu-bar" />
            </div>
          </div>

          <div className="transport">
            <button
              type="button"
              className="btn-primary play-btn"
              onClick={togglePlay}
              disabled={!audioReady}
            >
              {isPlaying ? "Pause" : "Play"}
            </button>
            <div className="seek-wrap">
              {loopEnabled && duration > 0 && (
                <div
                  className="loop-region"
                  aria-hidden="true"
                  style={{
                    left: `${(loopStart / duration) * 100}%`,
                    width: `${Math.max(0, ((loopEnd - loopStart) / duration) * 100)}%`,
                  }}
                />
              )}
              <input
                type="range"
                aria-label="Track seek"
                aria-valuetext={`${formatTime(currentTime)} of ${formatTime(duration)}`}
                className="studio-slider"
                min={0}
                max={duration || 1}
                step={0.05}
                value={currentTime}
                onChange={handleSeek}
                disabled={!audioReady}
                style={{
                  "--attr-min": 0,
                  "--attr-max": duration || 1,
                  "--control-value": currentTime,
                }}
              />
            </div>
            <span className="time-display">
              {formatTime(currentTime)} / {formatTime(duration)}
            </span>
          </div>

          <div className="loop-bar">
            <button
              type="button"
              className={`loop-toggle ${loopEnabled ? "active" : ""}`}
              onClick={() => setLoopEnabled((prev) => !prev)}
              disabled={!audioReady}
              aria-pressed={loopEnabled}
            >
              Loop {loopEnabled ? "ON" : "OFF"}
            </button>

            <div className="loop-point">
              <button
                type="button"
                className="ctrl-btn loop-set-btn"
                onClick={() =>
                  setLoopStart(Math.min(currentTime, Math.max(0, loopEnd - 0.5)))
                }
                disabled={!audioReady}
                title="Set loop start (A) to current time"
              >
                Set A
              </button>
              <span className="loop-time">{formatTime(loopStart)}</span>
            </div>

            <div className="loop-point">
              <button
                type="button"
                className="ctrl-btn loop-set-btn"
                onClick={() =>
                  setLoopEnd(Math.max(currentTime, Math.min(duration, loopStart + 0.5)))
                }
                disabled={!audioReady}
                title="Set loop end (B) to current time"
              >
                Set B
              </button>
              <span className="loop-time">{formatTime(loopEnd)}</span>
            </div>

            <button
              type="button"
              className="ctrl-btn loop-reset-btn"
              onClick={() => {
                setLoopStart(0);
                setLoopEnd(duration);
              }}
              disabled={!audioReady}
              title="Reset loop points"
            >
              Reset
            </button>
          </div>

          {youtubeId && (
            <div className="video-stage">
              <iframe
                ref={iframeRef}
                className="video-player"
                src={`https://www.youtube.com/embed/${youtubeId}?enablejsapi=1&mute=1&rel=0`}
                title={job.title || "YouTube video"}
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                allowFullScreen
              />
            </div>
          )}

          <div className="stems-list">
            {Object.entries(job.stems).map(([name, stemUrl]) => {
              const meta = STEM_META[name] || { label: name, color: "#f59e0b" };
              const isDimmed = muted[name] || (anySolo && !soloed[name]);
              const pct = Math.round(volumes[name] * 100);

              return (
                <div
                  className={`stem-row ${isDimmed ? "is-dimmed" : ""}`}
                  key={name}
                  style={{ "--stem-color": meta.color }}
                >
                  <div className="stem-label">
                    <span className="stem-led" aria-hidden="true" />
                    {meta.label}
                  </div>

                  <div className="stem-controls">
                    <button
                      type="button"
                      className={`ctrl-btn ${muted[name] ? "active-mute" : ""}`}
                      onClick={() =>
                        setMuted((prev) => ({ ...prev, [name]: !prev[name] }))
                      }
                      aria-pressed={muted[name]}
                      title="Mute channel"
                    >
                      M
                    </button>
                    <button
                      type="button"
                      className={`ctrl-btn ${soloed[name] ? "active-solo" : ""}`}
                      onClick={() =>
                        setSoloed((prev) => ({ ...prev, [name]: !prev[name] }))
                      }
                      aria-pressed={soloed[name]}
                      title="Solo channel"
                    >
                      S
                    </button>
                  </div>

                  <input
                    type="range"
                    aria-label={`${meta.label} volume`}
                    aria-valuetext={`${pct}%`}
                    className="studio-slider"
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
                    style={{
                      "--attr-min": 0,
                      "--attr-max": 1,
                      "--control-value": volumes[name],
                    }}
                  />

                  <span className="vol-readout">{pct}%</span>

                  <a
                    className="download-link"
                    href={`${stemUrl}?download=1`}
                    download={`${name}.wav`}
                  >
                    WAV
                  </a>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </main>
  );
}
