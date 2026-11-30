"""Environment setup + checks for the radbroru-mbk skill (standard library only).

  python mbk_env.py --format ps1     print PowerShell lines that set every cache variable (use: . scripts/setup_env.ps1)
  python mbk_env.py --format sh      same for bash
  python mbk_env.py --format json    the variables as JSON
  python mbk_env.py --check          verify drive, paths, venvs, torch CUDA, weights, the 4-bit patch, GPU memory
                                     exit code 0 = OK, 1 = FAIL (something is missing), 2 = WARN (works, but a stage may fail: read the lines)
  python mbk_env.py --patch [--check|--revert]   apply the shipped Kimodo 4-bit encoder patch (see patch_kimodo)
"""
from __future__ import annotations
import argparse, json, os, subprocess, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import mbk_config as C

PATCH = C.SKILL / 'patches' / 'kimodo-4bit.patch'
PATCH_MARKER = ('kimodo/model/llm2vec/llm2vec_wrapper.py', 'TEXT_ENCODER_QUANT')


def _vars(cfg):
    env = C.build_env(cfg, None, base={})
    env['PYTHONPATH'] = os.pathsep.join([cfg['kimodo_repo'], str(C.SCRIPTS)])
    return env


def fmt(cfg, kind):
    env = _vars(cfg)
    if kind == 'json':
        return json.dumps(env, indent=1)
    if kind == 'ps1':
        return '\n'.join("$env:%s = '%s'" % (k, v.replace("'", "''")) for k, v in env.items())
    return '\n'.join('export %s="%s"' % (k, v.replace('"', '\\"')) for k, v in env.items())


def patch_state(cfg) -> str:
    """'applied' | 'missing' | 'unknown' (the 4-bit encoder change in the configured Kimodo repo)"""
    f = Path(cfg['kimodo_repo']) / PATCH_MARKER[0]
    if not f.exists():
        return 'unknown'
    return 'applied' if PATCH_MARKER[1] in f.read_text(encoding='utf-8', errors='ignore') else 'missing'


def patch_kimodo(cfg, args) -> int:
    """Apply (default), --check or --revert the shipped patch on the configured Kimodo repo. THIS WRITES INTO YOUR KIMODO INSTALL, so it only
    ever runs when you ask for it. Kimodo is Apache-2.0; the patch keeps its notices (see the header of patches/kimodo-4bit.patch)."""
    repo = Path(cfg['kimodo_repo'])
    C.assert_on_required_drive(repo, cfg, 'kimodo_repo')
    if not PATCH.exists():
        raise SystemExit(f'[patch] {PATCH} is missing')
    state = patch_state(cfg)
    base = ['git', '-C', str(repo), 'apply']
    if '--check' in args:
        r = subprocess.run(base + ['--check', str(PATCH)], capture_output=True, text=True)
        if state == 'applied':
            print(f'[patch] state: applied (the 4-bit encoder change is already in {repo}): nothing to do')
            return 0
        print(f'[patch] state: {state}. dry run on {repo}: ' + ('the patch would apply cleanly' if r.returncode == 0 else 'does NOT apply (' + r.stderr.strip()[:300] + ')'))
        return 0 if (r.returncode == 0 or state == 'applied') else 1
    if '--revert' in args:
        r = subprocess.run(base + ['-R', str(PATCH)], capture_output=True, text=True)
        print('[patch] reverted' if r.returncode == 0 else '[patch] revert failed: ' + r.stderr.strip()[:300])
        return r.returncode
    if state == 'applied':
        print('[patch] already applied: nothing to do')
        return 0
    print(f'[patch] APPLYING {PATCH.name} to {repo}: this modifies 3 files of your Kimodo install (kimodo/model/llm2vec/*.py, kimodo/scripts/run_text_encoder_server.py)')
    r = subprocess.run(base + [str(PATCH)], capture_output=True, text=True)
    if r.returncode:
        print('[patch] failed: ' + r.stderr.strip()[:500] + '\n        (your Kimodo checkout differs from the one the patch was made for; apply the three hunks by hand)')
        return 1
    print('[patch] done. Undo with: python -B scripts/mbk.py patch-kimodo --revert')
    return 0


