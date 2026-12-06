"""Stem separation: Demucs 6-stem (htdemucs_6s: drums, bass, guitar, piano, vocals, other)
when available, HPSS + filters fallback otherwise. Stems are saved mono at 22.05 kHz,
which is what the analysis works on."""
from __future__ import annotations

import os
import threading

# Macs: the few operations Metal (MPS) lacks run on the CPU instead of failing; set before torch loads
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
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
    dev, name = pick_device()
    return {"available": True, "device": dev, "device_name": name}


_device = None


def pick_device() -> tuple[str, str]:
    """NVIDIA (CUDA) first, then an Apple silicon GPU (Metal, "mps"), then the CPU"""
    global _device
    if _device is None:
        import torch
        if torch.cuda.is_available():
            _device = ("cuda", torch.cuda.get_device_name(0))
        elif getattr(torch.backends, "mps", None) is not None and torch.backends.mps.is_available():
            _device = ("mps", _mac_chip() + " (Metal)")
        else:
            _device = ("cpu", "CPU")
    return _device


def _mac_chip() -> str:
    import subprocess
    try:
        r = subprocess.run(["sysctl", "-n", "machdep.cpu.brand_string"], capture_output=True, text=True, timeout=5)
        return r.stdout.strip() or "Apple GPU"
    except (OSError, subprocess.SubprocessError):
        return "Apple GPU"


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
            if st.get("device") != "mps":
                print(f"[separate] demucs failed, falling back to HPSS: {e}")
            else:   # Metal had trouble with this song: Demucs on the CPU is slower but still the real thing
                print(f"[separate] demucs on Metal failed, trying the CPU: {e}")
                try:
                    stems = _separate_demucs(mix_path, out_dir, progress, device="cpu")
                    return {"method": "demucs", "device": "CPU", "stems": stems}
                except Exception as e2:  # noqa: BLE001
                    print(f"[separate] demucs failed, falling back to HPSS: {e2}")
    _separate_hpss(mix_path, out_dir, progress)
    return {"method": "hpss", "device": "CPU", "stems": ["drums", "bass", "other"]}


def _separate_demucs(mix_path: Path, out_dir: Path, progress=None, device: str | None = None):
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

    device = device or pick_device()[0]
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
    elif device == "mps":
        torch.mps.empty_cache()
    if device != "cpu":
        model.to("cpu")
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
