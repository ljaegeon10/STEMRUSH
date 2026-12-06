"""Stem separation: Demucs 6-stem (htdemucs_6s: drums, bass, guitar, piano, vocals, other)
when available, HPSS + filters fallback otherwise. Stems are saved mono at 22.05 kHz,
which is what the analysis works on."""
from __future__ import annotations

import threading
from pathlib import Path

import numpy as np
import soundfile as sf

_model = None
_model_lock = threading.Lock()
MODEL_NAME = "htdemucs_6s"
STEM_SR = 22050
STEMS = ("drums", "bass", "guitar", "piano", "vocals", "other")


def demucs_status() -> dict:
    try:
        import torch  # noqa: F401
        from demucs.pretrained import get_model  # noqa: F401
    except Exception as e:  # noqa: BLE001
        return {"available": False, "device": None, "reason": str(e)}
    import torch
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    name = torch.cuda.get_device_name(0) if dev == "cuda" else "CPU"
    return {"available": True, "device": dev, "device_name": name}


def _get_model():
    global _model
    with _model_lock:
        if _model is None:
            from demucs.pretrained import get_model
            m = get_model(MODEL_NAME)
            m.eval()
            _model = m
        return _model


def separate(mix_path: Path, out_dir: Path, progress=None, force_fallback: bool = False) -> dict:
    """Writes <stem>.flac for every stem into out_dir. Returns {'method': ..., 'stems': [...]}."""
    out_dir.mkdir(parents=True, exist_ok=True)
    st = demucs_status()
    if st["available"] and not force_fallback:
        try:
            stems = _separate_demucs(mix_path, out_dir, progress)
            return {"method": "demucs", "device": st.get("device_name"), "stems": stems}
        except Exception as e:  # noqa: BLE001
            print(f"[separate] demucs failed, falling back to HPSS: {e}")
    _separate_hpss(mix_path, out_dir, progress)
    return {"method": "hpss", "device": "CPU", "stems": ["drums", "bass", "other"]}


def _separate_demucs(mix_path: Path, out_dir: Path, progress=None):
    import torch
    from demucs.apply import apply_model

    model = _get_model()
    data, sr = sf.read(str(mix_path), dtype="float32", always_2d=True)
    if sr != model.samplerate:
        import librosa
        data = librosa.resample(data.T, orig_sr=sr, target_sr=model.samplerate).T
        sr = model.samplerate
    if data.shape[1] == 1:
        data = np.repeat(data, 2, axis=1)
    wav = torch.from_numpy(np.ascontiguousarray(data.T[:2]))
    ref = wav.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    wav = (wav - mean) / std

    device = "cuda" if torch.cuda.is_available() else "cpu"
    model.to(device)
    n = wav.shape[-1]

    def cb(d):
        if progress is None:
            return
        try:
            off = d.get("segment_offset", 0)
            length = d.get("audio_length", n) or n
            progress(min(0.99, off / length))
        except Exception:  # noqa: BLE001
            pass

    with torch.no_grad():
        out = apply_model(model, wav[None], device=device, split=True, overlap=0.25,
                          progress=False, callback=cb)[0]
    out = (out * std + mean).cpu().numpy()
    import librosa
    names = list(model.sources)
    saved = []
    for stem in STEMS:
        if stem not in names:
            continue
        y = librosa.resample(out[names.index(stem)].mean(0), orig_sr=sr, target_sr=STEM_SR)
        sf.write(str(out_dir / f"{stem}.flac"), np.clip(y, -1, 1), STEM_SR, subtype="PCM_16")
        saved.append(stem)
    if device == "cuda":
        torch.cuda.empty_cache()
    if progress:
        progress(1.0)
    return saved


def _separate_hpss(mix_path: Path, out_dir: Path, progress=None):
    import librosa
    from scipy.signal import butter, sosfiltfilt

    sr = 22050
    y, _ = librosa.load(str(mix_path), sr=sr, mono=True)
    if progress:
        progress(0.2)
    harm, perc = librosa.effects.hpss(y, margin=(1.0, 2.0))
    if progress:
        progress(0.7)
    sos = butter(6, 260, btype="low", fs=sr, output="sos")
    bass = sosfiltfilt(sos, harm + 0.3 * perc)
    sos_m = butter(4, [280, 5000], btype="band", fs=sr, output="sos")
    other = sosfiltfilt(sos_m, harm)
    sf.write(str(out_dir / "drums.flac"), np.clip(perc, -1, 1), sr, subtype="PCM_16")
    sf.write(str(out_dir / "bass.flac"), np.clip(bass, -1, 1), sr, subtype="PCM_16")
    sf.write(str(out_dir / "other.flac"), np.clip(other, -1, 1), sr, subtype="PCM_16")
    if progress:
        progress(1.0)
