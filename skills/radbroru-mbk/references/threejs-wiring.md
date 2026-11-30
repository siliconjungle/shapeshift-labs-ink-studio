# Loading story.json into a Three.js scene (the existing Radbro player pattern)

The Radbro app already has the player; copy its pattern, do not invent a new one:
`character/radbro.js` (loader: `createRadbro()` -> `rb.group`, `rb.bones`, `rb.face`, `rb.soleHeight()`, `rb.updateAnchors()`),
`character/acting/actingPose.js` (`createActing(rb, motion)` -> `{ sample, pose, names, anchors }`) and a scene that uses both. The GLB is `radbro-natural.glb` (not shipped with this skill).

## What the player does each frame
1. `acting.sample(t, ch, twos)` writes `ch[name]` = linear interpolation between the two samples around `t` (wraps at `duration`; `twos` holds poses for 2 frames at 30 fps).
   A story with `loops: false` snaps from its last sample back to its first at the wrap: only loop stories that are meant to loop.
2. `acting.pose(ch)` sets the bones from the channels (axis / sign table in channels.md): actor position + rotation (order YXZ), torso (XYZ), head (YXZ), shoulders (XZY, x = -forward,
   y = side*twist, z = side*spread), elbows, wrists, legs, knees, ankles, shoulder shrug / hunch. Then with `ground` > 0 it moves the actor up/down so the LOWEST sole sits on the pad
   (`FEET_Y = 0.010`) with weight `ground`.
3. The scene calls `rb.face.show(hold(motion.cues.expression, t))` (an unknown face name THROWS) and `rb.updateAnchors()` (chest, head, hands, feet world points for effects; `acting.anchors(rb.anchors)` fills the extra anchors the effects use).

## Minimal snippet
```js
import * as THREE from 'three';
import { createRadbro } from '../character/radbro.js';
import { createActing } from '../character/acting/actingPose.js';

const S = {};                                           // scene state
const hold = (track, t) => { let v = track[0][1]; for (const k of track) { if (k[0] <= t) v = k[1]; else break; } return v; };

export async function setup(ctx) {
  const rb = await createRadbro();                       // loads the Radbro GLB
  rb.group.position.set(0, 0, 0);                        // where the START FRAME sits in the world (between his feet)
  rb.group.rotation.y = Math.PI;                         // which way +z (forward) points in the world
  rb.group.scale.setScalar(0.95);                        // stage scale (rig metres -> world metres)
  rb.bones.head.scale.setScalar(1.12);                   // the chibi head, as in the existing scenes
  ctx.scene.add(rb.group);
  const motion = await (await fetch('/radbro/motion/my-action/story.json?v=' + Date.now())).json();
  Object.assign(S, { rb, motion, acting: createActing(rb, motion), ch: {} });
}

export function update(ctx, t) {                        // pure function of t: no Date.now(), no Math.random()
  const { rb, motion, acting, ch } = S;
  const tt = ((t % motion.duration) + motion.duration) % motion.duration;
  acting.sample(tt, ch);                                 // add `true` as 3rd argument for "on twos"
  acting.pose(ch);
  rb.face.show(hold(motion.cues.expression, tt));
  rb.updateAnchors();
  acting.anchors(rb.anchors);                            // world places the effects follow (hands, head, feet, pelvis ...)
}
```
Put the file at `<app>/public/radbro/motion/<action>/story.json` (`python -B scripts/mbk.py story --project <work folder> --out <that path>`); the dev server serves it as `/radbro/motion/<action>/story.json`.

## Rules for scenes
- Everything is a pure function of `t` (frame-exact recording). The clip loops at `motion.duration`.
- The group's rotation / position fix the START FRAME; story channels move him inside it. Change the stage, not the story, to move him around the set.
- Stage props are scene code keyed on `cues`; the skill does not generate them.

## Quick preview without a scene: `templates/preview.html`
A single static page (Three.js from a CDN import map, version pinned to the one the Radbro app uses) that loads a `story.json` and YOUR Radbro GLB, with a scrub slider, play / pause, "on twos", loop, the face and the action name at the playhead. It uses the same pose maths as `actingPose.js`; the sole height is approximated from the ankle nodes, so crouches are grounded almost, not exactly, as in the player. No GLB is shipped.
1. Copy `preview.html` next to the story (e.g. into the work folder) and put a copy of the GLB there too (keep it out of git: `*.glb` is ignored).
2. Serve the folder on localhost (with the cache variables of `setup_env` set so nothing lands on C:):
   `python -B -m http.server 8899 --bind 127.0.0.1` run inside that folder.
3. Open `http://127.0.0.1:8899/preview.html?story=story.json&glb=radbro.glb` (add `&t=1.2` to freeze at 1.2 s). Or open the file directly and pick the two files with the buttons.
Keys: space = play / pause, left / right = one sample. It is a judging aid for a NEW action; the real scene is still the final test.
