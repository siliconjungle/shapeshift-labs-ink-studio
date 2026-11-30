"""AUTHOR TEMPLATE: hand keys + hand IK + planted feet, one @action block per action.  COPY this file to <workdir>/author.py and edit the blocks.

  python -B scripts/mbk.py author --project <workdir>     ->  npz/channels.final.npz (+ npz/author-actions.json, <workdir>/ACTIONS.md)

Reads npz/channels.blend.npz (or channels.base.npz), then, in time order:
  @action blocks   each owns [t0, t1] and says in plain words what it does and where its motion comes from. Inside a block:
      key('headYaw', (1.0, 0.3), (1.6, 0.1, 'e'))     hand keys: (t, value[, mode]) rows, blended over the whole block with feathered edges.
                                                      If your first / last key is inside the block, the pose at the block edge is taken from the track as it is,
                                                      so neighbouring blocks meet at the same pose (hand-off) and nothing pops at the seam.
      hand('right', 'grip', [(t, x, y, z), ...], (t0, t1, t2, t3))   the hand follows a path by arm IK on the real rig FK. Points are START-FRAME
                                                      (x his left, y up, z forward, rig metres) by default and are converted into the moving actor frame
                                                      every frame, so the hand lands on the point however he is turned. frame='body' = relative to his body.
      plant('left', t0, t1)                           FOOT LOCK: the sole stays where it was at t0 until t1 (leg IK, no foot slide), faded in and out over 0.12 s
  The guard (check_story.py) tests the seams between the blocks (cues.actions), the loop closure, pops and foot slide.
Everything is deterministic. The same maths as blend.py (the beats.json "keys" / "ik" layers): use beats.json for a handful of keys, this file when an
action needs real choreography.
"""
from __future__ import annotations
import json, os, sys
from pathlib import Path
import numpy as np
sys.path.insert(0, str(Path(__file__).resolve().parent))      # (when copied to <workdir>/author.py the skill's scripts folder is already on PYTHONPATH)
import mbk_config as C
from mbk_rig import *

PROJECT = Path(os.environ.get('MBK_PROJECT', Path(__file__).resolve().parent))
P = C.project_paths(PROJECT)
z = np.load(P['blend'] if P['blend'].exists() else P['base'])
FPS = float(z['fps'])
CH = {k: z[k].copy() for k in z.files if k != 'fps'}
N = len(next(iter(CH.values())))
T = np.arange(N) / FPS
FADE = 0.12                                                   # seconds: feet lock / hand IK fade in and out
ACTIONS, HANDS, PLANTS = [], [], []
_cur = [None]


def action(name, t0, t1, source, what):
    """register an action block (decorator). The function body calls key / hand / plant."""
    def deco(fn):
        ACTIONS.append(dict(name=name, t0=t0, t1=t1, source=source, what=what, fn=fn)); return fn
    return deco


def key(channel, *rows):
    """hand keys inside the current action, blended in over the action's window (feathered 0.15 s at both edges)"""
    a = _cur[0]
    check_channel_names([channel], 'key')
    for r in rows:
        assert a['t0'] - 1e-9 <= r[0] <= a['t1'] + 1e-9, (a['name'], channel, r[0])
    rows = list(rows)
    i0, i1 = int(round(a['t0'] * FPS)), min(N - 1, int(round(a['t1'] * FPS)))
    if rows[0][0] > a['t0'] + 1e-9:
        rows.insert(0, (a['t0'], CH[channel][i0]))             # start from the pose the track really has at the block edge
    if rows[-1][0] < a['t1'] - 1e-9:
        rows.append((a['t1'], CH[channel][i1], 'e'))
    c = Curve(rows)
    w = np.clip(np.minimum((T - a['t0']) / 0.15, (a['t1'] - T) / 0.15), 0, 1)
    w = w * w * (3 - 2 * w) * ((T >= a['t0']) & (T <= a['t1']))
    CH[channel] = CH[channel] * (1 - w) + c(T) * w


def hand(side, point, path, win, frame='start'):
    HANDS.append(dict(side=side, point=point, path=path, win=win, frame=frame, action=_cur[0]['name']))


def plant(side, t0, t1):
    PLANTS.append(dict(side=side, t0=t0, t1=t1, action=_cur[0]['name']))


# ===================================================================================================
# YOUR ACTIONS (example: replace). Times in story seconds; the beats.json timeline decides which generated motion plays when.
@action('settle', 0.0, 2.0, 'Kimodo / MotionBricks base track + feet planted', 'stands with both feet planted (no slide); the head tilts a little')
def settle():
    plant('left', 0.0, 2.0); plant('right', 0.0, 2.0)
    key('headRoll', (1.0, 0.05, 'e'))


