"""Stage 4: SOMA-77 -> Radbro channels (mapping v2 "direct", the semantics of app/src/character/acting/actingPose.js).

1. ASSEMBLE the SOMA base track (SOMA space, beats.fps) from beats.json "timeline": each row says which source plays when
   (story seconds -> source frames), with a mode ('lin' play a -> b, 'pp' play a -> b -> a = a hold with life in it); cuts are slerp-crossfaded and the root
   (position + heading) of each incoming row is ALIGNED to where the outgoing row is at the cut, so a locomotion clip (which starts at the origin) can follow a Kimodo clip.
   Sources: "kimodo" (npz/kimodo.npz) and "mb:<name>" (npz/mb-<name>.kimodo.npz from the MotionBricks stage).
2. RETARGET every frame onto the Radbro rig (deterministic, no random):
   root yaw / pitch / roll from the hips; torso = chest relative to the hips (XYZ); head = head relative to the chest (YXZ);
   arms: damped least squares on the rig's own arm FK so ELBOW and WRIST land where the SOMA elbow / wrist are (arm lengths rescaled);
   legs: leg IK on the ankle relative to the hip (leg lengths rescaled); foot pitch / yaw from the SOMA foot orientation.

SPREAD OFFSET (read references/channels.md): the arm solve works on the real rig FK, so <side>ArmSpread comes out directly in v2 semantics
(0 = arm 20 deg out of the A-pose, -0.35 = hanging on the seam, 1.22 = horizontal, 2.4 = overhead). Nothing to convert here. Raw GEOMETRIC angles
measured from SOMA (the detail layer in blend.py: 0 = hanging, pi/2 = horizontal) differ by exactly 0.35:  v2 = raw - 0.35 (SPREAD_OFFSET).

  python scripts/mbk.py retarget --project <workdir>
  -> npz/base-60fps.npz (SOMA, Kimodo format) + npz/channels.base.npz + npz/base-sources.json + npz/base-scales.json
"""
from __future__ import annotations
import argparse, json, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np
from scipy.spatial.transform import Rotation as R
import mbk_config as C
import mbk_soma as S
from mbk_rig import *

SPREAD_OFFSET = 0.35        # v2 ArmSpread = raw geometric spread (0 = hanging) - 0.35
# ARM IK options (beats.json "retarget": {...}). The arm has several solution families (overhead: forward-up vs side-up); once on one it STAYS unless another
# is branch_penalty (m) better; the continuous branch is kept without trying others while its error is under branch_stay (m). high_arm_prior is a weak
# pull of ArmForward / ArmTwist toward 0, applied ONLY while the arm is above horizontal (previous frame spread or forward > 1.2): there equal fits choose
# the spread family instead of flipping. Everywhere else the solve is the plain least-squares of the reference retarget (about 1 cm mean error).
ARM_OPTS = dict(branch_penalty=0.04, branch_stay=0.02, high_arm_prior=0.005)

# ------------------------------------------------------------------ 1. assemble
def frames_for(seg, T, a, b):
    t0, t1, mode = seg['t0'], seg['t1'], seg.get('mode', 'lin')
    u = (T - t0) / (t1 - t0)
    if mode == 'pp':
        u = 1 - np.abs(((2 * np.clip(u, 0, 1)) % 2) - 1)      # a -> b -> a over the row (a hold with life in it); ends back on a
    return a + (b - a) * np.clip(u, 0, 1)


