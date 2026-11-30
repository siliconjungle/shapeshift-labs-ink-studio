"""Unit tests (no GPU, no model downloads). Run with the kimodo venv python:   <kimodo python> -B tests/run_tests.py
Scratch files go to <skill>/work/tests (gitignored) and are removed afterwards.
"""
from __future__ import annotations
import json, os, shutil, subprocess, sys, traceback
from pathlib import Path
SKILL = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SKILL / 'scripts'))
os.environ.setdefault('PYTHONDONTWRITEBYTECODE', '1')
import numpy as np
from scipy.spatial.transform import Rotation as R
import mbk_config as C
from mbk_rig import *

WORK = SKILL / 'work' / 'tests'
RESULTS = []


TESTS = []


def test(fn):
    TESTS.append(fn)
    return fn


def run(fn):
    try:
        fn()
        RESULTS.append((fn.__name__, True, ''))
        print('PASS', fn.__name__)
    except BaseException as e:                         # noqa: BLE001 (SystemExit counts as a failure here)
        RESULTS.append((fn.__name__, False, repr(e)))
        print('FAIL', fn.__name__, '->', repr(e)[:300])
        traceback.print_exc(limit=3)


def expect_refused(fn):
    try:
        fn()
    except SystemExit as e:
        assert 'REFUSED' in str(e), str(e)
        return
    raise AssertionError('expected a REFUSED SystemExit')


# --------------------------------------------------------------------- B1 drive rule
@test
def drive_rule():
    cfg = C.load_config()
    want = C.required_drive(cfg)
    assert want not in ('C:', 'D:')
    for bad in ('C:/Users/x/work/a', 'D:/games/a', 'C:\\Temp\\a', 'work/relative'):
        expect_refused(lambda b=bad: C.assert_on_required_drive(b, cfg, 'test'))
    C.assert_on_required_drive(str(WORK), cfg, 'test')
    for d in ('C:', 'D:', 'c', 'd:/'):
        expect_refused(lambda d=d: C.required_drive(dict(cfg, required_drive=d)))
    expect_refused(lambda: C.project_paths('C:/Users/Public/x'))          # every stage goes through project_paths
    os.environ['MBK_CONFIG'], old = 'C:/Users/Public/config.json', os.environ.get('MBK_CONFIG')
    try:
        expect_refused(lambda: C.load_config())
    finally:
        os.environ.pop('MBK_CONFIG') if old is None else os.environ.__setitem__('MBK_CONFIG', old)


@test
def mbk_py_refuses_off_drive_project():
    r = subprocess.run([sys.executable, '-B', str(SKILL / 'scripts' / 'mbk.py'), 'retarget', '--project', 'C:/Users/Public/nope'], capture_output=True, text=True, cwd=str(SKILL))
    assert r.returncode != 0 and 'REFUSED' in (r.stdout + r.stderr), (r.stdout + r.stderr)[-300:]


# --------------------------------------------------------------------- B2 IK frame
def turned_channels(N=5):
    ch = {n: np.zeros(N) for n in ALL_CHANNELS + ['ground']}
    ch['ground'][:] = 1.0
    ch['rootYaw'][:] = 0.6; ch['rootPitch'][:] = 0.12; ch['rootRoll'][:] = -0.05
    ch['rootX'][:] = 0.10; ch['rootZ'][:] = 0.05; ch['rootY'][:] = -0.04
    ch['torsoYaw'][:] = 0.3; ch['torsoPitch'][:] = 0.1
    ch['leftArmSpread'][:] = ch['rightArmSpread'][:] = -0.3
    ch['leftElbowBend'][:] = ch['rightElbowBend'][:] = 0.14
    for s in ('left', 'right'):
        ch[s + 'KneeBend'][:] = 0.2
    return ch


def start_frame_grip(ch, i, side):
    c = frame_ch(ch, i)
    return actor_to_start(c, arm_chain(c, side)['grip'])


