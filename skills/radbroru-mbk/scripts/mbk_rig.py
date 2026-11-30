"""Radbro rig kinematics, IK and keyframe curves (numpy only). One module so every stage uses the SAME maths as the player.

MAPPING v2 ("direct") = app/src/character/acting/actingPose.js: every angle channel is the real joint rotation in radians.
  All points are in the START FRAME ("group space"): x = his left, y up, z = forward, rig metres (the scene scales them by stage.scale).
  Rig numbers (TORSO, SLEEVE, ELBOW, ...) are measured from radbro-natural.glb; they are the SAME numbers the player's bones have.
Contents: rotation helpers, arm / leg / head chains, damped least-squares IK (gn, solve_arm, solve_leg, solve_foot), Curve (keyframes with
per-segment feel), channel list + joint limits, Radbro-FK points for the guard.
"""
from __future__ import annotations
import numpy as np


# ---------------------------------------------------------------- rotations (three.js Euler orders)
def Rx(a):
    c, s = np.cos(a), np.sin(a); return np.array([[1, 0, 0], [0, c, -s], [0, s, c]])
def Ry(a):
    c, s = np.cos(a), np.sin(a); return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])
def Rz(a):
    c, s = np.cos(a), np.sin(a); return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])
def Rxyz(x, y, z): return Rx(x) @ Ry(y) @ Rz(z)    # three.js 'XYZ' (torso, wrists)
def Ryxz(x, y, z): return Ry(y) @ Rx(x) @ Rz(z)    # three.js 'YXZ' (actor root, head)
def Rxzy(x, y, z): return Rx(x) @ Rz(z) @ Ry(y)    # three.js 'XZY' (shoulders: twist about the arm's own axis first, then spread, then swing)


# ---------------------------------------------------------------- rig constants (rig metres)
TORSO = np.array([0, 0.85, 0.0])
SLEEVE = {'left': np.array([0.152, 0.375, 0.016]), 'right': np.array([-0.152, 0.375, -0.016])}
ELBOW = {'left': np.array([0.072, -0.2, 0.011]), 'right': np.array([-0.072, -0.2, -0.01])}
WRIST = {'left': np.array([0.064, -0.174, 0.016]), 'right': np.array([-0.076, -0.174, 0.001])}
HEAD = np.array([0, 0.448, 0.0])
HIP = {'left': np.array([0.1, 0.75, 0]), 'right': np.array([-0.1, 0.75, 0])}
KNEE = {'left': np.array([0.013, -0.32, -0.018]), 'right': np.array([-0.013, -0.32, -0.018])}
ANKLE = {'left': np.array([-0.013, -0.33, 0.018]), 'right': np.array([0.013, -0.33, 0.018])}
GRIP = np.array([0.0, -0.09, 0.035])      # palm / can centre in wrist space
TIP = np.array([0.0, -0.178, 0.0])        # finger tips
KNUCKLE = np.array([0.0, -0.14, 0.04])
MOUTH = np.array([0, 0.085, 0.16]) * 1.12  # head pivot space (the head bone is scaled 1.12 in the scene)
HEADTOP = np.array([0, 0.344, 0.0]) * 1.12
EYE = np.array([0, 0.19, 0.15]) * 1.12
SOLE_DROP = 0.1                           # ankle -> sole
FEET_Y = 0.010                            # the player puts the lowest sole here (rig m) while ground = 1
SGN = {'left': 1, 'right': -1}
REACH = 0.47                              # rig arm reach from the shoulder (an out-of-reach target is pulled in to this)