def assemble(beats, P):
    fps = float(beats.get('fps', 60)); dur = float(beats['duration']); N = int(round(dur * fps)) + 1
    kj = P['npz'] / 'kimodo.json'
    ranges = S.seg_ranges(kj) if kj.exists() else {}
    srcs = {}

    def get(name):
        if name not in srcs:
            if name == 'kimodo':
                srcs[name] = S.load(P['kimodo'])
            elif name.startswith('mb:'):
                srcs[name] = S.load(P['npz'] / f'mb-{name[3:]}.kimodo.npz')
            else:
                raise SystemExit(f'[retarget] unknown timeline source {name!r} (use "kimodo" or "mb:<name>")')
        return srcs[name]
    TL = beats['timeline']
    for s in TL:
        sq, _ = get(s['source'])
        n = len(sq)
        ref = lambda x: (n - 1 if x == 'end' else S.frame_ref(x, ranges))
        s['_a'], s['_b'] = ref(s['a']), ref(s['b'])
        if not (0 <= s['_a'] < n and 0 <= s['_b'] < n):
            raise SystemExit(f"[retarget] timeline row {s} is outside its source ({n} frames)")
    T = np.arange(N) / fps
    q = np.zeros((N, 77, 4)); r = np.zeros((N, 3)); filled = np.zeros(N, bool)

    xf = [None] * len(TL)                       # per row: (Ry rotation, source root at the cut, destination root xz) = the alignment of that row

    def sample_seg(i, Tt):
        s = TL[i]; sq, sr = get(s['source'])
        qq, rr = S.sample(sq, sr, frames_for(s, Tt, s['_a'], s['_b']))
        if xf[i] is not None:
            Ry, r0, dst = xf[i]
            qq = qq.copy()
            qq[:, 0] = (Ry * R.from_quat(qq[:, 0])).as_quat()
            rr = Ry.apply(rr - r0) + np.array([dst[0], r0[1], dst[1]])
        return qq, rr

    def yaw_of(qroot):
        f = R.from_quat(qroot).apply([0, 0, 1])
        return float(np.arctan2(f[0], f[2]))
    if beats.get('align_cuts', True):
        for k in range(1, len(TL)):
            tc = np.array([TL[k]['t0']])
            qa, ra = sample_seg(k - 1, tc)                                           # where the outgoing row is at the cut (already aligned)
            qb, rb = S.sample(*get(TL[k]['source']), frames_for(TL[k], tc, TL[k]['_a'], TL[k]['_b']))   # where the incoming row starts (raw)
            d = yaw_of(qa[0, 0]) - yaw_of(qb[0, 0])
            xf[k] = (R.from_euler('y', d), rb[0].copy(), (float(ra[0, 0]), float(ra[0, 2])))
    for k, s in enumerate(TL):
        sel = (T >= s['t0']) & (T < s['t1'])
        if k == len(TL) - 1:
            sel = T >= s['t0']
        if not sel.any():
            continue
        q[sel], r[sel] = sample_seg(k, T[sel]); filled |= sel
    if not filled.all():
        raise SystemExit(f'[retarget] the timeline leaves gaps: first unfilled time {T[~filled][0]:.2f}s (rows must cover 0 - {dur}s)')
    XF = float(beats.get('crossfade', 0.14))
    for k in range(1, len(TL)):
        tc = TL[k]['t0']; sel = (T >= tc - XF / 2) & (T <= tc + XF / 2)
        if not sel.any():
            continue
        w = (T[sel] - (tc - XF / 2)) / XF; w = w * w * (3 - 2 * w)
        qa, ra = sample_seg(k - 1, T[sel]); qb, rb = sample_seg(k, T[sel])
        q[sel] = S.slerp(qa, qb, w[:, None, None]); r[sel] = (1 - w[:, None]) * ra + w[:, None] * rb
    runs = [dict(t0=s['t0'], t1=s['t1'], source=s['source'], a=s['_a'], b=s['_b'], mode=s.get('mode', 'lin')) for s in TL]
    return T, q, r, runs


# ------------------------------------------------------------------ 2. retarget
def dec(Rm, order):
    return R.from_matrix(Rm).as_euler(order)


def arm6(ch, side, targets, x0, prior, lam=0.002, iters=25):
    k = side
    high = (x0[1] > 1.2) or (x0[0] > 1.2)
    pw = ARM_OPTS['high_arm_prior'] if high else 0.0
    PR = np.array([pw, 0.0, pw, 0.0])

    def f(x):
        c = dict(ch)
        c[k + 'ArmForward'], c[k + 'ArmSpread'], c[k + 'ArmTwist'], c[k + 'ElbowBend'] = x
        a = arm_chain(c, side)
        return np.concatenate([a['elbow'], a['wrist']])
    x = np.clip(np.array(x0, float), ARM_LO, ARM_HI)
    for _ in range(iters):
        fx = f(x); r = targets - fx
        J = np.empty((6, 4))
        for j in range(4):
            xp = x.copy(); xp[j] += 1e-4; J[:, j] = (f(xp) - fx) / 1e-4
        A = J.T @ J + (lam + 1e-4) * np.eye(4) + np.diag(PR)
        b = J.T @ r + lam * (prior - x) - PR * x
        dx = np.clip(np.linalg.solve(A, b), -0.5, 0.5)
        x = np.clip(x + dx, ARM_LO, ARM_HI)
        if np.abs(dx).max() < 1e-5:
            break
    return x, np.linalg.norm(targets - f(x))