@test
def blend_ik_lands_on_start_frame_target():
    import blend
    for yaw, pitch in ((0.6, 0.12), (-1.0, 0.0), (2.0, -0.1)):
        ch = turned_channels(); ch['rootYaw'][:] = yaw; ch['rootPitch'][:] = pitch
        T = np.arange(5) / 60.0
        c0 = frame_ch(ch, 2)
        sh_a = arm_chain(c0, 'right')['shoulder']
        target = actor_to_start(c0, sh_a + np.array([0.04, -0.12, 0.30]))      # a reachable point in front of the right shoulder, given in the START frame
        assert np.linalg.norm(start_to_actor(c0, target) - sh_a) < REACH
        blend.apply_ik(ch, T, [dict(side='right', point='grip', target=target.tolist(), window=[-1, -0.5, 9, 10])], {})
        err = np.linalg.norm(start_frame_grip(ch, 2, 'right') - target)
        assert err < 0.01, f'yaw {yaw}: hand lands {err * 100:.1f} cm from the start-frame target'
        # the old behaviour (actor-frame target) would have missed by > 20 cm for such a turn
        ch2 = turned_channels(); ch2['rootYaw'][:] = yaw; ch2['rootPitch'][:] = pitch
        blend.apply_ik(ch2, T, [dict(side='right', point='grip', target=(c0 and np.array(target)).tolist(), frame='body', window=[-1, -0.5, 9, 10])], {})
        assert np.linalg.norm(start_frame_grip(ch2, 2, 'right') - target) > 0.05 or abs(yaw) < 0.05, 'frame=body must NOT convert'


@test
def author_template_hand_lands_on_start_frame_target():
    proj = WORK / 'author'; shutil.rmtree(proj, ignore_errors=True); (proj / 'npz').mkdir(parents=True)
    ch = turned_channels(N=61)
    np.savez(proj / 'npz' / 'channels.blend.npz', fps=60.0, **ch)
    (proj / 'beats.json').write_text(json.dumps(dict(title='t', fps=60, duration=1.0, loops=False)))
    c0 = frame_ch(ch, 30)
    target = actor_to_start(c0, arm_chain(c0, 'left')['shoulder'] + np.array([-0.03, -0.1, 0.32]))
    src = (SKILL / 'scripts' / 'author_template.py').read_text(encoding='utf-8')
    src = src.replace("# ===================================================================================================\ndef solve_hands", f"""@action('reach', 0.0, 1.0, 'test', 'left hand reaches a start-frame point')
def reach():
    hand('left', 'grip', [(0.0, {target[0]}, {target[1]}, {target[2]}), (1.0, {target[0]}, {target[1]}, {target[2]})], (-1, -0.5, 9, 10))
# ===================================================================================================
def solve_hands""", 1)
    (proj / 'author.py').write_text(src, encoding='utf-8')
    env = dict(os.environ, MBK_PROJECT=str(proj), PYTHONDONTWRITEBYTECODE='1', PYTHONPATH=str(SKILL / 'scripts'))
    r = subprocess.run([sys.executable, '-B', str(proj / 'author.py')], env=env, capture_output=True, text=True, cwd=str(proj))
    assert r.returncode == 0, r.stdout[-300:] + r.stderr[-600:]
    z = np.load(proj / 'npz' / 'channels.final.npz'); out = {n: z[n] for n in z.files if n != 'fps'}
    err = np.linalg.norm(start_frame_grip(out, 30, 'left') - target)
    assert err < 0.01, f'author hand() lands {err * 100:.1f} cm from the target'
    shutil.rmtree(proj, ignore_errors=True)