def check(cfg) -> int:
    bad, warn = [], []

    def ok(m):
        print('  ok   ' + m)

    def fail(m):
        bad.append(m)
        print('  FAIL ' + m)

    def note(m):
        warn.append(m)
        print('  warn ' + m)
    want = C.required_drive(cfg)
    print(f'[1] drive {want}')
    if Path(want + '/').exists():
        ok(f'{want} is connected')
    else:
        fail(f'{want} is not connected - plug the drive in and stop here. NEVER fall back to C:, D: or E:.')
        return 1
    print(f'[2] paths in config.json (all must be on {want})')
    for k in ('kimodo_repo', 'kimodo_python', 'motionbricks_repo', 'motionbricks_python', 'hf_home', 'cache_root'):
        try:
            C.assert_on_required_drive(cfg[k], cfg, k)
        except SystemExit as e:
            fail(str(e))
            continue
        if k != 'cache_root' and not Path(cfg[k]).exists():
            fail(f'{k}: {cfg[k]} does not exist (install it, see README)')
        else:
            ok(f'{k}: {cfg[k]}')
    for k in ('radbro_glb',):
        if cfg.get(k):
            (ok if Path(cfg[k]).exists() else note)(f'{k} (optional): {cfg[k]}')
    if bad:
        return 1
    print('[3] cache folders resolve to the drive (junction check)')
    try:
        C.ensure_dirs(cfg)
        ok('all cache / temp folders exist and are real folders on ' + want)
    except SystemExit as e:
        fail(str(e))
        return 1
    print('[4] model files')
    hub = Path(cfg['hf_home']) / 'hub'
    model = cfg.get('model', 'Kimodo-SOMA-RP-v1.2')
    for m in (f'models--nvidia--{model}', 'models--McGill-NLP--LLM2Vec-Meta-Llama-3-8B-Instruct-mntp',
              'models--McGill-NLP--LLM2Vec-Meta-Llama-3-8B-Instruct-mntp-supervised', 'models--meta-llama--Meta-Llama-3-8B-Instruct'):
        if (hub / m).exists():
            ok(f'{m} in {hub}')
        else:
            fail(f'missing {m} in {hub} (needs a Hugging Face login with the licences accepted, see README)')
    onnx = list(Path(cfg['motionbricks_repo']).glob('motionbricks/assets/onnx/soma/*.onnx'))
    (ok if onnx else fail)('MotionBricks SOMA ONNX model bundled in the repo' if onnx else 'MotionBricks SOMA ONNX model not found in the repo')
    plan = list((Path(cfg['cache_root']) / 'trt-cache').glob('*.plan')) + list((Path(cfg['motionbricks_repo']) / '.trt-cache').glob('*.plan'))
    (ok if plan else note)('TensorRT plan found (the mb stage reuses it)' if plan else 'no TensorRT plan yet: the first mb run builds one (several minutes, ~700 MB, in ' + str(Path(cfg['cache_root']) / 'trt-cache') + ')')
    print('[5] python venvs + torch CUDA + extras')
    env = C.build_env(cfg)
    code = ("import torch,numpy,scipy;print('torch',torch.__version__,'cuda',torch.cuda.is_available(),"
            "torch.cuda.get_device_name(0) if torch.cuda.is_available() else '','| numpy',numpy.__version__,'scipy',scipy.__version__)")
    r = subprocess.run([C.python_for(cfg, 'kimodo'), '-B', '-c', code], env=env, capture_output=True, text=True, timeout=300)
    if r.returncode == 0 and 'cuda True' in r.stdout:
        ok('kimodo venv: ' + r.stdout.strip())
    else:
        fail('kimodo venv: ' + (r.stdout.strip() or r.stderr.strip()[-300:]))
    r = subprocess.run([C.python_for(cfg, 'kimodo'), '-B', '-c', 'import importlib.util as u;print(" ".join(n for n in ("bitsandbytes","gradio_client","peft","transformers") if u.find_spec(n) is None))'],
                       env=env, capture_output=True, text=True, timeout=120)
    miss = r.stdout.strip()
    (fail if miss else ok)(f'kimodo venv is missing: {miss} (the text-encoder stage needs them)' if miss else 'kimodo venv has bitsandbytes, gradio_client, peft, transformers')
    code = "import warp,numpy,scipy,importlib.util as u;print('warp',warp.__version__,'| numpy',numpy.__version__,'scipy',scipy.__version__,'| tensorrt', 'yes' if (u.find_spec('tensorrt') or u.find_spec('tensorrt_cu12')) else 'MISSING')"
    r = subprocess.run([C.python_for(cfg, 'mb'), '-B', '-c', code], env=env, capture_output=True, text=True, timeout=300, cwd=cfg['motionbricks_repo'])
    if r.returncode == 0 and 'MISSING' not in r.stdout:
        ok('motionbricks venv: ' + r.stdout.strip())
    elif r.returncode == 0:
        note('motionbricks venv: ' + r.stdout.strip() + ' (the mb stage needs TensorRT)')
    else:
        fail('motionbricks venv: ' + (r.stdout.strip() or r.stderr.strip()[-300:]))
    print('[6] Kimodo 4-bit encoder patch')
    st = patch_state(cfg)
    if st == 'applied':
        ok('the 4-bit encoder change is present in the Kimodo repo')
    elif st == 'missing':
        note('the Kimodo repo has NO 4-bit encoder change: the embed stage would try to load Llama-3-8B in bf16 (~16 GB) and run out of memory on a 16 GB card. '
             'Fix: python -B scripts/mbk.py patch-kimodo   (writes into your Kimodo install; try --check first). Cached embeddings still work without it.')
    else:
        note('could not find llm2vec_wrapper.py in the Kimodo repo to check the patch')
    print('[7] GPU memory (another chat may be using the GPU)')
    f = C.gpu_free_mib()
    if f is None:
        note('nvidia-smi not readable')
    else:
        msg = f'{f} MiB free'
        if f < cfg.get('min_free_gpu_mib_kimodo', 3500):
            fail(msg + ' - too little even for Kimodo; wait for the other job')
        elif f < cfg.get('min_free_gpu_mib_encoder', 6500):
            note(msg + ' - enough for Kimodo, tight for the 4-bit text encoder (needs ~6 GB): embed waits and retries')
        else:
            ok(msg)
    print('RESULT:', 'FAIL' if bad else ('WARN' if warn else 'OK'), f'({len(bad)} problems, {len(warn)} warnings)')
    return 1 if bad else (2 if warn else 0)


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--format', choices=['ps1', 'sh', 'json'])
    ap.add_argument('--check', action='store_true')
    ap.add_argument('--patch', nargs='*')
    a = ap.parse_args()
    cfg = C.load_config()
    if a.patch is not None:
        sys.exit(patch_kimodo(cfg, a.patch))
    if a.format:
        print(fmt(cfg, a.format))
    if a.check or not a.format:
        sys.exit(check(cfg))
