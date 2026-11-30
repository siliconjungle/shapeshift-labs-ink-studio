# Worked examples (current state of the two stories this pipeline was built from)

## Example story 1: a 21.8 s hand-keyed performance (version "r9k")
- **What it is**: a deadpan schoolboy at a vending machine: coin, button presses, a punch, giving up, a ki charge, a flight with a powered-up form, catching a can, a landing, a sip, a toss, reaching for another coin; it loops (the last frame is the first).
- **Format**: `story.json`, 60 fps, **48 channels** applied by `actingPose.js` (the 38 core channels + `ground` + `pelvisRoll`, `bodyBob`, `legIK` + scene props `floatCan*`, `canTiltX`); `cues` carry expressions, a coin track, a can track, named beats and per-foot step windows; `anchors` for effects.
- **18 hand-keyed actions** (each its own block with its own keys, hand IK targets and foot steps; blocks meet at shared hand-off poses): `coin`, `press`, `punch`, `give_up`, `turn_to_camera`, `ki_charge`, `launch`, `christ` (arms-wide float), `tuck`, `burst`, `catch` / force-pull, `hold_can`, `descent`, `landing`, `deadpan`, `deadpan_sip`, `toss_can`, `reach_coin`.
- **How the numbers were made**: keys + OFFLINE arm IK (hands on a slot, a button, a can) and planted-foot leg IK on the real rig kinematics (`mbk_rig.py` is the same maths), then procedural life (breathing, a frame-locked ki-charge shake, landing ring-out).
- **Kimodo**: used ONLY as a high-pass "detail" layer (seed 281128, text-conditioned, cached embeddings): everything faster than ~0.6 s of six generated segments, time-warped onto the story windows with per-channel gains, and **muted** on the punch (2.85 - 4.7 s) and the toss (18.3 - 19.3 s), where authored contacts must not be disturbed.
- **MotionBricks: not used.** It softens the snappy anime holds and snaps, and needs a TensorRT build.
- **Rig fact**: the Radbro rig has NO finger bones (mitten hands): a fist is a wrist angle.
- **What the guard finds in it today** (measured on the earlier 20 s copy of the story file, r9h; the r9k 21.8 s version was not re-measured; strict thresholds, with the story's declared snaps listed): everything passes except `8 ground`: at lift-off (8.13 - 8.23 s) the lowest sole sinks up to 9.7 cm below the floor because `ground` fades faster than `rootY` rises (see pitfalls.md #38). Foot drift on planted feet sits at the 1.0 cm limit.

## Example story 2: a 14 s Kimodo + MotionBricks iaido-style draw
- **What it is**: a sideways stance, a strained slow sword draw, one violent slash with a hit-stop, a long held crouch, a rise and a wrist flick, back to the stance (loops).
- **Format**: `story.json`, 60 fps, 39 channels (38 core + `ground`), expression / beats / actions cues (no units / axes / anchors: still valid for the player).
- **Pipeline**: Kimodo multi-prompt (5 segments, text-conditioned, seed 22) -> three MotionBricks IN-BETWEENS toward target poses (wind-up -> slash, slash -> crouch, flick -> stance; 50 / 26 / 50 frames) -> a timeline that time-scales and ping-pong-holds the sources (SOMA space, 60 fps) -> retarget -> anime gains (coil, deep crouch, strain) + hand IK (left hand on an invisible scabbard, right hand on the blade path) + tremor + hit-stop + loop ease.
- **What the guard finds in it today** (with its slash declared fast): a right-arm solution flip at ~9.9 s (and at the loop seam), 8.6 cm of foot drift in the last 2 s, and hands up to 5.6 cm inside the torso capsule during the draw (the scabbard-hip hold). They are real findings, not guard errors.

## Lessons both stories share
- Kimodo for the life of the body, hand keys + IK for everything the viewer must read, MotionBricks for transitions between poses you already have.
- Keep a list of ACTIONS with a source for each; never fix a clip as a whole.
- Fixed effect beats (hit, burst, catch) are inputs, not outputs: the body must hit them.
