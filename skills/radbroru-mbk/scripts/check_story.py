"""Stage 7: the guard. PASS / FAIL report for a Radbro story.json (generalised from the r9 guard of a hand-keyed 20 s story; same limits by default).

  python -B scripts/mbk.py check --project <workdir> [--draft]      reads <workdir>/story.json (the file `story` just wrote)
  check_story.py --story <path> [--fast t0,t1 ...] [--draft]        any story, e.g. a hand-made one
Exit code 0 = PASS (WARN lines never fail), 1 = FAIL. Every sample is checked (not every other one).
  1 format        the player needs fps, duration, samples (= duration*fps+1), channels (each `samples` long) and cues.expression: FAIL if missing;
                  version / units / axes / anchors / sources / title: WARN. All 38 core channels + ground must be present [FAIL]. Prop / scene channels
                  (floatCan*, canTilt*, legIK ...) are ignored, never judged.
  2 faces         every cues.expression name is one of the 14 tiles of the player (an unknown name THROWS in the scene) [FAIL]
  3 finite        no NaN / inf [FAIL]
  4 limits        every angle inside the joint limits of mbk_rig.LIMITS (derived from the two real stories + margin) [FAIL]
  5 pops          a 30 fps frame step > 0.45 rad (positions x4) outside declared fast windows [FAIL]; a ONE-SAMPLE spike (> 0.05 rad and > 5x both
                  neighbouring steps: a branch flip, a hard splice, a fade-less IK edge) [FAIL]; acceleration spikes [WARN]
                  declare real snaps in cues.beats.fast = [[t0, t1]] (or --fast t0,t1)
  6 seams         at every cues.actions boundary (+-3 frames) no channel steps > 0.30 per frame and no velocity change > 0.15 [FAIL]
  7 loop          loops=true: last sample == first and the step into the loop is no bigger than 2.5x its neighbours [FAIL]
  8 ground        with the player's ground adjust the lowest sole / toe / heel never goes more than 1 cm below the pad (y = 0) [FAIL]
                  (the player blends `ground` and `rootY` separately: if `ground` fades faster than `rootY` rises, the feet sink: a real example is in pitfalls.md)
  9 foot slide    a planted sole (< 2.5 cm above the pad, ground = 1, not inside a cues.steps window or a cues.beats.slide window) drifts <= 1 cm per stretch [FAIL]
 10 hands         grip / finger tip / knuckle inside the torso capsule by more than 1 cm [FAIL]
 11 licence       a story that contains MotionBricks locomotion output (evaluation-only sample data) [WARN]
--draft keeps the old, looser numbers (foot slide FAIL > 5 cm, hands FAIL > 4 cm, pops only if isolated or > 1.0 rad) for work in progress.
Distances = rig metres x stage scale (stage.scale in the story, default 0.95).
"""
from __future__ import annotations
import argparse, json, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np
from mbk_rig import *

POP, HARD_POP, SPIKE, SPIKE_RATIO, ACC_WARN, LOOP_K = 0.45, 1.0, 0.05, 5.0, 0.6, 2.5
SEAM_STEP, SEAM_ACC = 0.30, 0.15
PEN_FAIL, CONTACT_H = 0.010, 0.025
SLIDE_FAIL, HANDS_FAIL = 0.010, 0.010
DRAFT_SLIDE_FAIL, DRAFT_HANDS_FAIL = 0.050, 0.040
SLIDE_WARN = 0.005
POS = ('rootX', 'rootY', 'rootZ', 'leftShrug', 'rightShrug', 'leftHunch', 'rightHunch', 'bodyBob')
JUDGED = set(ALL_CHANNELS + ['pelvisRoll', 'bodyBob'])          # prop / scene channels (floatCan*, canTilt*, legIK) are never judged
PLAYER_KEYS = ['fps', 'duration', 'samples', 'channels', 'cues']
WARN_KEYS = ['title', 'version', 'loops', 'mapping', 'units', 'axes', 'anchors', 'sources']
RES = []


def res(level, name, msg):
    RES.append((level, name, msg))
    print('%-5s %-16s %s' % (level, name, msg))