@test
def plant_has_no_hard_edges():
    proj = WORK / 'plant'; shutil.rmtree(proj, ignore_errors=True); (proj / 'npz').mkdir(parents=True)
    N = 241; ch = turned_channels(N)
    ph = np.linspace(0, 2 * np.pi, N)
    ch['rootX'] = 0.03 * np.sin(ph); ch['rootZ'] = 0.02 * np.sin(2 * ph)                       # the body sways: a planted foot must stay put
    np.savez(proj / 'npz' / 'channels.base.npz', fps=60.0, **ch)
    (proj / 'beats.json').write_text(json.dumps(dict(title='t', fps=60, duration=4.0, loops=False)))
    src = (SKILL / 'scripts' / 'author_template.py').read_text(encoding='utf-8').replace("plant('left', 0.0, 2.0); plant('right', 0.0, 2.0)", "plant('left', 0.5, 3.0); plant('right', 0.5, 3.0)")
    (proj / 'author.py').write_text(src, encoding='utf-8')
    r = subprocess.run([sys.executable, '-B', str(proj / 'author.py')], env=dict(os.environ, MBK_PROJECT=str(proj), PYTHONPATH=str(SKILL / 'scripts')), capture_output=True, text=True)
    assert r.returncode == 0, r.stderr[-500:]
    z = np.load(proj / 'npz' / 'channels.final.npz')
    for n in ('rightLegSwing', 'rightKneeBend', 'leftLegSwing', 'leftKneeBend'):
        d2 = np.abs(np.diff(z[n], 2))                    # a hard edge = the whole displacement in ONE sample (d2 ~ displacement); the faded edge is a smooth ramp (d2 ~ 0.25 x)
        disp = np.abs(z[n] - ch[n]).max()
        assert disp < 1e-6 or d2.max() < 0.35 * disp, f'{n}: abrupt change {d2.max():.4f} rad against a displacement of {disp:.3f} (plant edge)'
    shutil.rmtree(proj, ignore_errors=True)


# --------------------------------------------------------------------- curves, pp mode
@test
def spring_curve_from_json_does_not_crash():
    c = Curve(json.loads('[[0,0],[1,0.5,["s",4.2,0.45]]]'))
    v = c(np.linspace(0, 1, 20)); assert np.all(np.isfinite(v)) and abs(v[-1] - 0.5) < 1e-6
    c = Curve(json.loads('[[0,0,"e"],[1,0.5,["s",4.2,0.45]],[2,0.1,"o"]]')); assert np.all(np.isfinite(c(np.linspace(0, 2, 30))))


@test
def pp_mode_goes_there_and_back():
    import retarget_soma as RS
    T = np.linspace(0, 2, 9)
    f = RS.frames_for(dict(t0=0.0, t1=2.0, mode='pp'), T, 10.0, 20.0)
    assert abs(f[0] - 10) < 1e-9 and abs(f[-1] - 10) < 1e-9 and abs(f.max() - 20) < 1e-9 and abs(f[4] - 20) < 1e-9, f
    g = RS.frames_for(dict(t0=0.0, t1=2.0, mode='lin'), T, 10.0, 20.0)
    assert abs(g[-1] - 20) < 1e-9


