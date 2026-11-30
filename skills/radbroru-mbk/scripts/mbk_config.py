"""Shared config + environment helper for the radbroru-mbk skill (standard library only, so ANY python can run it).

Every local path comes from config.json (created from config.example.json on first use). Nothing else in the scripts hard-codes a path.

  cfg = load_config()                      -> dict (paths with forward slashes)
  env = build_env(cfg, project_dir)        -> dict of every cache / temp variable, all on F:
  assert_on_required_drive(path, cfg)      -> refuses a path that is not on the required drive
  run_py(cfg, 'kimodo'|'mb', script, args, project) -> subprocess with the right venv python + env
  project_paths(project)                   -> standard sub-folders of a per-action work folder
"""
from __future__ import annotations
import json, os, shutil, subprocess, sys
from pathlib import Path

SKILL = Path(__file__).resolve().parent.parent
SCRIPTS = SKILL / 'scripts'


def _norm(p: str) -> str:
    return str(p).replace('\\', '/') if p else p


FORBIDDEN_DRIVES = ('C:', 'D:')      # never allowed, whatever the config says (C: = Windows + apps, D: = personal media / games)


def drive_of(p) -> str:
    p = str(p).replace(chr(92), '/')
    return (p[:2].upper() if len(p) > 1 and p[1] == ':' else '')


def required_drive(cfg: dict) -> str:
    d = str(cfg.get('required_drive', 'F:')).upper().rstrip('/' + chr(92))
    if len(d) == 1:
        d += ':'
    if d in FORBIDDEN_DRIVES or len(d) != 2 or d[1] != ':':
        raise SystemExit(f'[mbk] REFUSED: required_drive {d!r} is not allowed (C: and D: can never be used; use e.g. F:)')
    return d


def assert_on_required_drive(p, cfg: dict, what: str = 'path') -> Path:
    """Refuse anything that is not on the required drive (F:) or that is on C: / D:. Resolves symlinks / junctions first. Returns the resolved Path."""
    want = required_drive(cfg)
    p = Path(str(p))
    if not p.is_absolute():
        raise SystemExit(f'[mbk] REFUSED: {what} {p} is not an absolute path (use a full path such as {want}/...)')
    d = drive_of(str(p))
    if d != want or d in FORBIDDEN_DRIVES:
        raise SystemExit(f'[mbk] REFUSED: {what} {p} is not on {want}')
    try:
        real = os.path.realpath(str(p))
        if drive_of(real) != want:
            raise SystemExit(f'[mbk] REFUSED: {what} {p} resolves to {real}, which is not on {want}')
    except OSError:
        pass
    return p


def abs_path(p, what='path') -> str:
    """make a user-supplied path absolute against the CALLER's cwd (before any script changes directory)"""
    return str(Path(str(p)).expanduser().resolve())


def load_config(create: bool = True) -> dict:
    """config.json next to the skill (or the file named in MBK_CONFIG, which must itself be on F:). Created from config.example.json when missing.
    Every path in it is checked against the drive rule on load."""
    path = Path(os.environ.get('MBK_CONFIG', SKILL / 'config.json'))
    if drive_of(str(path.resolve())) in FORBIDDEN_DRIVES:
        raise SystemExit(f'[mbk] REFUSED: config path {path} is on C: or D:')
    if not path.exists():
        ex = SKILL / 'config.example.json'
        if create and ex.exists():
            shutil.copyfile(ex, path)
            print(f'[mbk] created {path} from config.example.json - replace every placeholder path (F:/path/to/...) in it', file=sys.stderr)
        else:
            raise SystemExit(f'[mbk] no config at {path}')
    cfg = json.loads(path.read_text(encoding='utf-8'))
    cfg = {k: (_norm(v) if isinstance(v, str) else v) for k, v in cfg.items() if not k.startswith('_')}
    cfg['_path'] = str(path.resolve())
    want = required_drive(cfg)
    for k in ('hf_home', 'cache_root', 'kimodo_repo', 'motionbricks_repo', 'kimodo_python', 'motionbricks_python'):
        v = cfg.get(k, '')
        if not v or '<' in v or '/path/to/' in v:
            raise SystemExit(f'[mbk] config.json: "{k}" is still a placeholder ({v!r}); set the real path (on {want})')
        assert_on_required_drive(v, cfg, k)
    for k in ('radbro_glb',):
        if cfg.get(k):
            assert_on_required_drive(cfg[k], cfg, k)
    return cfg


