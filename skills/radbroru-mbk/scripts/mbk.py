"""One entry point for every stage of the radbroru-mbk pipeline (standard library only: run it with ANY python 3, use -B).

  python -B scripts/mbk.py setup                           check drive, paths, venvs, weights, 4-bit patch, GPU memory
  python -B scripts/mbk.py patch-kimodo [--check|--revert] apply the shipped 4-bit encoder patch to YOUR Kimodo install (writes there; only when you run it)
  python -B scripts/mbk.py embed    --project <workdir>    1  embed prompts (starts + stops the text encoder if needed)
  python -B scripts/mbk.py kimodo   --project <workdir>    2  Kimodo multi-prompt generation from the cached embeddings
  python -B scripts/mbk.py mb       --project <workdir>    3  MotionBricks in-betweening / locomotion clips
  python -B scripts/mbk.py retarget --project <workdir>    4  SOMA-77 (Kimodo + MotionBricks timeline) -> Radbro channels
  python -B scripts/mbk.py blend    --project <workdir>    5  gains + hand keys + hand IK + Kimodo detail layer -> final curves
  python -B scripts/mbk.py author   --project <workdir>    5b optional: the project's own author.py (copy of author_template.py)
  python -B scripts/mbk.py story    --project <workdir> [--out <path>]   6  write <workdir>/story.json (and a copy at --out)
  python -B scripts/mbk.py check    --project <workdir> [--draft]        7  guard: PASS / FAIL report on <workdir>/story.json
  python -B scripts/mbk.py all      --project <workdir> [--out <path>]   run 1-7, skipping stages whose inputs (a hash of the beats.json sections) did not change
Every path (work folder, --out, --story, caches, config) must be absolute and on the configured drive (never C: or D:), or the stage is refused.
Each stage picks the right venv python (kimodo / motionbricks) and sets every cache and temp variable to that drive first.
Extra arguments after the stage are passed through to the stage script.
"""
from __future__ import annotations
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import mbk_config as C

STAGES = {
    'embed': ('kimodo', 'embed_text.py'),
    'kimodo': ('kimodo', 'kimodo_generate.py'),
    'mb': ('mb', 'mb_inbetween.py'),
    'retarget': ('kimodo', 'retarget_soma.py'),
    'blend': ('kimodo', 'blend.py'),
    'story': ('kimodo', 'write_story.py'),
    'check': ('kimodo', 'check_story.py'),
    'all': ('kimodo', 'run_all.py'),
}
PATH_FLAGS = ('--project', '--out', '--story')


def main(argv):
    if not argv or argv[0] in ('-h', '--help'):
        print(__doc__)
        return 0
    stage, rest = argv[0], list(argv[1:])
    cfg = C.load_config()
    C.ensure_dirs(cfg)
    if stage == 'setup':
        import mbk_env
        return mbk_env.check(cfg)
    if stage == 'patch-kimodo':
        import mbk_env
        return mbk_env.patch_kimodo(cfg, rest)
    # make every path argument absolute against the CALLER's cwd (the mb stage changes directory) and refuse anything off the drive
    for flag in PATH_FLAGS:
        if flag in rest:
            i = rest.index(flag)
            if i + 1 >= len(rest):
                raise SystemExit(f'[mbk] {flag} needs a value')
            rest[i + 1] = C.abs_path(rest[i + 1])
            C.assert_on_required_drive(rest[i + 1], cfg, flag)
    project = rest[rest.index('--project') + 1] if '--project' in rest else None
    if stage == 'author':
        if not project:
            raise SystemExit('[mbk] --project needed')
        script = Path(project) / 'author.py'
        if not script.exists():
            print('[mbk] no author.py in the work folder: skipping (copy scripts/author_template.py there to use hand keys in code)')
            return 0
        return C.run_py(cfg, 'kimodo', script, rest, project)
    if stage not in STAGES:
        raise SystemExit(f'[mbk] unknown stage {stage!r}; see --help')
    if not project and not (stage == 'check' and '--story' in rest):
        raise SystemExit('[mbk] --project <work folder> is needed')
    which, script = STAGES[stage]
    cwd = cfg['motionbricks_repo'] if which == 'mb' else None
    return C.run_py(cfg, which, script, rest, project, cwd=cwd)


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