# ---------------------------------------------------------------- channels
ROOT = ['rootX', 'rootY', 'rootZ', 'rootYaw', 'rootPitch', 'rootRoll']
BODY = ['torsoPitch', 'torsoYaw', 'torsoRoll', 'headPitch', 'headYaw', 'headRoll']
PER_SIDE = ['ArmForward', 'ArmSpread', 'ArmTwist', 'ElbowBend', 'WristPitch', 'WristRoll', 'Shrug', 'Hunch', 'LegSwing', 'LegSpread', 'KneeBend', 'FootPitch', 'FootYaw']
OPTIONAL = ['pelvisRoll', 'bodyBob', 'ground', 'legIK']
ALL_CHANNELS = ROOT + BODY + [s + n for s in ('left', 'right') for n in PER_SIDE]     # the 38 core channels of the v2 player (plus 'ground' = 39 in cathedral-draw)
# Hard joint limits (derived from the two real stories' ranges + margin; LegSwing 1.75 because an approved deep knee tuck reaches 1.64) (rad; Shrug / Hunch / root* in rig metres or free). The guard fails a story that leaves them; blend/author clip to them.
LIMITS = {'ArmSpread': (-1.3, 2.6), 'ElbowBend': (0.0, 2.3), 'KneeBend': (0.0, 2.1), 'LegSpread': (-0.1, 0.5), 'ArmForward': (-0.8, 2.9), 'ArmTwist': (-1.4, 1.4),
          'LegSwing': (-1.2, 1.75), 'WristPitch': (-1.2, 1.2), 'WristRoll': (-1.2, 1.2), 'FootPitch': (-0.9, 1.5), 'FootYaw': (-1.0, 1.0),
          'Shrug': (-0.05, 0.15), 'Hunch': (-0.05, 0.12)}
BODY_LIMITS = {'torsoPitch': (-0.8, 1.2), 'torsoYaw': (-1.2, 1.2), 'torsoRoll': (-0.7, 0.7), 'headPitch': (-1.1, 1.2), 'headYaw': (-1.6, 1.6), 'headRoll': (-0.6, 0.6),
               'rootPitch': (-1.6, 1.6), 'rootRoll': (-1.2, 1.2)}


def limit_for(name):
    if name in BODY_LIMITS:
        return BODY_LIMITS[name]
    for suf, lim in LIMITS.items():
        if name.endswith(suf):
            return lim
    return None


def clip_limits(ch: dict) -> dict:
    for n in list(ch):
        lim = limit_for(n)
        if lim:
            ch[n] = np.clip(ch[n], *lim)
    return ch


KNOWN_CHANNELS = set(ALL_CHANNELS + OPTIONAL)
FACE_NAMES = ('neutral', 'happy', 'annoyed', 'worried', 'skeptical', 'sleepy', 'surprised', 'shocked', 'blink_half', 'blink_closed',
              'talk_shut', 'talk_square', 'talk_wide', 'talk_oh')       # the 14 tiles of radbroFace.js: an unknown name THROWS in the scene


def check_channel_names(names, where):
    bad = [n for n in names if n not in KNOWN_CHANNELS]
    if bad:
        raise SystemExit(f'[mbk] {where}: unknown channel name(s) {bad}. Valid: {sorted(KNOWN_CHANNELS)}')


# ---------------------------------------------------------------- chains (same as actingPose.js)
def actor_T(ch):
    R = Ryxz(ch.get('rootPitch', 0), ch.get('rootYaw', 0), ch.get('rootRoll', 0) + ch.get('pelvisRoll', 0))
    p = np.array([ch.get('rootX', 0), ch.get('rootY', 0) + ch.get('bodyBob', 0), ch.get('rootZ', 0)])
    return R, p

def torso_R(ch): return Rxyz(ch.get('torsoPitch', 0), ch.get('torsoYaw', 0), ch.get('torsoRoll', 0))

def arm_chain(ch, side):
    """actor-frame points: shoulder, elbow, wrist, grip, tip, knuckle and the rotations Rw / Re / Rs"""
    s = SGN[side]; k = side
    Rt = torso_R(ch)
    sl = SLEEVE[side].copy(); sl[0] -= s * ch.get(k + 'Hunch', 0); sl[1] += ch.get(k + 'Shrug', 0)
    sh = TORSO + Rt @ sl
    Rs = Rt @ Rxzy(-ch.get(k + 'ArmForward', 0), s * ch.get(k + 'ArmTwist', 0), s * ch.get(k + 'ArmSpread', 0))
    el = sh + Rs @ ELBOW[side]
    Re = Rs @ Rx(-ch.get(k + 'ElbowBend', 0))
    wr = el + Re @ WRIST[side]
    Rw = Re @ Rxyz(ch.get(k + 'WristPitch', 0), 0, ch.get(k + 'WristRoll', 0))
    return dict(shoulder=sh, elbow=el, wrist=wr, grip=wr + Rw @ GRIP, tip=wr + Rw @ TIP, knuckle=wr + Rw @ KNUCKLE, Rw=Rw, Re=Re, Rs=Rs)