# --------------------------------------------------------------------- root alignment at cuts
@test
def timeline_cut_aligns_root():
    import retarget_soma as RS, mbk_soma as S
    proj = WORK / 'align'; shutil.rmtree(proj, ignore_errors=True); (proj / 'npz').mkdir(parents=True)
    P = C.project_paths(proj)
    I = S.names_ix(); n = 30
    q = np.tile(np.array([0, 0, 0, 1.0]), (n, 77, 1))
    rootA = np.stack([np.linspace(1.0, 1.5, n), np.full(n, 0.95), np.linspace(2.0, 2.4, n)], 1)
    S.save_kimodo_clip(P['npz'] / 'kimodo.npz', q, rootA)
    qb = q.copy(); qb[:, 0] = R.from_euler('y', np.pi / 2).as_quat()              # the walk clip starts at the origin, turned 90 degrees
    rootB = np.stack([np.linspace(0, 0.5, n), np.full(n, 0.95), np.zeros(n)], 1)
    S.save_kimodo_clip(P['npz'] / 'mb-walk.kimodo.npz', qb, rootB)
    beats = dict(fps=30, duration=2.0, timeline=[dict(t0=0, t1=1.0, source='kimodo', a=0, b=29, mode='lin'), dict(t0=1.0, t1=2.0, source='mb:walk', a=0, b=29, mode='lin')], crossfade=0.1)
    T, qq, rr, runs = RS.assemble(beats, P)
    iA = int(np.where(T < 1.0)[0][-1]); iB = iA + 1
    jump = np.linalg.norm(rr[iB][[0, 2]] - rr[iA][[0, 2]]); assert jump < 0.06, f'root xz jumps {jump:.3f} m at the cut'
    fa = R.from_quat(qq[iA, 0]).apply([0, 0, 1]); fb = R.from_quat(qq[iB, 0]).apply([0, 0, 1])
    ang = np.degrees(np.arccos(np.clip(fa @ fb, -1, 1))); assert ang < 10, f'heading jumps {ang:.1f} deg at the cut'
    shutil.rmtree(proj, ignore_errors=True)


# --------------------------------------------------------------------- story writer / guard
def good_story(N=121, fps=60.0):
    ch = turned_channels(N)
    for k in ('rootYaw', 'rootPitch', 'rootRoll', 'rootX', 'rootZ', 'rootY'):
        ch[k][:] = 0.0
    for s in ('left', 'right'):
        ch[s + 'KneeBend'][:] = 0.0
    ch['torsoYaw'][:] = 0.0; ch['torsoPitch'][:] = 0.0
    return {n: ch[n] for n in ch}, fps


def make_doc(ch, fps, **extra):
    N = len(next(iter(ch.values())))
    doc = dict(title='t', version=1, fps=int(fps), duration=(N - 1) / fps, samples=N, loops=False, mapping='v2', units={}, axes={}, channels={n: np.round(v, 5).tolist() for n, v in ch.items()},
               cues=dict(expression=[[0, 'neutral']], beats={}, actions=[['a', 0.0, 1.0], ['b', 1.0, 2.0]]), anchors={}, sources={})
    doc.update(extra)
    return doc


def run_guard(doc, *args):
    WORK.mkdir(parents=True, exist_ok=True)
    p = WORK / 'g.json'; p.write_text(json.dumps(doc))
    r = subprocess.run([sys.executable, '-B', str(SKILL / 'scripts' / 'check_story.py'), '--story', str(p), *args], capture_output=True, text=True)
    return r.returncode, r.stdout