def retarget(q, root, root_xz='keep'):
    I = S.names_ix()
    T = len(q)
    Wl, Pw = S.world(q, root)
    Wh, Wc, Wk = Wl[I['Hips']], Wl[I['Chest']], Wl[I['Head']]
    ypr = Wh.as_euler('YXZ')
    yaw0 = ypr[0, 0]
    foot_y = np.minimum(Pw[:, I['LeftFoot'], 1], Pw[:, I['RightFoot'], 1]).min()
    hipH = np.percentile(Pw[:, I['Hips'], 1], 90) - foot_y + 0.04
    kL = 0.75 / hipH
    soma_arm = np.mean([np.linalg.norm(Pw[0, I[s + 'ForeArm']] - Pw[0, I[s + 'Arm']]) + np.linalg.norm(Pw[0, I[s + 'Hand']] - Pw[0, I[s + 'ForeArm']]) for s in ('Left', 'Right')])
    rig_arm = np.linalg.norm(ELBOW['left']) + np.linalg.norm(WRIST['left'])
    kA = rig_arm / soma_arm
    print(f'scales: leg {kL:.3f} (hip height {hipH:.3f} m), arm {kA:.3f}')
    out = {n: np.zeros(T) for n in ROOT + BODY}
    for s in ('left', 'right'):
        for n in PER_SIDE:
            out[s + n] = np.zeros(T)
    out['rootYaw'] = np.unwrap(ypr[:, 0]) - yaw0
    out['rootPitch'] = ypr[:, 1]; out['rootRoll'] = ypr[:, 2]
    Rt = dec(np.einsum('tji,tjk->tik', Wh.as_matrix(), Wc.as_matrix()), 'XYZ')
    out['torsoPitch'], out['torsoYaw'], out['torsoRoll'] = Rt[:, 0], Rt[:, 1], Rt[:, 2]
    Rhd = dec(np.einsum('tji,tjk->tik', Wc.as_matrix(), Wk.as_matrix()), 'YXZ')
    out['headYaw'], out['headPitch'], out['headRoll'] = Rhd[:, 0], Rhd[:, 1], Rhd[:, 2]
    d = (Pw[:, I['Hips']] - Pw[0, I['Hips']]) * kL
    d = d @ R.from_euler('y', -yaw0).as_matrix().T
    out['rootX'], out['rootZ'] = d[:, 0].copy(), d[:, 2].copy()
    if root_xz == 'inplace':
        out['rootX'][:] = 0; out['rootZ'][:] = 0
    hh = np.array([0.0, 0.80, 0.0])
    for i in range(T):                                   # pitch / roll turn him about his hips, not his feet
        Ra = Ryxz(out['rootPitch'][i], out['rootYaw'][i], out['rootRoll'][i])
        dd = hh - Ra @ hh
        out['rootX'][i] += dd[0]; out['rootZ'][i] += dd[2]; out['rootY'][i] += dd[1]
    prev = {'left': np.array([0.0, 0.2, 0.0, 0.3]), 'right': np.array([0.0, 0.2, 0.0, 0.3])}
    prevL = {'left': np.array([0, 0, 0.3]), 'right': np.array([0, 0, 0.3])}
    prevF = {'left': np.zeros(2), 'right': np.zeros(2)}
    err = {'arm': [], 'leg': []}
    Wh_m, Wc_m = Wh.as_matrix(), Wc.as_matrix()
    Wfoot = {s: Wl[I[s.capitalize() + 'Foot']].as_matrix() for s in ('left', 'right')}
    for i in [0, 0] + list(range(T)):                      # frame 0 is solved three times so its warm start is settled (no twitch at the clip start)
        ch = {n: out[n][i] for n in out}
        Rtor = torso_R(ch)
        for side in ('left', 'right'):
            nm = side.capitalize()
            sh_rig = arm_chain(ch, side)['shoulder']
            Sj, Ej, Hj = Pw[i, I[nm + 'Arm']], Pw[i, I[nm + 'ForeArm']], Pw[i, I[nm + 'Hand']]
            Rc = Wc_m[i]
            e_loc = Rc.T @ (Ej - Sj) * kA; w_loc = Rc.T @ (Hj - Sj) * kA
            tgt = np.concatenate([sh_rig + Rtor @ e_loc, sh_rig + Rtor @ w_loc])
            seeds = [prev[side], np.array([0.0, 0.2, 0.0, 0.3]), np.array([0.8, 0.4, 0.0, 1.0]), np.array([0.2, 1.2, 0.0, 0.3])]
            best = None
            for kk, x0 in enumerate(seeds):
                x, e = arm6(ch, side, tgt, x0, prev[side])
                sc = e + (0 if kk == 0 else ARM_OPTS['branch_penalty'])
                if best is None or sc < best[0]:
                    best = (sc, x, e)
                if kk == 0 and e < ARM_OPTS['branch_stay']:
                    break
            x = best[1]; prev[side] = x; err['arm'].append(best[2])
            for n_, v in zip(('ArmForward', 'ArmSpread', 'ArmTwist', 'ElbowBend'), x):
                out[side + n_][i] = v
            hipS = Pw[i, I[nm + 'Leg']]; foot = Pw[i, I[nm + 'Foot']]
            va = Wh_m[i].T @ (foot - hipS) * kL
            tgt_a = HIP[side] + va
            xl, el = solve_leg(side, tgt_a, prevL[side]); prevL[side] = xl; err['leg'].append(el)
            out[side + 'LegSwing'][i], out[side + 'LegSpread'][i], out[side + 'KneeBend'][i] = xl
            Rf = Wh_m[i].T @ Wfoot[side][i]; s = SGN[side]
            Rk = Rxyz(-xl[0], 0, s * xl[1]) @ Rx(xl[2])

            def res(p):
                Rr = Rk @ Rxyz(p[0], s * p[1], 0)
                return np.concatenate([Rr[:, 2] - Rf[:, 2], Rr[:, 1] - Rf[:, 1]])
            p = prevF[side].copy()
            for _ in range(8):
                r_ = res(p); Jf = np.empty((6, 2))
                for j in range(2):
                    pp = p.copy(); pp[j] += 1e-4; Jf[:, j] = (res(pp) - r_) / 1e-4
                dp = np.linalg.solve(Jf.T @ Jf + 1e-4 * np.eye(2), -Jf.T @ r_)
                p = np.clip(p + np.clip(dp, -0.3, 0.3), [-0.8, -1.0], [1.5, 1.0])
                if np.abs(dp).max() < 1e-5:
                    break
            prevF[side] = p
            out[side + 'FootPitch'][i], out[side + 'FootYaw'][i] = p
    print('arm IK error  mean %.3f max %.3f m;  leg  mean %.4f max %.4f m' % (np.mean(err['arm']), np.max(err['arm']), np.mean(err['leg']), np.max(err['leg'])))
    return out, dict(kL=float(kL), kA=float(kA), hipHeight=float(hipH), armIKmean=float(np.mean(err['arm'])), armIKmax=float(np.max(err['arm'])),
                     legIKmean=float(np.mean(err['leg'])), legIKmax=float(np.max(err['leg'])))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--project', required=True)
    a = ap.parse_args()
    P = C.project_paths(a.project)
    beats = C.load_beats(a.project)
    T, q, r, runs = assemble(beats, P)
    fps = float(beats.get('fps', 60))
    S.save_kimodo_clip(P['npz'] / 'base-60fps.npz', q, r, fps=fps)
    (P['npz'] / 'base-sources.json').write_text(json.dumps(dict(timeline=runs, crossfade=beats.get('crossfade', 0.14)), indent=1))
    ARM_OPTS.update(beats.get('retarget', {}))
    out, sc = retarget(q, r, beats.get('root_xz', 'keep'))
    sc['armOptions'] = dict(ARM_OPTS)
    out['ground'] = np.ones(len(T))
    np.savez(P['base'], fps=fps, **out)
    (P['npz'] / 'base-scales.json').write_text(json.dumps(sc))
    print('RETARGET_DONE', len(out), 'channels,', len(T), 'samples @', fps, 'fps')


if __name__ == '__main__':
    main()
