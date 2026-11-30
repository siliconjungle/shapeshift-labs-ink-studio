"""Stage 5: base channels (Kimodo + MotionBricks, retargeted) + anime gains + hand keys + hand IK + Kimodo detail layer -> final curves.

Everything is DATA in beats.json (windows, gains, mutes), nothing is hard-coded here. Order of the layers:
  1 "gains":        exaggerate a motion about the standing pose over a window. generated motion is small and realistic; anime needs wind-ups.
                    {"channels": [...], "gain": 1.6, "window": [t0, t1, t2, t3]}   (0 -> full gain over t0..t1, full until t2, back to 1 over t2..t3)
                    {"stand": [0.3, 1.0]} (optional per row) = the time range whose mean is the "standing" value the gain scales about
  2 "detail_layer": the organic detail of a Kimodo segment (everything faster than ~0.6 s: weight shifts, breathing, follow-through) added on
                    top of AUTHORED or generated curves, time-warped onto the story window it describes.
                    {"windows": [{"seg": "pull", "gen": [0, 2.6], "story": [1.5, 4.3]}],   gen = seconds INSIDE the segment (leave "seg" out for absolute clip seconds)
                     USE IT over hand-keyed or MotionBricks windows, NOT over the same Kimodo frames the timeline already plays (that adds the motion on top of itself)
                     "gain": {"torsoPitch": 0.5, ...}, "mute": [{"channels": ["headYaw"], "window": [2.85, 2.95, 4.55, 4.7]}]}
  3 "keys":         hand-keyed curves: {"channel": "headRoll", "rows": [[t, value, mode], ...], "blend": [t0, t1, t2, t3]}   mode: f e o i l h or ["s", hz, zeta]
  4 "ik":           arm IK contacts on the real rig kinematics (hand stays on a point / path):
                    {"side": "right", "point": "grip"|"tip", "target": [x, y, z] | "path": [[t, x, y, z, "e"], ...], "window": [t0, t1, t2, t3]}
                    targets are START-FRAME points (x his left, y up, z forward, rig metres), converted into the moving actor frame every frame (tests/run_tests.py
                    proves a turned actor's hand lands on the target within 1 cm); "frame": "body" = already relative to his body; out-of-reach targets are pulled in to the rig's reach.
  4b body clearance (default on, "body_clearance": false to disable): an arm whose hand points are inside the torso capsule is pushed out by IK (see clear_body)
  5 loop seam (beats.loops): the last "loop_ease" seconds (default 0.35) ease onto sample 0, and the last sample IS the first.
Finally every channel is clipped to the joint limits (mbk_rig.LIMITS) and 'ground' defaults to 1.

  python scripts/mbk.py blend --project <workdir>  ->  npz/channels.blend.npz + npz/blend-report.json
"""
from __future__ import annotations
import argparse, json, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np
from scipy.ndimage import gaussian_filter1d
import mbk_config as C
import mbk_soma as S
from mbk_rig import *

SPREAD_OFFSET = 0.35
DEFAULT_DETAIL_GAIN = {'torsoPitch': 0.5, 'torsoRoll': 0.5, 'torsoYaw': 0.45, 'headPitch': 0.4, 'headYaw': 0.5, 'pelvisRoll': 0.6,
                       'leftArmSpread': 0.35, 'rightArmSpread': 0.35, 'leftArmForward': 0.35, 'rightArmForward': 0.35, 'leftElbowBend': 0.35, 'rightElbowBend': 0.35}


def raw_channels(q, root, fps=30.0):
    """RAW geometric angles measured from the SOMA clip (not rig-solved): 0 = hanging for ArmSpread (v2 = raw - SPREAD_OFFSET). Used for the detail layer only,
    where the high-pass makes constant offsets vanish, so this approximate mapping is exactly right for what it is used for."""
    I = S.names_ix()
    Wl, Pw = S.world(q, root)
    chest, hips = Wl[I['Chest']], Wl[I['Hips']]
    head = chest.inv() * Wl[I['Head']]
    cu = chest.apply([0, 1, 0]); cf = chest.apply([0, 0, 1]); hf = head.apply([0, 0, 1]); hu = hips.apply([0, 1, 0])
    ch = {'torsoRoll': np.arctan2(-cu[:, 0], cu[:, 1]), 'torsoPitch': np.arctan2(-cf[:, 1], np.linalg.norm(cf[:, [0, 2]], axis=1)),
          'torsoYaw': np.arctan2(cf[:, 0], cf[:, 2]), 'pelvisRoll': np.arctan2(-hu[:, 0], hu[:, 1]),
          'headPitch': np.arctan2(-hf[:, 1], np.linalg.norm(hf[:, [0, 2]], axis=1)), 'headYaw': np.arctan2(hf[:, 0], hf[:, 2])}

    def bend(a, b):
        return np.arccos(np.clip(np.sum(a * b, axis=1) / np.maximum(np.linalg.norm(a, axis=1) * np.linalg.norm(b, axis=1), 1e-8), -1, 1))
    for side in ('Left', 'Right'):
        low = side.lower()
        upper = Pw[:, I[side + 'ForeArm']] - Pw[:, I[side + 'Arm']]; lower = Pw[:, I[side + 'Hand']] - Pw[:, I[side + 'ForeArm']]
        u = chest.inv().apply(upper)
        ch[low + 'ArmSpread'] = np.arctan2(np.abs(u[:, 0]), -u[:, 1])
        ch[low + 'ArmForward'] = np.arctan2(u[:, 2], np.linalg.norm(u[:, [0, 1]], axis=1))
        ch[low + 'ElbowBend'] = bend(upper, lower)
    return {k: gaussian_filter1d(v, 1.5, mode='nearest') for k, v in ch.items()}


