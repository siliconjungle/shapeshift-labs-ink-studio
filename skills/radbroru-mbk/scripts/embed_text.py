"""Stage 2: embed every Kimodo prompt of a project (LLM2Vec, 4096-d), cached by the sha of the text.

Kimodo's text encoder (Llama-3-8B based) is slow to load (about 2 minutes in 4-bit) and heavy on the GPU, so each prompt is embedded ONCE,
stored in <cache_root>/text-embeddings/<sha of precision + text>.npy and re-used by every later run / project. If every prompt is already cached nothing is
started. Otherwise this starts the encoder server (allocator warm-up patched out, see _encoder_server.py), embeds the missing prompts and
STOPS the server it started so the GPU is free for Kimodo. A server that was already running is used and left running.

  python scripts/mbk.py embed --project <workdir>
Writes <workdir>/text-embeddings/manifest.json (id, text, sha, path, shape).
"""
from __future__ import annotations
import argparse, json, os, socket, subprocess, sys, time
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import mbk_config as C


def norm_text(t: str) -> str:
    t = t.strip()
    return t if t.endswith(('.', '!', '?')) else t + '.'


def port_open(port: int) -> bool:
    with socket.socket() as s:
        s.settimeout(1.0)
        return s.connect_ex(('127.0.0.1', port)) == 0


def kill_tree(proc: subprocess.Popen):
    try:
        if os.name == 'nt':
            subprocess.run(['taskkill', '/PID', str(proc.pid), '/T', '/F'], capture_output=True)
        else:
            proc.terminate()
        proc.wait(timeout=30)
    except Exception:
        pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--project', required=True)
    ap.add_argument('--force', action='store_true', help='re-embed even if cached')
    ap.add_argument('--load-timeout', type=int, default=900)
    a = ap.parse_args()
    cfg = C.load_config()
    C.ensure_dirs(cfg)
    P = C.project_paths(a.project)
    beats = C.load_beats(a.project)
    segs = beats.get('kimodo', {}).get('segments', [])
    if not segs:
        print('[embed] no kimodo.segments in beats.json: nothing to embed (MotionBricks-only project)')
        return
    ids = [x['id'] for x in segs]
    if len(set(ids)) != len(ids):
        raise SystemExit(f'[embed] duplicate segment ids in beats.json: {ids}')
    shared = Path(cfg['cache_root']) / 'text-embeddings'
    shared.mkdir(parents=True, exist_ok=True)
    items = []
    for s in segs:
        text = norm_text(s['text'])
        quant = cfg.get('encoder_quant', '')
        items.append(dict(id=s['id'], text=text, sha=C.sha(text, quant), path=str(shared / f'{C.sha(text, quant)}.npy')))
    missing = [it for it in items if a.force or not Path(it['path']).exists()]
    started = None
    t0 = time.time()
    if missing:
        import numpy as np
        port = int(cfg.get('encoder_port', 9561))
        had_server = port_open(port)
        if not had_server:
            need = cfg.get('min_free_gpu_mib_encoder', 6500)
            if not C.wait_for_gpu(need, tries=12, pause=20):
                raise SystemExit(f'[embed] GPU has less than {need} MiB free (another job?). Stopped; retry later. Nothing was started.')
            env = C.build_env(cfg, a.project)
            P['logs'].mkdir(parents=True, exist_ok=True)
            logf = open(P['logs'] / 'textencoder.log', 'ab')
            started = subprocess.Popen([C.python_for(cfg, 'kimodo'), '-u', '-B', str(C.SCRIPTS / '_encoder_server.py')], env=env, cwd=cfg['kimodo_repo'],
                                       stdout=logf, stderr=subprocess.STDOUT)
            print(f'[embed] encoder server starting (pid {started.pid}); loading takes about 2 minutes in 4-bit', flush=True)
        try:
            from gradio_client import Client
            deadline = time.time() + a.load_timeout
            client = None
            while time.time() < deadline:
                if started is not None and started.poll() is not None:
                    raise SystemExit('[embed] encoder server exited early; see logs/textencoder.log (out of memory? close GPU-heavy apps)')
                if port_open(port):
                    try:
                        client = Client(f'http://127.0.0.1:{port}', verbose=False)
                        break
                    except Exception:
                        pass
                time.sleep(3)
            if client is None:
                raise SystemExit('[embed] encoder did not come up in time')
            print(f'[embed] encoder ready after {time.time() - t0:.0f}s', flush=True)
            for it in missing:
                r = client.predict(text=it['text'], filename=f"{it['sha']}.npy", api_name='/DemoWrapper')
                arr = np.load(Path(r[0]['value']), allow_pickle=False)
                assert arr.ndim == 2 and arr.shape[1] == 4096 and np.isfinite(arr).all(), arr.shape
                np.save(it['path'], arr)
                print('EMBEDDED', it['id'], arr.shape, flush=True)
        finally:
            if started is not None:
                kill_tree(started)
                print('[embed] encoder server stopped (GPU freed)', flush=True)
    import numpy as np
    for it in items:
        arr = np.load(it['path'], allow_pickle=False)
        it['shape'] = list(arr.shape)
    P['emb'].mkdir(parents=True, exist_ok=True)
    (P['emb'] / 'manifest.json').write_text(json.dumps(items, indent=1), encoding='utf-8')
    print(f'EMBED_DONE {len(items)} prompts, {len(missing)} newly embedded, {time.time() - t0:.0f}s', flush=True)


if __name__ == '__main__':
    main()