def in_windows(t, wins, pad=1 / 30):
    return any(a - pad <= t <= b + pad for a, b in wins)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--project')
    ap.add_argument('--story')
    ap.add_argument('--fast', action='append', default=[], help='t0,t1 window where fast moves are allowed (repeatable)')
    ap.add_argument('--scale', type=float)
    ap.add_argument('--draft', action='store_true')
    a = ap.parse_args()
    if a.story:
        path = Path(a.story)
    else:
        import mbk_config as C
        if not a.project:
            raise SystemExit('[check] --project or --story needed')
        path = C.project_paths(a.project)['story']
    if not path.exists():
        raise SystemExit(f'[check] {path} does not exist: run the story stage first')
    doc = json.loads(path.read_text(encoding='utf-8'))
    print(f'GUARD for {path}  ({"DRAFT thresholds" if a.draft else "strict thresholds"}; modified {Path(path).stat().st_mtime:.0f})')
    # ---- 1 format
    miss = [k for k in PLAYER_KEYS if k not in doc]
    ch0 = doc.get('channels', {}) if isinstance(doc.get('channels'), dict) else {}
    fps, dur, N = doc.get('fps'), doc.get('duration'), doc.get('samples')
    missc = [n for n in ALL_CHANNELS + ['ground'] if n not in ch0]
    judged_len = [n for n, v in ch0.items() if (n in JUDGED or n == 'ground') and len(v) != N]
    expr = doc.get('cues', {}).get('expression', []) if isinstance(doc.get('cues'), dict) else []
    expr_ok = bool(expr) and all(isinstance(e, list) and len(e) == 2 and isinstance(e[0], (int, float)) and isinstance(e[1], str) for e in expr) and [e[0] for e in expr] == sorted(e[0] for e in expr)
    num_ok = isinstance(fps, (int, float)) and isinstance(dur, (int, float)) and isinstance(N, int) and N == round(dur * fps) + 1
    fmt_ok = not miss and not missc and not judged_len and num_ok and expr_ok
    res('PASS' if fmt_ok else 'FAIL', '1 format', f'player keys missing {miss or "none"}; core channels missing {missc or "none"}; wrong-length channels {judged_len[:5] or "none"}; samples {N} vs duration*fps+1 = {round(dur * fps) + 1 if num_ok or (dur and fps) else "?"}; cues.expression valid: {expr_ok}')
    wk = [k for k in WARN_KEYS if k not in doc]
    if wk:
        res('WARN', '1b format extras', f'optional keys missing (the player does not need them): {wk}')
    extra = sorted(n for n in ch0 if n not in JUDGED and n != 'ground')
    if extra:
        print(f'      (scene / prop channels ignored by the guard: {extra})')
    if not fmt_ok:
        print('GUARD: FAIL (format broken, other checks skipped)')
        sys.exit(1)
    ch = {n: np.array(v, float) for n, v in ch0.items() if n in JUDGED or n == 'ground'}
    legik = np.array(ch0['legIK'], float) if 'legIK' in ch0 else None
    T = np.arange(N) / fps
    k = max(1, int(round(fps / 30)))                       # samples per 30 fps frame
    scale = a.scale or (float(doc['stage']['scale']) if isinstance(doc.get('stage'), dict) and 'scale' in doc['stage'] else 0.95)
    beats = doc['cues'].get('beats', {}) if isinstance(doc['cues'].get('beats', {}), dict) else {}
    fast = [tuple(float(x) for x in f.split(',')) for f in a.fast] + [tuple(x) for x in beats.get('fast', [])]
    # ---- 2 faces
    bad_f = sorted({e[1] for e in expr if e[1] not in FACE_NAMES})
    res('PASS' if not bad_f else 'FAIL', '2 faces', f'expression names not in the player\'s 14 tiles (the scene THROWS on them): {bad_f or "none"}')
    # ---- 3 finite
    nan = [n for n, v in ch.items() if not np.all(np.isfinite(v))]
    res('PASS' if not nan else 'FAIL', '3 finite', f'channels with NaN/inf: {nan or "none"}')
    if nan:
        print('GUARD: FAIL')
        sys.exit(1)
    # ---- 4 limits
    over = []
    for n, v in ch.items():
        lim = limit_for(n)
        if lim and (v.min() < lim[0] - 1e-3 or v.max() > lim[1] + 1e-3):
            over.append((n, round(float(v.min()), 3), round(float(v.max()), 3), lim))
    res('PASS' if not over else 'FAIL', '4 limits', f'channels outside their joint limits: {over[:6] or "none"}')
    # ---- 5 pops (every sample)
    pops, spikes, accs = [], [], []
    for n, v in ch.items():
        if n in ('ground',):
            continue
        sc = 4.0 if n in POS else 1.0
        x = v * sc
        d1 = np.abs(np.diff(x))                                     # step per sample
        fr = np.abs(x[k:] - x[:-k])                                 # step over one 30 fps frame, starting at EVERY sample
        for i in np.where(fr > POP)[0]:
            t = T[i + k]
            if in_windows(t, fast):
                continue
            pops.append((n, round(float(t), 3), round(float(fr[i] / sc), 3)))
        for i in range(1, len(d1) - 1):
            far = max(d1[i - 2] if i >= 2 else 0.0, d1[i + 2] if i + 2 < len(d1) else 0.0)            # a frame-locked shake (one value per 30 fps frame) steps every OTHER sample: not a spike
            if d1[i] > SPIKE and d1[i] > SPIKE_RATIO * max(d1[i - 1], d1[i + 1], 1e-9) and far < 0.4 * d1[i] and not in_windows(T[i + 1], fast):
                spikes.append((n, round(float(T[i + 1]), 3), round(float(d1[i] / sc), 3)))
        acc = np.abs(np.diff(x[::k], 2))
        for i in np.where(acc > ACC_WARN)[0]:
            if not in_windows(T[::k][i + 1], fast):
                accs.append((n, round(float(T[::k][i + 1]), 2), round(float(acc[i]), 3)))
    pops = sorted(set(pops), key=lambda p: (p[0], p[1]))
    firsts = {}
    for p in pops:
        firsts.setdefault(p[0], p)                                  # one line per channel (the first hit)
    if a.draft:
        isolated = [p for p in pops if p[2] > HARD_POP]
        res('PASS' if not isolated and not spikes else 'FAIL', '5a pops', f'DRAFT: only isolated spikes / steps > {HARD_POP} rad count: {isolated[:6] + spikes[:6] or "none"}; {len(pops)} fast frames not counted')
    else:
        res('PASS' if not firsts and not spikes else 'FAIL', '5a pops', f'{len(pops)} 30 fps frame steps > {POP} rad outside fast windows ({len(firsts)} channels, first: {list(firsts.values())[:6] or "none"}); '
            f'one-sample spikes: {spikes[:6] or "none"}')
    res('PASS' if not accs else 'WARN', '5b acceleration', f'{len(accs)} frame-to-frame velocity changes > {ACC_WARN}: {accs[:4] or "none"}')
    # ---- 6 seams
    acts = doc['cues'].get('actions', [])
    worst_step, worst_acc = (0.0, '', 0.0), (0.0, '', 0.0)
    for name, t0, *_ in acts:
        j = int(round(t0 * fps))
        lo, hi = max(0, j - 3 * k), min(N - 1, j + 3 * k)
        for n, v in ch.items():
            if n == 'ground':
                continue
            sc = 4.0 if n in POS else 1.0
            xs = (v[lo:hi + 1:k]) * sc
            if len(xs) < 3:
                continue
            ts = T[lo:hi + 1:k][1:]
            d = np.diff(xs)
            for q in range(len(d)):
                if not in_windows(ts[q], fast) and abs(d[q]) > worst_step[0]:
                    worst_step = (abs(d[q]), n, float(t0))
            dd = np.diff(d)
            for q in range(len(dd)):
                if not in_windows(ts[q + 1], fast) and abs(dd[q]) > worst_acc[0]:
                    worst_acc = (abs(dd[q]), n, float(t0))
    if acts:
        res('PASS' if worst_step[0] <= SEAM_STEP and worst_acc[0] <= SEAM_ACC else 'FAIL', '6 seams',
            f'{len(acts)} action boundaries: largest per-frame step {worst_step[0]:.3f} ({worst_step[1]} at the {worst_step[2]:.2f} s seam, limit {SEAM_STEP}), largest velocity change {worst_acc[0]:.3f} ({worst_acc[1]} at {worst_acc[2]:.2f} s, limit {SEAM_ACC})')
    else:
        res('WARN', '6 seams', 'cues.actions is empty: no action seams to check (list your actions in cues.actions)')
    # ---- 7 loop
    if doc.get('loops'):
        worst = (0.0, '')
        same = all(abs(v[-1] - v[0]) < 1e-9 for n, v in ch.items() if n != 'ground')
        for n, v in ch.items():
            if n == 'ground':
                continue
            vf = v[::k]
            seam = abs(vf[0] - vf[-2]); nb = max(np.abs(np.diff(vf[-6:-1])).max(), np.abs(np.diff(vf[:5])).max(), 1e-4)
            if seam / nb > worst[0] and seam > 0.004:
                worst = (seam / nb, n)
        res('PASS' if same and worst[0] <= LOOP_K else 'FAIL', '7 loop', f'last sample == first: {same}; worst seam/neighbour ratio {worst[0]:.2f} ({worst[1] or "-"}), limit {LOOP_K}')
    else:
        res('PASS', '7 loop', 'loops=false: skipped')
    # ---- 8 ground, 9 foot slide, 10 hands (forward kinematics at EVERY sample)
    low = np.zeros(N); sole = {s: np.zeros((N, 3)) for s in ('left', 'right')}; soleH = {s: np.zeros(N) for s in ('left', 'right')}
    deep = np.zeros(N)
    gw = ch['ground']
    for i in range(N):
        c = frame_ch(ch, i)
        Ra, pa = actor_T(c)
        lo = 9.0; pts = {}
        for s in ('left', 'right'):
            L = leg_chain(c, s)
            for kk in ('sole', 'toe', 'heel'):
                lo = min(lo, (Ra @ L[kk] + pa)[1])
            pts[s] = Ra @ L['sole'] + pa
        dy = (FEET_Y - lo) * gw[i]
        low[i] = lo + dy
        for s in ('left', 'right'):
            sole[s][i] = pts[s] + np.array([0, dy, 0]); soleH[s][i] = pts[s][1] + dy
        pa_, pb_ = to_group(c, np.array([0, 0.87, 0])), to_group(c, TORSO + torso_R(c) @ np.array([0, 0.40, 0.0]))
        ab = pb_ - pa_
        dd = 9.0
        for s in ('left', 'right'):
            A = arm_chain(c, s)
            for kk in ('grip', 'tip', 'knuckle'):
                p = to_group(c, A[kk]); u = np.clip(np.dot(p - pa_, ab) / np.dot(ab, ab), 0, 1)
                dd = min(dd, np.linalg.norm(p - (pa_ + u * ab)) - 0.13)
        deep[i] = dd
    pen = (-low).max() * scale
    ip = int(np.argmax(-low))
    res('PASS' if pen <= PEN_FAIL else 'FAIL', '8 ground', f'deepest sole / toe / heel below the pad: {max(pen, 0):.3f} m at {T[ip]:.2f} s (after the player\'s ground adjust; limit {PEN_FAIL} m)')
    steps = doc['cues'].get('steps', {}) if isinstance(doc['cues'].get('steps', {}), dict) else {}
    slide_w = [tuple(x) for x in beats.get('slide', [])]
    slide_fail = DRAFT_SLIDE_FAIL if a.draft else SLIDE_FAIL
    worst = (0.0, '', 0.0, 0.0)
    stretches = 0
    for s in ('left', 'right'):
        moving = np.zeros(N, bool)
        for e in steps.get(s, []):
            moving |= (T >= e[0] - 1 / fps) & (T <= e[1] + 1 / fps)
        for w0, w1 in slide_w:
            moving |= (T >= w0) & (T <= w1)
        planted = (soleH[s] * scale < CONTACT_H) & (gw > 0.999) & ~moving
        if legik is not None:
            planted &= legik > 0.999
        idx = np.where(planted)[0]
        if not len(idx):
            continue
        for seg in np.split(idx, np.where(np.diff(idx) > 1)[0] + 1):
            if len(seg) < 3:
                continue
            stretches += 1
            p = sole[s][seg][:, [0, 2]] * scale
            dmax = float(np.linalg.norm(p - p[0], axis=1).max())
            if dmax > worst[0]:
                worst = (dmax, s, T[seg[0]], T[seg[-1]])
    lvl = 'FAIL' if worst[0] > slide_fail else 'WARN' if worst[0] > SLIDE_WARN else 'PASS'
    res(lvl, '9 foot slide', f'{stretches} planted stretches; worst drift {worst[0] * 100:.1f} cm ({worst[1] or "-"} foot, {worst[2]:.2f} - {worst[3]:.2f} s); fail > {slide_fail * 100:.0f} cm. '
        'Planted = sole low, ground=1, outside cues.steps / cues.beats.slide. Fix with plant() in author.py, or declare the slide.')
    hands_fail = DRAFT_HANDS_FAIL if a.draft else HANDS_FAIL
    dmax = -deep.min() * scale
    ih = int(np.argmin(deep))
    res('PASS' if dmax <= hands_fail else 'FAIL', '10 hands vs body', f'deepest grip / finger tip / knuckle inside the torso capsule: {max(dmax, 0):.3f} m at {T[ih]:.2f} s (fail > {hands_fail} m)')
    ev = doc.get('sources', {}).get('evaluation_only') if isinstance(doc.get('sources'), dict) else None
    if ev:
        res('WARN', '11 licence', f"contains evaluation-only motion {ev.get('clips')}: {ev.get('licence')}")
    bad = [r for r in RES if r[0] == 'FAIL']
    warn = [r for r in RES if r[0] == 'WARN']
    print(f'GUARD: {"FAIL" if bad else "PASS"}  ({len(bad)} fail, {len(warn)} warn)')
    if a.project:
        import mbk_config as C
        P = C.project_paths(a.project)
        P['logs'].mkdir(parents=True, exist_ok=True)
        (P['logs'] / 'guard.json').write_text(json.dumps([dict(level=l, check=n, msg=m) for l, n, m in RES], indent=1))
    sys.exit(1 if bad else 0)


if __name__ == '__main__':
    main()
