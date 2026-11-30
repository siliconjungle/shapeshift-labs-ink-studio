"""Stage 3b: MotionBricks (NVIDIA SOMA N1, TensorRT, GPU): IN-BETWEENING toward target poses, and locomotion recording.

Run with the motionbricks venv python and cwd = the motionbricks repo (mbk.py does both):   python scripts/mbk.py mb --project <workdir>

beats.json  "motionbricks":
  "inbetween": [ {"name": "wind",
                  "context": {"seg": "pull", "at": "end"},      # the 4 poses ENDING at this Kimodo frame are the context (what he is doing now)
                  "target":  {"seg": "slash", "at": 12},        # ntgt poses STARTING at this Kimodo frame are the target (where he must arrive)
                  "ntgt": 4,                                    # 1-4 target poses
                  "chain": false } ]                            # true = the context is the last 4 frames the previous transition produced
  "locomotion": [ {"name": "walk", "mode": "walk", "seconds": 3.0},       # idle | walk | run | crouch  (EVALUATION ONLY: see below)
                  {"name": "custom", "segments": [{"seconds": 2, "strength": 0, "run": false, "heading": 0, "mode": null}, ...]} ]
LICENCE: locomotion drives MotionBricks' own character, which plays NVIDIA's evaluation-only SAMPLE clips internally. Its output is for TESTING ONLY, never ship it.
A frame reference is an int, or {"seg": <kimodo segment id>, "at": "start" | "end" | <frames into the segment>} (needs npz/kimodo.json).
Output per clip: npz/mb-<name>.kimodo.npz (Kimodo format, Y up, 30 fps, usable as a timeline source "mb:<name>") + npz/mb-report.json.
MotionBricks makes the length itself (about 1 - 2 s between poses 16 - 30 frames apart); the timeline time-scales it.
"""
from __future__ import annotations
import argparse, json, math, os, shutil, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np

LICENCE_WARNING = (
    '!' * 100 + chr(10) +
    "[mb] LICENCE WARNING: MotionBricks locomotion plays NVIDIA's SAMPLE motion clips internally (idle clips + blend-space primitives)." + chr(10) +
    '[mb] Those are under the NVIDIA Sample Data Evaluation License: evaluation / testing only. Locomotion output is for TESTING ONLY - do NOT ship it.' + chr(10) +
    '[mb] (In-betweening uses only the ONNX model and your own Kimodo poses and has no such limit.)' + chr(10) + '!' * 100)
EVAL_ONLY = 'evaluation-only (NVIDIA Sample Data Evaluation License): do not ship'


def world_fk(local, parents):
    """local [n,7] pos+quat(xyzw) -> world positions [n,3], world quats [n,4]"""
    from scipy.spatial.transform import Rotation as Rot
    n = local.shape[0]
    wpos = np.zeros((n, 3)); wrot = [None] * n
    for j in range(n):
        r = Rot.from_quat(local[j, 3:7]); p = parents[j]
        if p < 0:
            wrot[j] = r; wpos[j] = local[j, :3]
        else:
            wrot[j] = wrot[p] * r; wpos[j] = wpos[p] + wrot[p].apply(local[j, :3])
    return wpos, np.array([w.as_quat() for w in wrot])


def write_npz(path, skeleton, frames, model_to_runtime, fps=30.0):
    """World-space joint positions + rotations per frame and the reference pose (a simple world-space record format)"""
    from scipy.spatial.transform import Rotation as Rot
    n = skeleton.num_joints
    parents = [skeleton.joint_parent(i) for i in range(n)]
    ref = skeleton.reference_local_transforms.numpy().reshape(n, 7).astype(np.float64).copy()
    m = np.array(model_to_runtime, dtype=np.float64); mr = Rot.from_quat(m[3:7])
    ref[0, :3] = mr.apply(ref[0, :3]) + m[:3]; ref[0, 3:7] = (mr * Rot.from_quat(ref[0, 3:7])).as_quat()
    rest_pos, rest_rot = world_fk(ref, parents)
    pos, rot = [], []
    for f in frames:
        wpos, wrot = world_fk(f.reshape(n, 7).astype(np.float64), parents)
        pos.append(wpos); rot.append(wrot)
    np.savez_compressed(path, names=np.array([skeleton.joint_name(i) for i in range(n)]), parents=np.array(parents), rest_pos=rest_pos, rest_rot=rest_rot,
                        pos=np.array(pos), rot=np.array(rot), fps=fps)


