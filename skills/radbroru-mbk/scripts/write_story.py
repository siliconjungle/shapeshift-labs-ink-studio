"""Stage 6: write Radbro's story.json, matching the schema of the existing player (app/src/character/acting/actingPose.js) exactly.

Top-level keys (same as the existing hand-keyed example story):  title, version, fps, duration, samples, loops, mapping, units, axes, [stage],
channels {name: [samples+... floats]}, cues {expression, ..., beats, actions}, anchors {fps, note, rootBase, footL, footR, chest, headTop, handL, handR, mouth},
sources.  samples = duration * fps + 1 and sample i is at i / fps (the last sample, t = duration, equals the first when "loops" is true).
Channels come from the NEWEST (by modification time) of npz/channels.final.npz (project author.py), channels.blend.npz, channels.base.npz, or --channels.
<workdir>/story.json is ALWAYS written (the guard reads it); --out writes a copy.

  python scripts/mbk.py story --project <workdir>   ->  <workdir>/story.json   (or --out <path>, e.g. app/public/radbro/motion/<name>/story.json)
"""
from __future__ import annotations
import argparse, json, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np
import mbk_config as C
from mbk_rig import *

AXES = dict(
    root='rootX/rootY/rootZ translate the actor inside the START FRAME: +x his left, +y up, +z forward; rootYaw/Pitch/Roll rotate it (three.js order YXZ); yaw + = turns to his left. rootY is hip height relative to standing; with ground=1 the scene re-plants the lowest sole on the ground, with ground=0 rootY is the real height (airborne).',
    torso='torsoPitch (+ = bends forward at the waist), torsoYaw (+ = turns left), torsoRoll on TorsoPivot, XYZ order',
    head='headPitch (+ = looks down, - = looks up), headYaw (+ = turns left), headRoll on HeadPivot, YXZ order',
    arms='<side>ArmSpread = shoulder z (outward +; 0 = 20 deg out of the A-pose; -0.35 = hanging against the seam; 1.22 horizontal; 2.4 overhead), ArmForward = shoulder x (+ forward/up), ArmTwist = shoulder y (the rig mirrors it per side: equal values on both sides = mirror-symmetric arms), ElbowBend (+ flexes forward), WristPitch/Roll, <side>Shrug (m, shoulder up), <side>Hunch (m, shoulder in)',
    legs='<side>LegSwing (+ forward), LegSpread (+ outward), KneeBend (+ calf trails back), FootPitch (+ toes down), FootYaw; planted feet are solved by leg IK in the authoring step (they do not slide)')


def pick_channels(P, prefer=None):
    """the NEWEST of channels.final / blend / base by modification time (never a stale author output after a re-run of blend), or the one named by --channels"""
    cands = [(k, P[k]) for k in ('final', 'blend', 'base') if P[k].exists()]
    if not cands:
        raise SystemExit('[story] no channels yet (run retarget / blend first)')
    if prefer:
        pick = [c for c in cands if c[0] == prefer]
        if not pick:
            raise SystemExit(f'[story] --channels {prefer}: {P[prefer]} does not exist')
        k, path = pick[0]
    else:
        k, path = max(cands, key=lambda c: c[1].stat().st_mtime)
        older = [c[0] for c in cands if c[0] != k and c[1].stat().st_mtime < path.stat().st_mtime and c[0] in ('final', 'blend')]
        if older:
            print(f'[story] using channels.{k} (newest); the older {older} are stale and ignored' + ('. Run the author stage again if you want its hand keys in.' if 'final' in older else ''))
    z = np.load(path)
    return k, float(z['fps']), {n: z[n].astype(float) for n in z.files if n != 'fps'}