def head_chain(ch):
    Rt = torso_R(ch); hp = TORSO + Rt @ HEAD
    Rh = Rt @ Ryxz(ch.get('headPitch', 0), ch.get('headYaw', 0), ch.get('headRoll', 0))
    return dict(pivot=hp, mouth=hp + Rh @ MOUTH, top=hp + Rh @ HEADTOP, eye=hp + Rh @ EYE, R=Rh)

def leg_chain(ch, side):
    s = SGN[side]; k = side
    Rl = Rxyz(-ch.get(k + 'LegSwing', 0), 0, s * ch.get(k + 'LegSpread', 0))
    hip = HIP[side]; kn = hip + Rl @ KNEE[side]
    Rk = Rl @ Rx(ch.get(k + 'KneeBend', 0))
    an = kn + Rk @ ANKLE[side]
    Ra = Rk @ Rxyz(ch.get(k + 'FootPitch', 0), s * ch.get(k + 'FootYaw', 0), 0)
    return dict(hip=hip, knee=kn, ankle=an, Ra=Ra, sole=an + Ra @ np.array([0, -SOLE_DROP, 0]),
                toe=an + Ra @ np.array([0, -SOLE_DROP, 0.19]), heel=an + Ra @ np.array([0, -SOLE_DROP, -0.1]))

def to_group(ch, p):
    R, t = actor_T(ch); return R @ p + t

def frame_ch(chs: dict, i: int) -> dict:
    return {n: chs[n][i] for n in chs}


def lowest_point_y(ch):
    """lowest sole / toe / heel height (group space, before the player's ground adjust), rig m"""
    R, p = actor_T(ch); lo = 9.0
    for s in ('left', 'right'):
        L = leg_chain(ch, s)
        for k in ('sole', 'toe', 'heel'):
            lo = min(lo, (R @ L[k] + p)[1])
    return lo


def ground_dy(ch):
    """the y shift the PLAYER applies (ground weight) so the lowest sole / toe / heel sits on the pad: (FEET_Y - lowest) * ground"""
    return (FEET_Y - lowest_point_y(ch)) * ch.get('ground', 0.0)


def start_to_actor(ch, p_start):
    """a point given in the START FRAME (x his left, y up, z forward, rig m, after the player's ground re-plant) -> the moving ACTOR frame the arm
    chain works in. The documented IK targets are start-frame points: this is the conversion (the root yaw / pitch / roll / translation and the
    ground adjust are undone)."""
    Ra, pa = actor_T(ch)
    return Ra.T @ (np.asarray(p_start, float) - pa - np.array([0.0, ground_dy(ch), 0.0]))


def actor_to_start(ch, p_actor):
    Ra, pa = actor_T(ch)
    return Ra @ np.asarray(p_actor, float) + pa + np.array([0.0, ground_dy(ch), 0.0])


# ---------------------------------------------------------------- damped least squares IK
def gn(fun, x0, target, lo, hi, prior, lam=0.03, iters=8, damp=1e-3):
    """minimise |fun(x)-target|^2 + lam|x-prior|^2 within bounds (Gauss-Newton, numeric Jacobian)."""
    x = np.clip(np.array(x0, float), lo, hi); n = len(x)
    for _ in range(iters):
        f = fun(x); r = target - f
        J = np.empty((len(f), n)); e = 1e-4
        for j in range(n):
            xp = x.copy(); xp[j] += e; J[:, j] = (fun(xp) - f) / e
        A = J.T @ J + (lam + damp) * np.eye(n); b = J.T @ r + lam * (prior - x)
        step = np.clip(np.linalg.solve(A, b), -0.5, 0.5)
        x = np.clip(x + step, lo, hi)
        if np.abs(step).max() < 1e-5:
            break
    return x, np.linalg.norm(target - fun(x))

ARM_LO = np.array([-0.6, -1.3, -1.2, 0.0]); ARM_HI = np.array([2.9, 2.4, 1.4, 2.3])
LEG_LO = np.array([-1.2, -0.1, 0.0]); LEG_HI = np.array([1.5, 0.5, 2.2])