def cache_dirs(cfg: dict) -> dict:
    root = cfg['cache_root']
    d = {k: f'{root}/{k}' for k in ('torch', 'torch_extensions', 'cuda', 'warp', 'triton', 'temp', 'gradio', 'xdg', 'trt-cache',
                                    'pip', 'uv', 'numba', 'mpl', 'inductor')}
    # gradio only lets a function return files from the cwd or the system TEMP dir (our TEMP is on F:): the encoder's output folder MUST be inside TEMP
    d['text_encoder'] = f'{root}/temp/text_encoder'
    return d


def build_env(cfg: dict, project: str | Path | None = None, base: dict | None = None) -> dict:
    """The full environment for a child process. Every variable that can create a cache or temp file points at F:."""
    d = cache_dirs(cfg)
    env = dict(base if base is not None else os.environ)
    kimodo = cfg['kimodo_repo']
    env.update({
        'HF_HOME': cfg['hf_home'], 'LOCAL_CACHE': 'true', 'HF_HUB_OFFLINE': '1', 'HF_HUB_DISABLE_TELEMETRY': '1', 'TRANSFORMERS_OFFLINE': '1',
        'HF_DEACTIVATE_ASYNC_LOAD': '1',
        'GRADIO_ANALYTICS_ENABLED': 'False', 'GRADIO_TEMP_DIR': d['gradio'],
        'TEMP': d['temp'], 'TMP': d['temp'], 'TMPDIR': d['temp'],
        'XDG_CACHE_HOME': d['xdg'], 'XDG_DATA_HOME': d['xdg'] + '/data', 'XDG_CONFIG_HOME': d['xdg'] + '/config',
        'TORCH_HOME': d['torch'], 'TORCH_EXTENSIONS_DIR': d['torch_extensions'], 'CUDA_CACHE_PATH': d['cuda'],
        'WARP_CACHE_PATH': d['warp'], 'TRITON_CACHE_DIR': d['triton'], 'TORCHINDUCTOR_CACHE_DIR': d['inductor'],
        'NUMBA_CACHE_DIR': d['numba'], 'MPLCONFIGDIR': d['mpl'],
        'PIP_CACHE_DIR': d['pip'], 'UV_CACHE_DIR': d['uv'],
        'TEXT_ENCODER_QUANT': cfg.get('encoder_quant', '4bit'), 'TEXT_ENCODER_MODE': 'api',
        'TEXT_ENCODER_TMP_FOLDER': d['text_encoder'] + '/',
        'GRADIO_SERVER_NAME': '127.0.0.1', 'GRADIO_SERVER_PORT': str(cfg.get('encoder_port', 9561)),
        'TEXT_ENCODER_URL': f"http://127.0.0.1:{cfg.get('encoder_port', 9561)}/",
        'PYTHONDONTWRITEBYTECODE': '1', 'PYTHONPYCACHEPREFIX': d['xdg'] + '/pycache', 'PYTHONUTF8': '1',
        'MBK_CONFIG': cfg['_path'],
    })
    pp = [kimodo, str(SCRIPTS)]
    if env.get('PYTHONPATH'):
        pp.append(env['PYTHONPATH'])
    env['PYTHONPATH'] = os.pathsep.join(pp)
    if project:
        env['MBK_PROJECT'] = str(project)
    return env


def ensure_dirs(cfg: dict) -> None:
    for p in cache_dirs(cfg).values():
        assert_on_required_drive(p, cfg, 'cache dir')
        Path(p).mkdir(parents=True, exist_ok=True)