# ===================================================================================================
def solve_hands():
    for h in HANDS:
        side = h['side']; alpha = 1.0 if h['point'] == 'tip' else 0.0
        w = window(T, *h['win'])
        pts = np.array([p[1:4] for p in h['path']]); ts = [p[0] for p in h['path']]
        tgt = np.stack([Curve([(ts[i], pts[i, c]) for i in range(len(ts))])(T) for c in range(3)], 1)
        prev = np.array([CH[side + n][0] for n in ('ArmForward', 'ArmSpread', 'ArmTwist', 'ElbowBend')])
        for i in range(N):
            if w[i] < 1e-3:
                continue
            ch = frame_ch(CH, i)
            t_ = start_to_actor(ch, tgt[i]) if h['frame'] == 'start' else tgt[i]
            sh = arm_chain(ch, side)['shoulder']; v = t_ - sh; d = np.linalg.norm(v)
            if d > REACH:
                t_ = sh + v * (REACH / d)
            free = np.array([CH[side + n][i] for n in ('ArmForward', 'ArmSpread', 'ArmTwist', 'ElbowBend')])
            x, e = solve_arm(ch, side, t_, 'grip', prev, free, lam=0.00003, alpha=alpha); prev = x
            m = w[i] * w[i] * (3 - 2 * w[i])
            for n_, val in zip(('ArmForward', 'ArmSpread', 'ArmTwist', 'ElbowBend'), x):
                CH[side + n_][i] = CH[side + n_][i] * (1 - m) + val * m


def solve_plants():
    """foot lock: the ankle stays at its start-frame position at t0 while the leg IK follows the moving hips; the lock fades in and out over FADE seconds
    (a hard start / stop made a one-sample leg jump in the first version)"""
    base = {n: v.copy() for n, v in CH.items()}
    for pl in PLANTS:
        side, s = pl['side'], SGN[pl['side']]
        i0 = int(round(pl['t0'] * FPS)); i1 = min(N - 1, int(round(pl['t1'] * FPS)))
        c0 = frame_ch(base, i0)
        world0 = actor_to_start(c0, leg_chain(c0, side)['ankle'])             # start-frame ankle position (after the ground re-plant)
        Ra0, _ = actor_T(c0); L0 = leg_chain(c0, side)
        fw = Ra0 @ L0['Ra'] @ np.array([0, 0, 1]); yaw0 = np.arctan2(fw[0], fw[2])
        w = smooth(pl['t0'], pl['t0'] + FADE, T) * (1 - smooth(pl['t1'] - FADE, pl['t1'], T))
        prev = np.array([base[side + 'LegSwing'][i0], base[side + 'LegSpread'][i0], base[side + 'KneeBend'][i0]]); pf = np.array([base[side + 'FootPitch'][i0], base[side + 'FootYaw'][i0]])
        for i in range(i0, i1 + 1):
            if w[i] < 1e-4:
                continue
            ch = frame_ch(CH, i); Ra, pa = actor_T(ch)
            tgt = start_to_actor(ch, world0)
            x, err = solve_leg(side, tgt, prev); prev = x
            Rk = Rxyz(-x[0], 0, s * x[1]) @ Rx(x[2])
            pf = solve_foot(side, lambda p, y: Ra @ Rk @ Rxyz(p, s * y, 0), yaw0, pf)
            sol = dict(LegSwing=x[0], LegSpread=x[1], KneeBend=x[2], FootPitch=pf[0], FootYaw=pf[1])
            for n_, v in sol.items():
                CH[side + n_][i] = base[side + n_][i] * (1 - w[i]) + v * w[i]


def main():
    for a in ACTIONS:
        _cur[0] = a; a['fn']()
    solve_plants(); solve_hands()                      # feet first: the hands' start-frame targets depend on the ground re-plant, which depends on the legs
    clip_limits(CH)
    if json.loads(P['beats'].read_text()).get('loops'):
        for n in CH:
            CH[n][-1] = CH[n][0]
    bad = [n for n, v in CH.items() if not np.all(np.isfinite(v))]
    if bad:
        raise SystemExit(f'[author] NaN / inf in {bad}: refusing to write')
    np.savez(P['final'], fps=FPS, **CH)
    (P['npz'] / 'author-actions.json').write_text(json.dumps([[a['name'], a['t0'], a['t1']] for a in ACTIONS]))
    lines = ['# Actions', '', '| # | action | window (s) | what he does | where the motion comes from |', '|---|---|---|---|---|']
    for j, a in enumerate(ACTIONS):
        lines.append(f"| {j + 1} | {a['name']} | {a['t0']:.2f} - {a['t1']:.2f} | {a['what']} | {a['source']} |")
    (P['root'] / 'ACTIONS.md').write_text('\n'.join(lines) + '\n', encoding='utf-8')
    print('AUTHOR_DONE', len(ACTIONS), 'actions,', len(HANDS), 'hand paths,', len(PLANTS), 'planted feet')


if __name__ == '__main__':
    main()