def seed_trt_cache(cache_dir: Path, repo: Path):
    """TensorRT plans (730 MB) are built once per GPU / TensorRT version. Copy the repo's existing plan (read-only) so the first run does not rebuild,
    and so a rebuild never writes into the MotionBricks repo."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    if list(cache_dir.glob('*.plan')):
        return
    src = repo / '.trt-cache'
    if src.exists():
        for f in src.iterdir():
            if f.is_file():
                shutil.copyfile(f, cache_dir / f.name)
        print('[mb] seeded the TensorRT plan cache from', src, flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--project', required=True)
    a = ap.parse_args()
    import mbk_config as C
    cfg = C.load_config()
    P = C.project_paths(a.project)
    beats = C.load_beats(a.project)
    mbj = beats.get('motionbricks', {})
    plan = mbj.get('inbetween', [])
    loco = mbj.get('locomotion', [])
    if not plan and not loco:
        print('[mb] nothing to do (no motionbricks.inbetween / locomotion in beats.json)')
        return
    if not C.wait_for_gpu(cfg.get('min_free_gpu_mib_mb', 2500), tries=12, pause=20):
        raise SystemExit('[mb] not enough free GPU memory; retry later')
    repo = Path(cfg['motionbricks_repo'])
    sys.path.insert(0, str(repo))
    os.chdir(repo)
    import warp as wp
    wp.config.kernel_cache_dir = os.environ.get('WARP_CACHE_PATH', str(Path(cfg['cache_root']) / 'warp'))
    from scipy.spatial.transform import Rotation as Rot
    import mbk_soma as S
    from app.runtime.common.rig import load_rig_assets
    from motionbricks.model.contract import ModelRig
    from motionbricks.model.soma.contract import SOMA_N1_FP32_ONNX_PATH
    from motionbricks.model.soma.engine import MotionBricksSOMAEngine
    trt = Path(cfg['cache_root']) / 'trt-cache'
    seed_trt_cache(trt, repo)
    P['npz'].mkdir(parents=True, exist_ok=True)
    wp.init(); wp.set_device(cfg.get('gpu_device', 'cuda:0'))
    assets = load_rig_assets(ModelRig.SOMA)
    sk = assets.clip_registry.skeleton; J = sk.num_joints
    parents = [sk.joint_parent(i) for i in range(J)]
    report = []
    t0 = time.time()
    with MotionBricksSOMAEngine(SOMA_N1_FP32_ONNX_PATH, model_to_runtime=assets.model_to_runtime, cache_dir=trt) as engine, wp.ScopedStream(engine.stream):
        def to_kimodo(npz_path, name):
            z = np.load(npz_path)
            Lk, rk = S.mb_world_to_kimodo(z['rot'], z['pos'][:, 0], z['rest_rot'], parents)
            np.savez(P['npz'] / f'mb-{name}.kimodo.npz', local_rot_mats=Lk.astype(np.float32), root_positions=rk.astype(np.float32), fps=30)
        # ---------------- in-betweening
        if plan:
            kj = P['npz'] / 'kimodo.json'
            ranges = S.seg_ranges(kj) if kj.exists() else {}
            src = np.load(P['kimodo'])
            L, root = src['local_rot_mats'], src['root_positions']
            if L.ndim == 5: L = L[0]
            if root.ndim == 3: root = root[0]
            ref = sk.reference_local_transforms.numpy().reshape(J, 7).astype(np.float64).copy()
            m = np.array(assets.model_to_runtime, dtype=np.float64); mr = Rot.from_quat(m[3:7])
            ref_run = ref.copy(); ref_run[0, :3] = mr.apply(ref[0, :3]) + m[:3]; ref_run[0, 3:7] = (mr * Rot.from_quat(ref[0, 3:7])).as_quat()
            _, rest_rot = world_fk(ref_run, parents)
            Pm = S.kimodo_to_mb(L, root, parents, ref, rest_rot).astype(np.float32)       # [T,77,7] in MotionBricks runtime space
            print('[mb] kimodo -> MotionBricks poses', Pm.shape, flush=True)
            arr = lambda x: wp.array(np.ascontiguousarray(x, dtype=np.float32), dtype=wp.transform)
            context, target, output = engine.create_input(sk), engine.create_input(sk), engine.create_output(sk)
            prev_tail = None
            for tr in plan:
                e = S.frame_ref(tr['context'], ranges)
                tg0 = S.frame_ref(tr['target'], ranges)
                ntgt = int(tr.get('ntgt', 1))
                if e < 3 or tg0 + ntgt > len(Pm):
                    raise SystemExit(f"[mb] {tr['name']}: frames out of range (context end {e}, target {tg0}+{ntgt}, clip has {len(Pm)})")
                ctx = prev_tail if (tr.get('chain') and prev_tail is not None) else Pm[e - 3:e + 1]
                context.update_from_poses(arr(ctx), stream=engine.stream)
                target.update_from_poses(arr(Pm[tg0:tg0 + ntgt]), stream=engine.stream)
                engine.generate_animation(context, target, output)
                engine.synchronize()
                n = output.num_frames
                poses = output.poses[:n].numpy().astype(np.float64)
                prev_tail = poses[n - 4:n].astype(np.float32)
                tmp = P['npz'] / f"mb-{tr['name']}.world.npz"
                write_npz(tmp, sk, [poses[i] for i in range(n)], assets.model_to_runtime)
                to_kimodo(tmp, tr['name'])
                tmp.unlink()
                info = dict(name=tr['name'], kind='inbetween', frames=int(n), seconds=round(n / 30, 3), ctx_end=e, tgt=tg0, ntgt=ntgt, chain=bool(tr.get('chain')))
                report.append(info)
                print('MB_GENERATED', info, flush=True)
        # ---------------- locomotion (MotionBricks' own idle / walk / run / crouch state machine, driven through its public runtime API)
        if loco:
            print(LICENCE_WARNING, flush=True)
            from app.runtime.common.io.smart_primitive_document import SmartPrimitiveAssetPool
            from app.runtime.common.motion import CROUCH_LOCOMOTION_MODE, LINEAR_LOCOMOTION_MODE, LocomotionCommand
            from app.runtime.soma.character import SOMACharacter
            pool = SmartPrimitiveAssetPool(assets.clip_registry, assets.reference_pose, assets.model_to_runtime)
            FPS, DT = 30.0, 1.0 / 30.0
            BASE_HEADING = -90.0          # the character's start orientation; heading 0 = straight ahead from there (the retarget removes the start yaw anyway)

            def heading(deg):
                an = math.radians(deg + BASE_HEADING)
                return np.array([math.cos(an), math.sin(an), 0.0], dtype=np.float32)

            def record(segments):
                """segments: (seconds, strength 0..1, run?, heading deg, mode or None). Steps a SOMACharacter at 30 fps and returns its pose per frame."""
                start = wp.transform(wp.vec3(0.0, 0.0, 0.0), wp.quat_from_axis_angle(wp.vec3(0.0, 0.0, 1.0), math.radians(BASE_HEADING)))
                ch_ = SOMACharacter(engine, asset_pool=pool, initial_transform=start)
                still = LocomotionCommand(facing_direction=heading(0.0), movement=None)
                for _ in range(int(0.5 * FPS)):                    # let the idle settle before recording
                    ch_.step(DT, still)
                frames = []
                for seconds, strength, run, head, mode in segments:
                    direction = heading(head)
                    for _ in range(int(round(seconds * FPS))):
                        cmd = LocomotionCommand(facing_direction=direction, movement=(direction * strength if strength > 0 else None), use_max_speed=run, requested_mode=mode)
                        mode = None                                # a mode is requested once
                        ch_.step(DT, cmd)
                        engine.synchronize()
                        frames.append(ch_.current_pose.numpy().copy())
                return frames
            modes = {'crouch': CROUCH_LOCOMOTION_MODE, 'linear': LINEAR_LOCOMOTION_MODE}
            for lc in loco:
                if 'segments' in lc:
                    segs = [(float(s_['seconds']), float(s_.get('strength', 1.0)), bool(s_.get('run', False)), float(s_.get('heading', 0.0)),
                             modes.get(s_.get('mode')) if s_.get('mode') else None) for s_ in lc['segments']]
                else:
                    mode, sec = lc.get('mode', 'idle'), float(lc.get('seconds', 3.0))
                    segs = [(sec, 0.0 if mode in ('idle', 'crouch') else 1.0, mode == 'run', 0.0, CROUCH_LOCOMOTION_MODE if mode == 'crouch' else None)]
                frames = record(segs)
                tmp = P['npz'] / f"mb-{lc['name']}.world.npz"
                write_npz(tmp, sk, frames, assets.model_to_runtime)
                to_kimodo(tmp, lc['name'])
                tmp.unlink()
                info = dict(name=lc['name'], kind='locomotion', frames=len(frames), seconds=round(len(frames) / 30, 3), licence=EVAL_ONLY)
                report.append(info)
                print('MB_GENERATED', info, flush=True)
    (P['npz'] / 'mb-report.json').write_text(json.dumps(dict(model='MotionBricks SOMA N1 FP32 (TensorRT)', elapsed=round(time.time() - t0, 1), clips=report,
                                                              evaluation_only=[c['name'] for c in report if c.get('licence')]), indent=1))
    print('MB_DONE', f'{time.time() - t0:.0f}s', flush=True)


if __name__ == '__main__':
    main()
