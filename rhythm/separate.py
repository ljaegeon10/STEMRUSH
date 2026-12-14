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
# STEMRUSH_KEEP_GPU=1: keep the Demucs model on the GPU between songs (loaded at startup by preload())
KEEP_GPU = os.environ.get("STEMRUSH_KEEP_GPU") == "1"

# Two GPUs visible (e.g. CUDA_VISIBLE_DEVICES=1,2 = V100,P40) and KEEP_GPU: Demucs lives on the fast GPU
# while nothing else is using it (the LLM server sleeping), and moves to the other one as soon as the LLM
# loads there. On the shared fast GPU it is capped (FAST_CAP_MIB) so the LLM always fits next to it.
FAST_CAP_MIB = int(os.environ.get("STEMRUSH_FAST_CAP_MIB", "1536"))
OTHERS_BUSY_MIB = int(os.environ.get("STEMRUSH_OTHERS_BUSY_MIB", "3000"))
_job_lock = threading.Lock()
_gpus = None   # (fast index, slow index) or None


def _gpu_pair():
    global _gpus
    if _gpus is None:
        _gpus = ()
        try:
            import torch
            if KEEP_GPU and torch.cuda.is_available() and torch.cuda.device_count() >= 2:
                order = sorted(range(torch.cuda.device_count()),
                               key=lambda i: torch.cuda.get_device_capability(i), reverse=True)
                fast, slow = order[0], order[1]
                total = torch.cuda.get_device_properties(fast).total_memory
                torch.cuda.set_per_process_memory_fraction(min(1.0, FAST_CAP_MIB * 2**20 / total), fast)
                _gpus = (fast, slow)
                print(f"[separate] GPU switch: fast={torch.cuda.get_device_name(fast)} "
                      f"slow={torch.cuda.get_device_name(slow)}")
        except Exception as e:  # noqa: BLE001
            print(f"[separate] GPU switch off: {e}")
    return _gpus or None


def _fast_free() -> bool:
    """True when no other program holds much memory on the fast GPU (the LLM is not loaded there)."""
    import torch
    fast, _ = _gpus
    free, total = torch.cuda.mem_get_info(fast)
    others = (total - free) // 2**20 - torch.cuda.memory_reserved(fast) // 2**20 - 400   # ~400 MiB: our context
    return others < OTHERS_BUSY_MIB


def _target() -> str:
    pair = _gpu_pair()
    if not pair:
        return "cuda"
    return f"cuda:{pair[0] if _fast_free() else pair[1]}"


def _model_device(model) -> str:
    try:
        d = next(model.parameters()).device
        return "cuda" if d.type == "cuda" and not _gpu_pair() else str(d)
    except StopIteration:
        return "cpu"


def _move(model, dev: str) -> None:
    import torch
    old = _model_device(model)
    if old == dev:
        return
    model.to(dev)
    if old.startswith("cuda"):
        with torch.cuda.device(old):
            torch.cuda.empty_cache()
    print(f"[separate] {MODEL_NAME}: {old} -> {dev} ({torch.cuda.get_device_name(dev)})")


def _rebalance_loop():
    import time
    while True:
        time.sleep(3)
        try:
            if _model is None or not _job_lock.acquire(blocking=False):
                continue
            try:
                _move(_model, _target())
            finally:
                _job_lock.release()
        except Exception as e:  # noqa: BLE001
            print(f"[separate] rebalance: {e}")


def demucs_status() -> dict:
    try:
        import torch  # noqa: F401
        from demucs.pretrained import get_model  # noqa: F401
    except Exception as e:  # noqa: BLE001
        return {"available": False, "device": None, "reason": str(e)}
    dev, name = pick_device()
    try:
        if _model is not None and _gpu_pair():
            import torch
            d = _model_device(_model)
            if d.startswith("cuda"):
                name = torch.cuda.get_device_name(d)
    except Exception:  # noqa: BLE001
        pass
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


def preload() -> None:
    """Load the Demucs model onto the GPU now, so the first song does not wait for it (KEEP_GPU only)."""
    try:
        st = demucs_status()
        if not (KEEP_GPU and st["available"] and st["device"] == "cuda"):
            return
        model = _get_model()
        with _job_lock:
            if _gpu_pair():
                _move(model, _target())
            else:
                model.to("cuda")
                print(f"[separate] {MODEL_NAME} kept on the GPU ({st.get('device_name')})")
        if _gpu_pair():
            threading.Thread(target=_rebalance_loop, daemon=True).start()
    except Exception as e:  # noqa: BLE001
        print(f"[separate] preload failed: {e}")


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
    if device is None and _gpu_pair():
        import torch
        with _job_lock:
            dev = _target()
            try:
                return _separate_demucs_on(mix_path, out_dir, progress, dev)
            except torch.cuda.OutOfMemoryError:
                slow = f"cuda:{_gpus[1]}"
                if dev == slow:
                    raise
                print(f"[separate] out of memory on {dev}, retrying on {slow}")
                torch.cuda.empty_cache()
                return _separate_demucs_on(mix_path, out_dir, progress, slow)
    return _separate_demucs_on(mix_path, out_dir, progress, device)


def _separate_demucs_on(mix_path: Path, out_dir: Path, progress=None, device: str | None = None):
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
    if _gpu_pair() and device.startswith("cuda"):
        _move(model, device)
    else:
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
    if device.startswith("cuda"):
        with torch.cuda.device(device):
            torch.cuda.empty_cache()
    elif device == "mps":
        torch.mps.empty_cache()
    if device != "cpu" and not (KEEP_GPU and device.startswith("cuda")):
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