def solve_arm(ch, side, target, ptype, x0, prior, lam=0.03, alpha=0.0):
    """ch: channels dict at one frame (torso etc.), target in the ACTOR frame. returns (fwd, spread, twist, elbow), error.
    ptype 'grip' | 'tip' | 'wrist'; alpha blends grip -> tip (0 = palm point, 1 = finger tips)."""
    k = side
    def fun(x):
        c = dict(ch); c[k + 'ArmForward'], c[k + 'ArmSpread'], c[k + 'ArmTwist'], c[k + 'ElbowBend'] = x
        a = arm_chain(c, side)
        return a[ptype] + alpha * (a['tip'] - a['grip']) if ptype == 'grip' else a[ptype]
    return gn(fun, x0, target, ARM_LO, ARM_HI, prior, lam=lam, iters=30)

def solve_leg(side, target, x0, prior=None, lam=1e-5):
    """target: ankle in the ACTOR frame. returns (swing, spread, knee), error. Tries several starts when stuck (planted feet must not slide)."""
    k = side
    def fun(x):
        c = {k + 'LegSwing': x[0], k + 'LegSpread': x[1], k + 'KneeBend': x[2]}
        return leg_chain(c, side)['ankle']
    if prior is None:
        prior = np.array([0.0, 0.0, 0.2])
    x, err = gn(fun, x0, target, LEG_LO, LEG_HI, prior, lam=lam, iters=30)
    if err > 0.002:
        for s0 in ([0, 0, 0.3], [0.3, 0.05, 0.7], [-0.3, 0, 0.3], [0.7, 0.1, 1.2], [0.1, 0.2, 0.2], [-0.5, 0.0, 0.8]):
            x2, e2 = gn(fun, np.array(s0, float), target, LEG_LO, LEG_HI, prior, lam=lam, iters=40)
            if e2 < err:
                x, err = x2, e2
            if err < 0.002:
                break
    return x, err

def solve_foot(side, Rbase_world_fn, want_yaw, x0=(0.0, 0.0)):
    """footPitch, footYaw so the sole is level and the toe points along want_yaw (world yaw)."""
    x = np.array(x0, float)
    fwd = np.array([np.sin(want_yaw), 0, np.cos(want_yaw)])
    def res(x):
        Rm = Rbase_world_fn(x[0], x[1])
        up = Rm @ np.array([0, 1, 0]); fw = Rm @ np.array([0, 0, 1]); fw[1] = 0
        n = np.linalg.norm(fw); fw = fw / n if n > 1e-6 else fwd
        return np.concatenate([up - np.array([0, 1, 0]), fw - fwd])
    for _ in range(8):
        r = res(x); J = np.empty((6, 2))
        for j in range(2):
            xp = x.copy(); xp[j] += 1e-4; J[:, j] = (res(xp) - r) / 1e-4
        dx = np.linalg.solve(J.T @ J + 1e-4 * np.eye(2), -J.T @ r)
        x = np.clip(x + np.clip(dx, -0.3, 0.3), [-0.8, -1.0], [1.0, 1.0])
        if np.abs(dx).max() < 1e-5:
            break
    return x


# ---------------------------------------------------------------- keyframe curves
def _pchip_tangents(t, v):
    n = len(t); h = np.diff(t); d = np.diff(v) / h; m = np.zeros(n)
    for i in range(1, n - 1):
        if d[i - 1] * d[i] > 0:
            w1 = 2 * h[i] + h[i - 1]; w2 = h[i] + 2 * h[i - 1]
            m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i])
    return m


