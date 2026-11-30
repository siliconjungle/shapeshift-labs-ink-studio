"""Optional: chain every stage for one project, SKIPPING the stages whose inputs did not change and whose outputs exist.

  python scripts/mbk.py all --project <workdir> [--force kimodo] [--from retarget] [--skip-mb] [--out <story.json path>]

Freshness = a hash of the beats.json sections that stage reads (+ the hash of the stage before it) stored in <workdir>/npz/stamps.json.
So editing only "gains" or "keys" re-runs blend / story / check (seconds), editing a prompt re-runs everything (minutes), editing nothing re-runs only the check.
Stages: embed, kimodo (both skipped when beats.json has no kimodo.segments), mb, retarget, blend, author (only if <workdir>/author.py exists), story, check.
`story` ALWAYS writes <workdir>/story.json (and a copy at --out); `check` reads <workdir>/story.json, i.e. exactly the file that was just written.
"""
from __future__ import annotations
import argparse, hashlib, json, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import mbk_config as C

ORDER = ['embed', 'kimodo', 'mb', 'retarget', 'blend', 'author', 'story', 'check']
# which beats.json keys each stage reads
READS = {
    'embed': [('kimodo', 'segments')],
    'kimodo': ['seed', ('kimodo', None)],
    'mb': ['motionbricks'],
    'retarget': ['timeline', 'fps', 'duration', 'crossfade', 'root_xz'],
    'blend': ['gains', 'detail_layer', 'keys', 'ik', 'loops', 'loop_ease'],
    'author': [],
    'story': ['title', 'cues', 'stage', 'beat_times', 'loops'],
    'check': [],
}
OUTS = {
    'embed': lambda P: P['emb'] / 'manifest.json', 'kimodo': lambda P: P['kimodo'], 'mb': lambda P: P['npz'] / 'mb-report.json',
    'retarget': lambda P: P['base'], 'blend': lambda P: P['blend'], 'author': lambda P: P['final'], 'story': lambda P: P['story'], 'check': lambda P: None,
}


def section(beats, spec):
    if isinstance(spec, tuple):
        d = beats.get(spec[0], {})
        return d.get(spec[1]) if spec[1] else d
    return beats.get(spec)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--project', required=True)
    ap.add_argument('--force', action='append', default=[])
    ap.add_argument('--from', dest='from_stage')
    ap.add_argument('--skip-mb', action='store_true')
    ap.add_argument('--draft', action='store_true', help='looser guard thresholds (see check_story.py)')
    ap.add_argument('--out', help='story.json destination (default <workdir>/story.json)')
    a = ap.parse_args()
    cfg = C.load_config()
    P = C.project_paths(a.project)
    beats = C.load_beats(a.project)
    stamps_p = P['npz'] / 'stamps.json'
    stamps = json.loads(stamps_p.read_text()) if stamps_p.exists() else {}
    has_kimodo = bool(beats.get('kimodo', {}).get('segments'))
    has_mb = bool(beats.get('motionbricks', {}).get('inbetween') or beats.get('motionbricks', {}).get('locomotion'))
    has_author = (P['root'] / 'author.py').exists()
    prev, dirty = '', False
    t_all = time.time()
    for st in ORDER:
        if st in ('embed', 'kimodo') and not has_kimodo:
            print(f'[all] {st}: no kimodo.segments (MotionBricks-only project), skipped'); continue
        if st == 'mb' and (not has_mb or a.skip_mb):
            print('[all] mb: nothing to do / skipped'); continue
        if st == 'author' and not has_author:
            continue
        h = hashlib.sha256((prev + json.dumps([section(beats, s) for s in READS[st]], sort_keys=True) + (str((P['root'] / 'author.py').stat().st_mtime) if st == 'author' else '')).encode()).hexdigest()[:16]
        out = OUTS[st](P)
        fresh = (st not in a.force and not dirty and stamps.get(st) == h and (out is None or out.exists()) and st != 'check')
        if a.from_stage and ORDER.index(st) >= ORDER.index(a.from_stage):
            fresh = False
        if fresh:
            print(f'[all] {st}: fresh, skipped'); prev = h; continue
        t0 = time.time()
        print(f'[all] {st}: running ...', flush=True)
        which = 'mb' if st == 'mb' else 'kimodo'
        script = {'embed': 'embed_text.py', 'kimodo': 'kimodo_generate.py', 'mb': 'mb_inbetween.py', 'retarget': 'retarget_soma.py', 'blend': 'blend.py',
                  'author': str(P['root'] / 'author.py'), 'story': 'write_story.py', 'check': 'check_story.py'}[st]
        args = ['--project', str(P['root'])] + (['--out', a.out] if (st == 'story' and a.out) else []) + (['--draft'] if (st == 'check' and a.draft) else [])
        rc = C.run_py(cfg, which, script, args, P['root'], cwd=cfg['motionbricks_repo'] if st == 'mb' else None, check=(st != 'check'))
        if st == 'check':
            print(f'[all] check exit code {rc}: {"PASS" if rc == 0 else "FAIL"}')
            stamps_p.write_text(json.dumps(stamps, indent=1))
            print(f'[all] total {time.time() - t_all:.0f}s')
            sys.exit(rc)
        stamps[st] = h; prev = h; dirty = True
        P['npz'].mkdir(parents=True, exist_ok=True)
        stamps_p.write_text(json.dumps(stamps, indent=1))
        print(f'[all] {st}: done in {time.time() - t0:.0f}s', flush=True)


if __name__ == '__main__':
    main()
