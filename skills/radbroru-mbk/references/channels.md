# Radbro channels (mapping v2 "direct")

Source of truth: `app/src/character/acting/actingPose.js` (`createActing(...).pose(ch)`) and `scripts/mbk_rig.py` (same maths in Python).
Every angle is the REAL joint rotation in **radians** (gain 1.0). Positions are in **rig metres** (the scene multiplies by `stage.scale`, 0.95 in the
existing scenes). The player samples linearly between samples: sample `i` is at `t = i / fps`.

## Frame of reference ("start frame" / group space)
`+x` = his LEFT, `+y` = up, `+z` = forward (the way he faces at t = 0). Rotations use three.js Euler orders (listed per row). `+yaw` turns him to his left.

## Core channels (38 + `ground`)

| channel | drives (GLB node) | axis / Euler order | + means | rest (all-zero pose = rig A-pose) | limit used by the guard |
|---|---|---|---|---|---|
| `rootX`, `rootY`, `rootZ` | actor position | translate in the start frame | left / up / forward | 0. `rootY` = hip height relative to standing (crouch < 0, jump > 0). NOTE: the retarget does NOT carry SOMA's hip height; a jump or a float needs `rootY` + `ground` keys | free |
| `rootYaw`, `rootPitch`, `rootRoll` | actor rotation, order **YXZ** | y, x, z | yaw: turn left; pitch: lean forward; roll: tilt about the forward axis | 0 | pitch ±1.6, roll ±1.2 |
| `pelvisRoll` (optional) | added to actor roll | z | tilt | 0 | – |
| `bodyBob` (optional) | added to `rootY` | y | up | 0 | – |
| `torsoPitch`, `torsoYaw`, `torsoRoll` | `TorsoPivot`, order **XYZ** | x, y, z | bend forward at the waist; turn left; roll | 0 | -0.8..1.2, ±1.2, ±0.7 |
| `headPitch`, `headYaw`, `headRoll` | `HeadPivot`, order **YXZ** | x, y, z | **looks DOWN**, `-` looks up; turn left; roll | 0 | -1.1..1.2, ±1.6, ±0.6 |
| `leftArmForward`, `rightArmForward` | `Sleeve_L/R` (shoulder) rotation **x = -value**, order **XZY** | x | arm swings forward / up | 0 | -0.8..2.9 |
| `leftArmSpread`, `rightArmSpread` | `Sleeve_L/R` rotation **z = side * value** (side: left +1, right -1) | z | arm out to the side. **0 = arm 20 deg out of the A-pose; -0.35 = hanging against the seam; 1.22 = horizontal; 2.4 = overhead** | relaxed hanging: -0.30 | -1.3..2.6 |
| `leftArmTwist`, `rightArmTwist` | `Sleeve_L/R` rotation **y = side * value** | y (the arm's own axis) | rig mirrors it per side: EQUAL values on both sides = mirror-symmetric arms | 0 | ±1.4 |
| `leftElbowBend`, `rightElbowBend` | `Elbow_L/R` rotation **x = -value** | x | forearm flexes forward | relaxed: 0.14 | 0..2.3 |
| `leftWristPitch`, `rightWristPitch` | `Wrist_L/R` rotation x | x | hand tips (a fist/mitten = ~0.45) | 0 | ±1.2 |
| `leftWristRoll`, `rightWristRoll` | `Wrist_L/R` rotation z | z | hand rolls | 0 | ±1.2 |
| `leftShrug`, `rightShrug` | `Sleeve_L/R` position y (+ value) | metres | shoulder up | 0 | -0.05..0.15 |
| `leftHunch`, `rightHunch` | `Sleeve_L/R` position x (- side * value) | metres | shoulder in toward the chest | 0 | -0.05..0.12 |
| `leftLegSwing`, `rightLegSwing` | `Leg_L/R` rotation **x = -value** | x | thigh swings forward | 0 | -1.2..1.5 |
| `leftLegSpread`, `rightLegSpread` | `Leg_L/R` rotation **z = side * value** | z | thigh out sideways | 0 | -0.1..0.5 |
| `leftKneeBend`, `rightKneeBend` | `Knee_L/R` rotation x | x | calf trails back (knee bends) | 0 | 0..2.1 |
| `leftFootPitch`, `rightFootPitch` | `Ankle_L/R` rotation x | x | toes down | 0 | -0.9..1.5 |
| `leftFootYaw`, `rightFootYaw` | `Ankle_L/R` rotation **y = side * value** | y | toe turns out | 0 | ±1.0 |
| `ground` | scene logic | weight 0..1 | 1 = the player re-plants the LOWEST sole / toe / heel on the pad (y = 0.010) every frame; 0 = `rootY` is the real height (airborne) | 1 | – |

Scene-specific extras that may exist in a story (ignored by the generic pipeline, the player reads them only in that scene): `legIK` (1 while planted-foot IK solved the legs),
`floatCanX/Y/Z`, `floatCanRX/RZ`, `canTiltX` (props of example story 1: see examples.md).

## THE SPREAD OFFSET (read this before mixing sources)
- **v2 (this player)**: `ArmSpread = 0` is the rig's A-pose (arm 20 deg out). Hanging naturally = **-0.30 .. -0.35**. Horizontal = 1.22.
- **Old / raw geometric convention** (the old 23-channel `radbro.js` player and `blend.raw_channels`): `0` = hanging straight down, `pi/2 = 1.57` = horizontal.
- The two differ by exactly **0.35**:  `v2 = raw - 0.35`  (`SPREAD_OFFSET = 0.35` in `retarget_soma.py` / `blend.py`). Old scripts wrote `z = spread - 0.35`.
- `retarget_soma.py` solves the arm on the real rig FK, so it outputs v2 directly: do NOT subtract again. The Kimodo detail layer is a HIGH-PASS of the raw angle, so the offset cancels: do NOT subtract there either.
- Only convert when you take an absolute spread value from an old file (`ascension-natural.json`, `radbro.js` data) or from `raw_channels()`.
- The old player also had damping (0.85 / 0.65 / 0.78) on some channels; v2 has none. Old numbers are not directly comparable.

## Other conventions
- Hands: there are no finger channels or fist morphs. `WristPitch ~0.45`, `WristRoll ~0.15` gives a fist-like tilt; a readable fist is a scene-side squash of the wrist node (see pitfalls #46). Side check: `Wrist_R` is at -x (his right), see pitfalls #45.
- Head mesh bone is scaled 1.12 in the scene (the chibi head); the rig points `MOUTH/EYE/HEADTOP` in `mbk_rig.py` include that factor.
- Rig reach: shoulder -> wrist is about 0.47 rig m; IK pulls out-of-reach targets in to that.
- Joint limits above are what `blend.py` / `author_template.py` clip to and what `check_story.py` fails on. Rig-measured numbers (`TORSO`, `SLEEVE`, `ELBOW`, ...) live in `mbk_rig.py`.
- Euler gimbal: with the shoulder order XZY, `ArmForward` and `ArmTwist` turn about nearly the same axis when `ArmSpread ~ 1.57` (arm horizontal). Tiny pose changes there can look like big channel swings; see pitfalls.md (overhead arm branch flip).