def apply_gains(CH, T, rows, report):
    for g in rows:
        check_channel_names(g['channels'], 'gains.channels')
        w = window(T, *g['window'])
        a, b = g.get('stand', [0.3, 1.0])
        sel = (T >= a) & (T <= b)
        gain = 1 + (g['gain'] - 1) * w
        for n in g['channels']:
            if n not in CH:
                raise SystemExit(f'[blend] gains: unknown channel {n}')
            stand = CH[n][sel].mean() if sel.any() else CH[n][0]
            CH[n] = stand + (CH[n] - stand) * gain
        report.setdefault('gains', []).append(g['channels'])


def apply_detail(CH, T, spec, P, ranges, report):
    q, root = S.load(P['kimodo'])
    fps = float(np.load(P['kimodo'])['fps'])
    raw = raw_channels(q, root, fps)
    gain = dict(DEFAULT_DETAIL_GAIN); gain.update(spec.get('gain', {}))
    mutes = spec.get('mute', [])
    used = {}
    for name, gn_ in gain.items():
        if name not in KNOWN_CHANNELS:
            raise SystemExit(f'[blend] detail_layer.gain: unknown channel {name!r}')
        if name not in raw or name not in CH:
            continue
        src = raw[name]
        detail = src - gaussian_filter1d(src, 0.6 * fps, mode='nearest')
        add = np.zeros(len(T))
        for w in spec['windows']:
            g0, g1 = w['gen']; s0, s1 = w['story']
            if 'seg' in w:
                g0 += ranges[w['seg']][0] / fps; g1 += ranges[w['seg']][0] / fps
            sel = (T >= s0) & (T <= s1)
            tg = g0 + (T[sel] - s0) / (s1 - s0) * (g1 - g0)
            val = np.interp(tg * fps, np.arange(len(src)), detail)
            u = (T[sel] - s0) / (s1 - s0)
            env = np.minimum(1, np.minimum(u, 1 - u) / 0.12)             # feathered edges
            for m in mutes:
                if name in m['channels'] or '*' in m['channels']:
                    env = env * (1 - window(T[sel], *m['window']))
            add[sel] += val * env
        CH[name] = CH[name] + add * gn_
        used[name] = round(float(np.abs(add * gn_).max()), 3)
    report['detail_max_added_rad'] = used


def apply_keys(CH, T, rows, loop, report):
    for k in rows:
        n = k['channel']
        check_channel_names([n], 'keys.channel')
        c = Curve(k['rows'], loop=None)
        w = window(T, *k['blend']) if 'blend' in k else np.ones(len(T))
        CH[n] = CH.get(n, np.zeros(len(T))) * (1 - w) + c(T) * w
    report['keys'] = [k['channel'] for k in rows]


def apply_ik(CH, T, rows, report):
    """hand IK on the real rig FK. Targets are START-FRAME points (x his left, y up, z forward, rig metres) by default: each frame converts them into the
    moving actor frame first (root yaw / pitch / roll / translation + the player's ground re-plant undone), so the hand lands on the point however
    he is turned. {"frame": "body"} = the target is already relative to his own body (e.g. a scabbard at his hip)."""
    errs = []
    for spec in rows:
        side = spec['side']; ptype = spec.get('point', 'grip')
        alpha = 1.0 if ptype == 'tip' else 0.0
        frame = spec.get('frame', 'start')
        if frame not in ('start', 'body'):
            raise SystemExit(f"[blend] ik.frame must be 'start' or 'body', not {frame!r}")
        w = window(T, *spec['window'])
        if 'path' in spec:
            pts = np.array([[p[1], p[2], p[3]] for p in spec['path']])
            ts = [p[0] for p in spec['path']]
            curves = [Curve([(ts[i], pts[i, c], (spec['path'][i][4] if len(spec['path'][i]) > 4 else 'f')) for i in range(len(ts))]) for c in range(3)]
            tgt_all = np.stack([c(T) for c in curves], 1)
        else:
            tgt_all = np.tile(np.array(spec['target'], float), (len(T), 1))
        prev = np.array([CH[side + n][0] for n in ('ArmForward', 'ArmSpread', 'ArmTwist', 'ElbowBend')])
        worst = 0.0
        for i in range(len(T)):
            if w[i] < 1e-3:
                continue
            ch = {n: CH[n][i] for n in CH}
            tgt = start_to_actor(ch, tgt_all[i]) if frame == 'start' else tgt_all[i]
            sh = arm_chain(ch, side)['shoulder']
            v = tgt - sh; d = np.linalg.norm(v)
            if d > REACH:
                tgt = sh + v * (REACH / d)
            free = np.array([CH[side + n][i] for n in ('ArmForward', 'ArmSpread', 'ArmTwist', 'ElbowBend')])
            x, e = solve_arm(ch, side, tgt, 'grip', prev, free, lam=0.00003, alpha=alpha)    # contacts must HIT: almost no pull toward the free pose
            prev = x; errs.append(e)
            m = w[i] * w[i] * (3 - 2 * w[i])
            if m > 0.99:
                worst = max(worst, e)
            for n_, val in zip(('ArmForward', 'ArmSpread', 'ArmTwist', 'ElbowBend'), x):
                CH[side + n_][i] = CH[side + n_][i] * (1 - m) + val * m
        spec['_worst_error_m'] = round(float(worst), 4)
    report['ik'] = [dict(side=sp['side'], frame=sp.get('frame', 'start'), window=sp['window'], miss_at_full_weight_rig_m=sp.get('_worst_error_m')) for sp in rows]
    report['ik_arm_error_m'] = dict(mean=round(float(np.mean(errs)), 4), max=round(float(np.max(errs)), 4)) if errs else 'none'