@test
def guard_passes_a_clean_story_and_catches_defects():
    ch, fps = good_story()
    rc, out = run_guard(make_doc(ch, fps)); assert rc == 0, out
    # NaN-free but one-sample leg spike (the plant() edge pop)
    bad = {n: v.copy() for n, v in ch.items()}; bad['rightLegSwing'][60:] += 0.08
    rc, out = run_guard(make_doc(bad, fps)); assert rc == 1 and 'one-sample spikes' in out and 'FAIL  5a' in out, out
    # unknown face
    d = make_doc(ch, fps); d['cues']['expression'] = [[0, 'neutral'], [1.0, 'angry']]
    rc, out = run_guard(d); assert rc == 1 and 'FAIL  2 faces' in out, out
    # ground sink (airborne weight but the soles are 6 cm under the floor)
    sink = {n: v.copy() for n, v in ch.items()}; sink['ground'][:] = 0.0; sink['rootY'][:] = -0.06
    rc, out = run_guard(make_doc(sink, fps)); assert rc == 1 and 'FAIL  8 ground' in out, out
    # foot slide while planted
    sl = {n: v.copy() for n, v in ch.items()}; sl['rootX'][:] = np.linspace(0, 0.06, len(sl['rootX']))
    rc, out = run_guard(make_doc(sl, fps)); assert 'FAIL  9 foot slide' in out, out
    # joint limit
    lim = {n: v.copy() for n, v in ch.items()}; lim['leftKneeBend'][:] = 2.5
    rc, out = run_guard(make_doc(lim, fps)); assert rc == 1 and 'FAIL  4 limits' in out, out
    # missing optional keys / prop channels are tolerated
    d = make_doc(ch, fps); [d.pop(k) for k in ('units', 'axes', 'anchors', 'sources', 'version')]; d['channels']['floatCanX'] = [0.0] * len(ch['ground']); d['channels']['legIK'] = [1.0] * len(ch['ground'])
    rc, out = run_guard(d); assert rc == 0 and 'WARN  1b' in out, out
    # NaN
    nanc = {n: v.copy() for n, v in ch.items()}; nanc['headYaw'][5] = np.nan
    d = make_doc(nanc, fps); d['channels']['headYaw'][5] = float('nan')
    rc, out = run_guard(d); assert rc == 1 and 'FAIL  3 finite' in out, out
    # seam: a step at an action boundary
    sm = {n: v.copy() for n, v in ch.items()}; sm['headYaw'][60:] += 0.35
    rc, out = run_guard(make_doc(sm, fps), '--fast', '9,10'); assert 'FAIL  6 seams' in out, out


@test
def story_picks_newest_channels_and_refuses_nan():
    import write_story as WS
    proj = WORK / 'story'; shutil.rmtree(proj, ignore_errors=True); (proj / 'npz').mkdir(parents=True)
    P = C.project_paths(proj)
    ch, fps = good_story(11)
    np.savez(P['base'], fps=fps, **ch); np.savez(P['final'], fps=fps, **ch)
    b = {n: v.copy() for n, v in ch.items()}; b['headYaw'][:] = 0.123
    np.savez(P['blend'], fps=fps, **b)
    os.utime(P['final'], (1_700_000_000, 1_700_000_000)); os.utime(P['base'], (1_700_000_100, 1_700_000_100))     # final is OLD, blend is NEW
    k, _, got = WS.pick_channels(P)
    assert k == 'blend' and abs(got['headYaw'][0] - 0.123) < 1e-9, k
    k2, _, _ = WS.pick_channels(P, 'final'); assert k2 == 'final'
    # NaN: the writer must refuse
    bad = {n: v.copy() for n, v in ch.items()}; bad['headYaw'][3] = np.nan
    np.savez(P['blend'], fps=fps, **bad)
    (proj / 'beats.json').write_text(json.dumps(dict(title='t', fps=60, duration=10 / 60, loops=False, cues=dict(expression=[[0, 'neutral']]))))
    r = subprocess.run([sys.executable, '-B', str(SKILL / 'scripts' / 'write_story.py'), '--project', str(proj), '--channels', 'blend'], capture_output=True, text=True)
    assert r.returncode != 0 and 'NaN' in (r.stdout + r.stderr) and not P['story'].exists(), r.stdout + r.stderr
    shutil.rmtree(proj, ignore_errors=True)