class Curve:
    """Keyframes with per-segment feel. Row = (t, value) or (t, value, mode). mode describes the move INTO that key:
      'f' flow (monotone cubic through the keys, default)   'e' ease in/out (rests at both ends)   'o' ease-out (fast start, soft landing)
      'i' ease-in (slow start, fast arrival)   'l' linear   ('s', freq_hz, zeta) damped spring step (snap with overshoot, settles on the key)
      'h' hold the old value until the key, then snap
    loop=<seconds> makes it periodic over that length (first value repeated at the end); loop=None just clamps (holds first / last value)."""
    def __init__(self, rows, default_mode='f', loop=None, span=None):
        rows = [(float(r[0]), float(r[1]), (tuple(r[2]) if isinstance(r[2], list) else r[2]) if len(r) > 2 else default_mode) for r in rows]   # list modes (JSON) -> tuples
        rows.sort(key=lambda r: r[0])
        self.loop = loop
        if loop:
            if rows[0][0] > 0:
                rows.insert(0, (0.0, rows[0][1], 'f'))
            if rows[-1][0] < loop:
                rows.append((loop, rows[0][1], 'f'))
            else:
                rows[-1] = (loop, rows[0][1], rows[-1][2])
        elif len(rows) == 1:
            rows.append((rows[0][0] + 1.0, rows[0][1], 'f'))
        self.t = np.array([r[0] for r in rows]); self.v = np.array([r[1] for r in rows]); self.mode = [r[2] for r in rows]
        n = len(self.t)
        if loop and n > 2:
            tt = np.concatenate([[self.t[-2] - loop], self.t, [self.t[1] + loop]]); vv = np.concatenate([[self.v[-2]], self.v, [self.v[1]]])
            m = _pchip_tangents(tt, vv)[1:-1]
        elif n > 2:
            m = _pchip_tangents(self.t, self.v)
        else:
            m = np.zeros(n)
        for i in range(1, n - 1):
            if self.mode[i] != 'f' or self.mode[i + 1] != 'f':
                m[i] = 0.0
        if n > 1 and (self.mode[n - 1] != 'f' or self.mode[1] != 'f'):
            m[0] = m[-1] = 0.0
        if not loop:
            m[0] = m[-1] = 0.0
        self.m = m

    def __call__(self, x):
        x = np.asarray(x, float)
        if not self.loop:
            xc = np.clip(x, self.t[0], self.t[-1])
        else:
            xc = x
        out = np.empty_like(x)
        idx = np.clip(np.searchsorted(self.t, xc, side='right') - 1, 0, len(self.t) - 2)
        for k in np.unique(idx):
            sel = idx == k; t0, t1 = self.t[k], self.t[k + 1]; v0, v1 = self.v[k], self.v[k + 1]; mode = self.mode[k + 1]
            h = t1 - t0; u = (xc[sel] - t0) / h
            if mode == 'f':
                u2, u3 = u * u, u * u * u
                out[sel] = (2 * u3 - 3 * u2 + 1) * v0 + (u3 - 2 * u2 + u) * h * self.m[k] + (-2 * u3 + 3 * u2) * v1 + (u3 - u2) * h * self.m[k + 1]
            elif mode == 'e': out[sel] = v0 + (v1 - v0) * (u ** 3 * (u * (u * 6 - 15) + 10))
            elif mode == 'o': out[sel] = v0 + (v1 - v0) * (1 - (1 - u) ** 3)
            elif mode == 'i': out[sel] = v0 + (v1 - v0) * (u ** 3)
            elif mode == 'l': out[sel] = v0 + (v1 - v0) * u
            elif mode == 'h': out[sel] = np.where(u >= 1, v1, v0)
            elif isinstance(mode, tuple) and mode[0] == 's':
                f, z = mode[1], mode[2]; w = 2 * np.pi * f; wd = w * np.sqrt(1 - z * z); tau = u * h
                step = 1 - np.exp(-z * w * tau) * (np.cos(wd * tau) + z * w / wd * np.sin(wd * tau))
                b = np.clip((u - 0.6) / 0.4, 0, 1); b = b ** 3 * (b * (b * 6 - 15) + 10)     # settle onto the key with zero velocity
                out[sel] = v0 + (v1 - v0) * (step * (1 - b) + b)
            else:
                raise ValueError(f'unknown curve mode {mode!r}')
        return out


def spring_follow(x, dt, freq, zeta):
    """second-order lag of signal x (overlap / follow-through)"""
    w = 2 * np.pi * freq; y = np.empty_like(x); p = x[0]; v = 0.0
    for i in range(len(x)):
        a = w * w * (x[i] - p) - 2 * zeta * w * v; v += a * dt; p += v * dt; y[i] = p
    return y

def smooth(a, b, x):
    u = np.clip((x - a) / (b - a), 0, 1); return u * u * (3 - 2 * u)

def window(T, t0, t1, t2, t3):
    """0 -> 1 over t0..t1 (smoothstep), 1 until t2, back to 0 over t2..t3"""
    return smooth(t0, t1, T) * (1 - smooth(t2, t3, T))