def anchors(ch, N, step=2):
    A = {k: [] for k in ('rootBase', 'footL', 'footR', 'chest', 'headTop', 'handL', 'handR', 'mouth')}
    for i in range(0, N, step):
        c = frame_ch(ch, i)
        g = lambda p: to_group(c, p)
        Rt = torso_R(c); h = head_chain(c)
        A['rootBase'].append(g(np.zeros(3))); A['footL'].append(g(leg_chain(c, 'left')['sole'])); A['footR'].append(g(leg_chain(c, 'right')['sole']))
        A['chest'].append(g(TORSO + Rt @ np.array([0, 0.25, 0.1]))); A['headTop'].append(g(h['top'])); A['mouth'].append(g(h['mouth']))
        A['handL'].append(g(arm_chain(c, 'left')['grip'])); A['handR'].append(g(arm_chain(c, 'right')['grip']))
    return {k: np.round(np.array(v), 4).tolist() for k, v in A.items()}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--project', required=True)
    ap.add_argument('--out', help='ALSO copy the story here (the work-folder story.json is always written; check reads that one)')
    ap.add_argument('--channels', choices=['final', 'blend', 'base'], help='use this channel file instead of the newest')
    a = ap.parse_args()
    P = C.project_paths(a.project)
    beats = C.load_beats(a.project)
    which, fps, ch = pick_channels(P, a.channels)
    N = len(next(iter(ch.values())))
    dur = (N - 1) / fps
    missing = [n for n in ALL_CHANNELS if n not in ch]
    for n in missing:                       # a channel the stages did not produce is written as 0 so the player never reads undefined
        ch[n] = np.zeros(N)
    ch.setdefault('ground', np.ones(N))
    nan = [n for n, v in ch.items() if not np.all(np.isfinite(v))]
    if nan:
        raise SystemExit(f'[story] NaN / inf in channels {nan}: refusing to write an invalid story (the browser cannot parse it)')
    loops = bool(beats.get('loops', False))
    if loops:
        for n in ch:
            ch[n][-1] = ch[n][0]
    cues = dict(beats.get('cues', {}))
    cues.setdefault('expression', [[0, 'neutral']])
    cues['beats'] = beats.get('beat_times', cues.get('beats', {}))
    ap_ = P['npz'] / 'author-actions.json'
    if not cues.get('actions') and ap_.exists():            # the project's author.py lists its @action blocks
        cues['actions'] = json.loads(ap_.read_text())
    cues.setdefault('actions', [])
    kj = P['npz'] / 'kimodo.json'
    kim = json.loads(kj.read_text()) if kj.exists() else {}
    mbr = json.loads((P['npz'] / 'mb-report.json').read_text()) if (P['npz'] / 'mb-report.json').exists() else {}
    doc = dict(
        title=beats.get('title', 'Untitled'), version=1, fps=int(fps) if float(fps).is_integer() else fps, duration=round(dur, 6), samples=N, loops=loops,
        mapping='v2-direct (see app/src/character/acting/actingPose.js): every angle channel is the real joint rotation in radians; origin/axes below',
        units=dict(angles='radians', positions='metres in RIG units (the scene scales by stage.scale)', time=f'seconds; sample i is at i/fps; sample N-1 (t={dur:g}) equals sample 0' if loops else 'seconds; sample i is at i/fps'),
        axes=AXES)
    if 'stage' in beats:
        doc['stage'] = beats['stage']
    doc['channels'] = {n: np.round(ch[n], 5).tolist() for n in sorted(ch)}
    doc['cues'] = cues
    doc['anchors'] = dict(fps=fps / 2, note='start frame, rig metres; derive world = group.localToWorld', **anchors(ch, N))
    doc['sources'] = dict(
        authored=f'radbroru-mbk skill (channels from npz/channels.{which}.npz)',
        kimodo=dict(model=kim.get('model'), conditioning=f"text (cached LLM2Vec embeddings), {len(kim.get('segments', []))} segments, seed {kim.get('seed')}, {kim.get('steps')} steps") if kim else None,
        motionbricks=dict(model=mbr.get('model'), clips=mbr.get('clips')) if mbr else None)
    ev = set(mbr.get('evaluation_only', [])) if mbr else set()
    used = sorted({r['source'][3:] for r in beats.get('timeline', []) if str(r.get('source', '')).startswith('mb:') and r['source'][3:] in ev})
    if used:
        doc['sources']['evaluation_only'] = dict(clips=used, licence='MotionBricks locomotion uses NVIDIA sample clips (NVIDIA Sample Data Evaluation License): testing only, do not ship')
    doc['sources'] = {k: v for k, v in doc['sources'].items() if v is not None}
    text = json.dumps(doc, separators=(',', ':'), allow_nan=False)
    cfg = C.load_config()
    P['story'].write_text(text)
    outs = [P['story']]
    if a.out:
        out = C.assert_on_required_drive(C.abs_path(a.out), cfg, '--out')
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(text)
        outs.append(out)
    print(f'STORY_DONE {" + ".join(str(o) for o in outs)} {len(text) // 1024} KB, {len(ch)} channels, {N} samples @ {fps} fps, from channels.{which}; zero-filled: {missing or "none"}')


if __name__ == '__main__':
    main()