def project_paths(project: str | Path) -> dict:
    """standard sub-folders of a work folder. EVERY stage goes through here, so a work folder on C: / D: (or any non-F: drive) is refused in every stage."""
    p = Path(project).resolve()
    assert_on_required_drive(p, load_config(create=False), 'work folder')
    return dict(root=p, beats=p / 'beats.json', npz=p / 'npz', emb=p / 'text-embeddings', logs=p / 'logs', story=p / 'story.json',
                base=p / 'npz' / 'channels.base.npz', blend=p / 'npz' / 'channels.blend.npz', final=p / 'npz' / 'channels.final.npz',
                kimodo=p / 'npz' / 'kimodo.npz')


def load_beats(project: str | Path) -> dict:
    bp = project_paths(project)['beats']
    if not bp.exists():
        raise SystemExit(f'[mbk] no beats.json in {bp.parent} (copy templates/beats.example.json)')
    return json.loads(bp.read_text(encoding='utf-8'))


def python_for(cfg: dict, which: str) -> str:
    py = cfg['kimodo_python'] if which == 'kimodo' else cfg['motionbricks_python']
    if not Path(py).exists():
        raise SystemExit(f'[mbk] python not found: {py} (fix config.json)')
    return py


def run_py(cfg: dict, which: str, script: str | Path, args: list[str], project: str | Path | None = None, cwd: str | None = None,
           check: bool = True, log: str | Path | None = None) -> int:
    """Run a script of this skill with the kimodo or the motionbricks venv python and the F:-only environment."""
    ensure_dirs(cfg)
    if project:
        print('[mbk] work folder:', assert_on_required_drive(Path(project).resolve(), cfg, 'work folder'), flush=True)
    for i, a in enumerate(args):                                   # --out / --story / --project values must be on the drive too
        if a in ('--out', '--story', '--project') and i + 1 < len(args):
            assert_on_required_drive(Path(args[i + 1]).resolve(), cfg, a)
    env = build_env(cfg, project)
    script = Path(script)
    if not script.is_absolute():
        script = SCRIPTS / script
    cmd = [python_for(cfg, which), '-u', '-B', str(script)] + list(args)
    print('[mbk] >', ' '.join(cmd), flush=True)
    if log:
        Path(log).parent.mkdir(parents=True, exist_ok=True)
    out = open(log, 'ab') if log else None
    try:
        r = subprocess.run(cmd, env=env, cwd=cwd or str(SKILL), stdout=out or None, stderr=subprocess.STDOUT if out else None)
    finally:
        if out:
            out.close()
    if check and r.returncode:
        raise SystemExit(f'[mbk] {script.name} failed with exit code {r.returncode}')
    return r.returncode


def gpu_index(cfg: dict | None = None) -> int:
    """GPU number from config gpu_device ('cuda:1' -> 1)"""
    try:
        d = (cfg or load_config(create=False)).get('gpu_device', 'cuda:0')
        return int(str(d).split(':')[1]) if ':' in str(d) else 0
    except Exception:
        return 0


def gpu_free_mib(device_index: int | None = None) -> int | None:
    """Free GPU memory in MiB from nvidia-smi (None if it cannot be read)."""
    device_index = gpu_index() if device_index is None else device_index
    try:
        o = subprocess.run(['nvidia-smi', f'--id={device_index}', '--query-gpu=memory.free', '--format=csv,noheader,nounits'], capture_output=True, text=True, timeout=20)
        return int(o.stdout.strip().splitlines()[0])
    except Exception:
        return None


def wait_for_gpu(need_mib: int, tries: int = 6, pause: float = 20.0) -> bool:
    import time
    for i in range(tries):
        f = gpu_free_mib()
        if f is None or f >= need_mib:
            return True
        print(f'[mbk] GPU has {f} MiB free, need {need_mib}; waiting ({i + 1}/{tries})', flush=True)
        time.sleep(pause)
    return False


def sha(text: str, quant: str = '') -> str:
    """embedding cache key: the text AND the encoder precision (4-bit and bf16 vectors differ slightly, never mix them)"""
    import hashlib
    return hashlib.sha256((quant.strip().lower() + '|' + text.strip().lower()).encode('utf-8')).hexdigest()[:20]
