"""Stage 3: Kimodo (SOMA, text -> motion), multi-prompt, from CACHED embeddings (no text encoder needed, so little GPU memory).

Reads beats.json: kimodo.segments [{id, text, seconds}], seed, kimodo.steps (default 100), kimodo.transition_frames (default 5), model
(default config 'model'). Segment k covers frames [cumsum(counts)[k-1], cumsum(counts)[k]) of the generated clip at 30 fps.

  python scripts/mbk.py kimodo --project <workdir>
Writes <workdir>/npz/kimodo.npz (Kimodo format: local_rot_mats, root_positions, posed_joints, fps ...) and npz/kimodo.json (segment frame ranges).
"""
from __future__ import annotations
import argparse, json, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import mbk_config as C
import numpy as np


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--project', required=True)
    ap.add_argument('--seed', type=int)
    ap.add_argument('--out', default='kimodo')
    a = ap.parse_args()
    cfg = C.load_config()
    P = C.project_paths(a.project)
    beats = C.load_beats(a.project)
    kb = beats.get('kimodo', {})
    segs = kb.get('segments', [])
    if not segs:
        print('[kimodo] no kimodo.segments in beats.json: nothing to generate (MotionBricks-only project)')
        return
    # the texts come from beats.json (NOT from the embedding manifest): every prompt must have a FRESH embedding for its exact text, or we stop
    from embed_text import norm_text
    quant = cfg.get('encoder_quant', '')
    shared = Path(cfg['cache_root']) / 'text-embeddings'
    texts = [norm_text(s_['text']) for s_ in segs]
    missing = [s_['id'] for s_, t in zip(segs, texts) if not (shared / f'{C.sha(t, quant)}.npy').exists()]
    if missing:
        raise SystemExit(f'[kimodo] no cached embedding for segment(s) {missing}: their text changed or was never embedded. Run the embed stage first.')
    texts_by_key = {t.strip().lower(): np.load(shared / f'{C.sha(t, quant)}.npy') for t in texts}
    if not C.wait_for_gpu(cfg.get('min_free_gpu_mib_kimodo', 3500), tries=12, pause=20):
        raise SystemExit('[kimodo] not enough free GPU memory (another job?); retry later')
    import torch
    from kimodo import load_model
    from kimodo.tools import seed_everything
    from kimodo.exports.motion_io import save_kimodo_npz

    class Cached:
        """text encoder stand-in: returns the cached LLM2Vec embeddings (so the 8B encoder is never loaded here)"""
        def __call__(self, texts):
            if isinstance(texts, str):
                texts = [texts]
            vs = []
            for t in texts:
                k = t.strip().lower()
                if not k:
                    vs.append(np.zeros((1, 4096), np.float32))
                elif k in texts_by_key:
                    vs.append(texts_by_key[k])
                else:
                    raise ValueError('no cached embedding for: ' + t + '  (run the embed stage first)')
            L = [len(v) for v in vs]
            arr = np.zeros((len(vs), max(L), 4096), np.float32)
            for i, v in enumerate(vs):
                arr[i, :len(v)] = v
            return torch.from_numpy(arr), L

    t0 = time.time()
    model_name = kb.get('model') or cfg.get('model', 'Kimodo-SOMA-RP-v1.2')
    model = load_model(model_name, device=cfg.get('gpu_device', 'cuda:0'), text_encoder=Cached())
    print('MODEL_LOADED fps', model.fps, flush=True)
    seed = a.seed if a.seed is not None else int(beats.get('seed', 1))
    seed_everything(seed)
    counts = [round(s['seconds'] * model.fps) for s in segs]
    out = model(texts, counts, constraint_lst=[], num_denoising_steps=int(kb.get('steps', 100)), num_samples=1, multi_prompt=True,
                num_transition_frames=int(kb.get('transition_frames', 5)), post_processing=True, return_numpy=True)
    single = {k: (v[0] if hasattr(v, 'shape') and len(v.shape) > 0 and v.shape[0] == 1 else v) for k, v in out.items()}
    single['fps'] = np.array(model.fps)
    P['npz'].mkdir(parents=True, exist_ok=True)
    save_kimodo_npz(str(P['npz'] / f'{a.out}.npz'), single)
    ends = np.cumsum(counts)
    starts = np.concatenate([[0], ends[:-1]])
    total = single['posed_joints'].shape[0]
    rep = dict(model=model_name, seed=seed, steps=int(kb.get('steps', 100)), fps=float(model.fps), frames=int(total), elapsed=round(time.time() - t0, 1),
               segments=[dict(id=s['id'], text=t, start=int(st), end=int(min(en, total) - 1), frames=int(en - st)) for s, t, st, en in zip(segs, texts, starts, ends)])
    (P['npz'] / f'{a.out}.json').write_text(json.dumps(rep, indent=1))
    print('KIMODO_DONE', single['posed_joints'].shape, f"{rep['elapsed']}s", flush=True)


if __name__ == '__main__':
    main()