def clear_body(CH, T, margin, report):
    """HANDS-IN-BODY remedy (beats.json "body_clearance", default on): wherever a grip / finger tip / knuckle point is inside the torso capsule (radius 0.13 rig m
    around the pelvis -> neck line, the same body model the guard uses), the arm is re-solved by IK so that point sits `margin` outside it. Only penetrating frames
    change; the fix follows the penetration smoothly because it is a small push from the current pose."""
    fixed = {'left': 0, 'right': 0}; worst = 0.0
    for i in range(len(T)):
        ch = {n: CH[n][i] for n in CH}
        Rt = torso_R(ch); pa = np.array([0, 0.87, 0.0]); pb = TORSO + Rt @ np.array([0, 0.40, 0.0]); ab = pb - pa
        for side in ('left', 'right'):
            A = arm_chain(ch, side); worst_pt = None
            for k in ('grip', 'tip', 'knuckle'):
                p = A[k]; u = np.clip(np.dot(p - pa, ab) / np.dot(ab, ab), 0, 1); q = pa + u * ab; dist = np.linalg.norm(p - q)
                if dist < 0.13 and (worst_pt is None or dist < worst_pt[1]):
                    worst_pt = (k, dist, p, q)
            if worst_pt is None:
                continue
            k, dist, p, q = worst_pt
            n = (p - q) / max(dist, 1e-6)
            tgt = p + n * (0.13 + margin - dist)
            free = np.array([CH[side + n_][i] for n_ in ('ArmForward', 'ArmSpread', 'ArmTwist', 'ElbowBend')])
            x, e = solve_arm(ch, side, tgt, k, free, free, lam=0.01)
            for n_, val in zip(('ArmForward', 'ArmSpread', 'ArmTwist', 'ElbowBend'), x):
                CH[side + n_][i] = val
            fixed[side] += 1; worst = max(worst, 0.13 - dist)
    report['body_clearance'] = dict(frames_fixed=fixed, deepest_before_rig_m=round(float(worst), 4))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--project', required=True)
    a = ap.parse_args()
    P = C.project_paths(a.project)
    beats = C.load_beats(a.project)
    z = np.load(P['base'])
    fps = float(z['fps'])
    CH = {k: z[k].copy() for k in z.files if k != 'fps'}
    T = np.arange(len(next(iter(CH.values())))) / fps
    report = {}
    kj = P['npz'] / 'kimodo.json'
    ranges = S.seg_ranges(kj) if kj.exists() else {}
    apply_gains(CH, T, beats.get('gains', []), report)
    if beats.get('detail_layer') and P['kimodo'].exists():
        apply_detail(CH, T, beats['detail_layer'], P, ranges, report)
    apply_keys(CH, T, beats.get('keys', []), beats.get('loops', False), report)
    apply_ik(CH, T, beats.get('ik', []), report)
    if beats.get('body_clearance', True):
        clear_body(CH, T, float(beats.get('body_clearance_margin', 0.012)), report)
    if beats.get('loops'):
        ease = float(beats.get('loop_ease', 0.35)); dur = T[-1]
        we = smooth(dur - ease, dur, T)
        for n in CH:
            CH[n] = CH[n] * (1 - we) + CH[n][0] * we
            CH[n][-1] = CH[n][0]
    CH = clip_limits(CH)
    CH.setdefault('ground', np.ones(len(T)))
    bad = [n for n, v in CH.items() if not np.all(np.isfinite(v))]
    if bad:
        raise SystemExit(f'[blend] NaN / inf in channels {bad}: refusing to write (check the beats: windows with t0 == t1, zero-length segments)')
    np.savez(P['blend'], fps=fps, **CH)
    (P['npz'] / 'blend-report.json').write_text(json.dumps(report, indent=1))
    print('BLEND_DONE', json.dumps(report))


if __name__ == '__main__':
    main()
