"""SOMA-77 helpers (numpy / scipy only; torch is touched once, to build the skeleton cache).

Kimodo clip format (npz): local_rot_mats [T,77,3,3], root_positions [T,3] metres, posed_joints [T,77,3], fps (30). Y up, +Z forward, +X = his left.
MotionBricks runtime: Z up, local transforms [T,77,7] = pos xyz + quat xyzw in the skeleton's NATIVE joint frames (not the T-pose frames).
Kimodo <-> MotionBricks relation (same as the existing converters):   G_kimodo = C * R_mb * rest^-1 * C^-1,   C = Rx(-90 deg).
"""
from __future__ import annotations
import json
from pathlib import Path
import numpy as np
from scipy.spatial.transform import Rotation as R

C = R.from_euler('x', -90, degrees=True)
_SK = {}


def skeleton(cache_json: str | Path | None = None):
    """(names, parents, offsets). Built once from the kimodo package, then cached as json (cache_root/soma77.json)."""
    if _SK:
        return _SK['v']
    if cache_json is None:
        import mbk_config as MC
        cache_json = Path(MC.load_config()['cache_root']) / 'soma77.json'
    cache_json = Path(cache_json)
    if cache_json.exists():
        d = json.loads(cache_json.read_text())
        v = (d['names'], np.array(d['parents'], int), np.array(d['offsets'], float))
    else:
        from kimodo.skeleton.registry import build_skeleton
        sk = build_skeleton(77)
        parents = sk.joint_parents.cpu().numpy().astype(int)
        neutral = sk.neutral_joints.cpu().numpy().astype(float)
        offsets = neutral.copy()
        for j, p in enumerate(parents):
            if p >= 0:
                offsets[j] -= neutral[p]
        offsets[0] = 0
        names = list(sk.bone_order_names)
        cache_json.parent.mkdir(parents=True, exist_ok=True)
        cache_json.write_text(json.dumps(dict(names=names, parents=parents.tolist(), offsets=offsets.tolist())))
        v = (names, parents, offsets)
    _SK['v'] = v
    return v


def names_ix():
    n, _, _ = skeleton()
    return {x: i for i, x in enumerate(n)}


def load(path):
    """kimodo-format npz -> (q [T,77,4] xyzw, root [T,3] float64)"""
    d = np.load(path)
    L = d['local_rot_mats']
    if L.ndim == 5:
        L = L[0]
    root = d['root_positions']
    if root.ndim == 3:
        root = root[0]
    return R.from_matrix(L.reshape(-1, 3, 3)).as_quat().reshape(len(L), 77, 4), root.astype(float)


def world(q, root):
    """world rotations (list of Rotation per joint) and positions [T,77,3]"""
    _, parents, offsets = skeleton()
    T = len(q)
    P = np.zeros((T, 77, 3))
    W = []
    for j, p in enumerate(parents):
        r = R.from_quat(q[:, j])
        if p < 0:
            P[:, j] = root
            W.append(r)
        else:
            P[:, j] = P[:, p] + W[p].apply(offsets[j])
            W.append(W[p] * r)
    return W, P


def slerp(a, b, t):
    dot = np.sum(a * b, axis=-1, keepdims=True)
    b = np.where(dot < 0, -b, b)
    dot = np.clip(np.abs(dot), 0, 1)
    ang = np.arccos(dot)
    sn = np.sin(ang)
    safe = np.where(sn < 1e-7, 1, sn)
    t = np.asarray(t)
    out = np.where(sn < 1e-7, (1 - t) * a + t * b, np.sin((1 - t) * ang) / safe * a + np.sin(t * ang) / safe * b)
    return out / np.linalg.norm(out, axis=-1, keepdims=True)


def sample(q, root, f):
    """fractional frame(s) f -> (q [n,77,4], root [n,3]); slerp / lerp, clamped to the clip"""
    f = np.clip(np.asarray(f, float), 0, len(q) - 1)
    lo = np.floor(f).astype(int)
    hi = np.minimum(lo + 1, len(q) - 1)
    u = f - lo
    return slerp(q[lo], q[hi], u[:, None, None]), (1 - u[:, None]) * root[lo] + u[:, None] * root[hi]


def save_kimodo_clip(path, q, root, fps=30):
    W, P = world(q, root)
    np.savez(path, local_rot_mats=R.from_quat(q.reshape(-1, 4)).as_matrix().reshape(len(q), 77, 3, 3), root_positions=root, posed_joints=P, fps=fps)


# ---- Kimodo <-> MotionBricks pose conversion (pure numpy / scipy; used by mb_inbetween.py) ----
def world_fk_rot(local_q, parents):
    w = []
    for j, p in enumerate(parents):
        r = R.from_quat(local_q[:, j])
        w.append(r if p < 0 else w[p] * r)
    return w


def kimodo_to_mb(L, root, parents, ref_local, rest_rot):
    """L [T,J,3,3] kimodo locals, root [T,3] -> poses [T,J,7] for MotionBricks (Z-up runtime space).
    ref_local [J,7] = skeleton.reference_local_transforms; rest_rot [J,4] = world rotation of the reference pose (runtime space)."""
    T, J = L.shape[:2]
    G = []
    for j, p in enumerate(parents):
        r = R.from_matrix(L[:, j])
        G.append(r if p < 0 else G[p] * r)
    Wmb = [C.inv() * G[j] * C * R.from_quat(rest_rot[j]) for j in range(J)]
    out = np.zeros((T, J, 7))
    for j, p in enumerate(parents):
        loc = Wmb[j] if p < 0 else Wmb[p].inv() * Wmb[j]
        out[:, j, 3:7] = loc.as_quat()
        out[:, j, :3] = ref_local[j, :3]
    out[:, 0, :3] = C.inv().apply(root)
    return out


def mb_world_to_kimodo(rot_world, pos_root, rest_rot, parents):
    """MotionBricks recorded NPZ (world quats [T,J,4], root pos Z-up) -> kimodo local mats [T,J,3,3] + root (Y up)."""
    T, J = rot_world.shape[:2]
    G = np.zeros((T, J, 3, 3))
    for j in range(J):
        G[:, j] = (C * R.from_quat(rot_world[:, j]) * R.from_quat(rest_rot[j]).inv() * C.inv()).as_matrix()
    L = np.zeros_like(G)
    for j in range(J):
        p = parents[j]
        L[:, j] = G[:, j] if p < 0 else np.einsum('tji,tjk->tik', G[:, p], G[:, j])
    return L, C.apply(pos_root)


def seg_ranges(kimodo_json):
    """{seg id: (start frame, end frame inclusive)} from the kimodo.json that kimodo_generate.py writes"""
    d = json.loads(Path(kimodo_json).read_text())
    return {s['id']: (s['start'], s['end']) for s in d['segments']}


def frame_ref(x, ranges, n_total=None):
    """int | 'end' | {"seg": id, "at": 'start'|'end'|int}  -> absolute frame of the kimodo clip"""
    if isinstance(x, (int, float)):
        return int(x)
    if isinstance(x, dict):
        a, b = ranges[x['seg']]
        at = x.get('at', 'start')
        return a if at == 'start' else b if at == 'end' else a + int(at)
    raise ValueError(f'bad frame reference {x!r}')