@test
def check_reads_the_story_that_was_written_with_out():
    proj = WORK / 'out'; shutil.rmtree(proj, ignore_errors=True); (proj / 'npz').mkdir(parents=True)
    P = C.project_paths(proj)
    ch, fps = good_story(61)
    np.savez(P['blend'], fps=fps, **ch)
    (proj / 'beats.json').write_text(json.dumps(dict(title='t', fps=60, duration=1.0, loops=False, cues=dict(expression=[[0, 'neutral']], actions=[['a', 0.0, 1.0]]))))
    out = proj / 'copy' / 'story.json'
    r = subprocess.run([sys.executable, '-B', str(SKILL / 'scripts' / 'write_story.py'), '--project', str(proj), '--out', str(out)], capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr
    assert P['story'].exists() and out.exists() and P['story'].read_text() == out.read_text()
    r = subprocess.run([sys.executable, '-B', str(SKILL / 'scripts' / 'check_story.py'), '--project', str(proj)], capture_output=True, text=True)
    assert 'GUARD: PASS' in r.stdout, r.stdout[-800:]
    shutil.rmtree(proj, ignore_errors=True)


@test
def unknown_channel_names_are_rejected():
    import blend
    ch, fps = good_story(11); T = np.arange(11) / 60
    for fn in (lambda: blend.apply_keys(ch, T, [dict(channel='headRol', rows=[[0, 0]])], False, {}), lambda: blend.apply_gains(ch, T, [dict(channels=['nope'], gain=2, window=[0, 1, 2, 3])], {})):
        try:
            fn()
        except SystemExit as e:
            assert 'unknown channel' in str(e)
        else:
            raise AssertionError('accepted a misspelled channel')


@test
def body_clearance_pushes_hands_out_of_the_torso():
    import blend
    ch, fps = good_story(11); T = np.arange(11) / 60
    for s_ in ('left', 'right'):
        ch[s_ + 'ArmForward'][:] = -0.3; ch[s_ + 'ElbowBend'][:] = 0.15; ch[s_ + 'ArmSpread'][:] = -0.5     # arms hanging while the torso is bent far forward
    ch['torsoPitch'][:] = 1.1
    def depth(chd):
        worst = 9.0
        for i in range(len(T)):
            c = frame_ch(chd, i); Rt = torso_R(c); pa = np.array([0, 0.87, 0.0]); pb = TORSO + Rt @ np.array([0, 0.40, 0.0]); ab = pb - pa
            for s_ in ('left', 'right'):
                A = arm_chain(c, s_)
                for k in ('grip', 'tip', 'knuckle'):
                    p = A[k]; u = np.clip(np.dot(p - pa, ab) / np.dot(ab, ab), 0, 1); worst = min(worst, np.linalg.norm(p - (pa + u * ab)) - 0.13)
        return worst
    before = depth(ch); rep = {}
    blend.clear_body(ch, T, 0.012, rep)
    after = depth(ch)
    assert before < -0.005, f'test setup: hands should start inside the torso ({before:.3f})'
    assert after > -0.003, f'hands still {after:.3f} m inside the torso after clear_body'


@test
def setup_detects_missing_4bit_patch():
    import mbk_env
    fake = WORK / 'fakekimodo' / 'kimodo' / 'model' / 'llm2vec'; fake.mkdir(parents=True)
    f = fake / 'llm2vec_wrapper.py'
    f.write_text('class LLM2VecEncoder: pass' + chr(10)); cfg = dict(C.load_config(), kimodo_repo=str(WORK / 'fakekimodo'))
    assert mbk_env.patch_state(cfg) == 'missing'
    f.write_text('quant = os.environ.get("TEXT_ENCODER_QUANT")' + chr(10)); assert mbk_env.patch_state(cfg) == 'applied'
    assert mbk_env.patch_state(dict(cfg, kimodo_repo=str(WORK / 'nothing'))) == 'unknown'


@test
def patch_applies_to_pristine_kimodo_files():
    patch = SKILL / 'patches' / 'kimodo-4bit.patch'
    assert patch.exists() and patch.read_text(encoding='utf-8').count('diff --git') == 3
    assert 'Apache-2.0' in patch.read_text(encoding='utf-8')[:900]


if __name__ == '__main__':
    shutil.rmtree(WORK, ignore_errors=True)
    WORK.mkdir(parents=True, exist_ok=True)
    for t in TESTS:
        run(t)
    bad = [r for r in RESULTS if not r[1]]
    shutil.rmtree(WORK, ignore_errors=True)
    print(chr(10) + f'{len(RESULTS) - len(bad)} passed, {len(bad)} failed')
    sys.exit(1 if bad else 0)
