# story.json schema (what `write_story.py` writes and the Radbro player reads)

Reference stories: a 20 s hand-keyed story ("example story 1", 48 channels) and a 14 s Kimodo + MotionBricks story ("example story 2", 39 channels); see examples.md. The player is
`createActing(rb, motion)` in `app/src/character/acting/actingPose.js`; it only NEEDS `channels`, `fps`, `duration` (and scenes read `cues.expression`).
Everything else is documentation, scene cues and anchors.

```jsonc
{
  "title": "Example action",                 // string
  "version": 1,
  "fps": 60,                               // samples per second (the existing scenes use 60)
  "duration": 20.0,                        // seconds; loop length
  "samples": 1201,                         // = duration * fps + 1; sample i is at t = i / fps
  "loops": true,                           // true: the LAST sample (t = duration) equals sample 0
  "mapping": "v2-direct (see app/src/character/acting/actingPose.js): ...",
  "units": { "angles": "radians", "positions": "metres in RIG units (the scene scales by stage.scale)", "time": "seconds; sample i is at i/fps; ..." },
  "axes": { "root": "...", "torso": "...", "head": "...", "arms": "...", "legs": "..." },   // plain-words axis notes (see channels.md)
  "stage": { "scale": 0.95, "faceOffset": 0.89, "faceYawWorld": 2.10, "machine": {...} },  // OPTIONAL, scene-specific; copied from beats.json "stage"
  "channels": {                            // name -> array of `samples` numbers (5 decimals). 38 core channels + "ground" (39 in all) (see channels.md)
    "rootX": [0.0, ...], "rootY": [...], "torsoPitch": [...], "leftArmSpread": [...], "ground": [1, 1, ...]
  },
  "cues": {
    "expression": [[0, "neutral"], [1.55, "blink_half"], ...],   // [[t, face tile name], ...] sorted by t; the scene does hold(track, t)
    "beats": { "hit": 4.9, "fast": [[4.8, 5.1]] },               // named times the scene effects key on; "fast" = windows the guard lets snap
    "actions": [["coin", 0.0, 1.95], ["press", 1.95, 3.35]],      // [name, t0, t1] one per action block
    "steps": { "left": [[5.26, 5.5, "turn_to_camera"]], "right": [...] }   // OPTIONAL: foot-move windows (feet are free to move; planted otherwise)
    // any scene cue tracks (e.g. "coin", "can") are copied from beats.json cues as they are
  },
  "anchors": {                             // OPTIONAL, for effects: start-frame rig metres at fps/2
    "fps": 30.0, "note": "start frame, rig metres; derive world = group.localToWorld",
    "rootBase": [[x,y,z], ...], "footL": [...], "footR": [...], "chest": [...], "headTop": [...], "handL": [...], "handR": [...], "mouth": [...]
  },
  "sources": { "authored": "...", "kimodo": { "model": "...", "conditioning": "text (cached LLM2Vec embeddings), 2 segments, seed 7, 100 steps" }, "motionbricks": { "model": "...", "clips": [...] } }
}
```

Face tiles (`cues.expression` values): exactly these 14, **an unknown name THROWS in the scene** (the guard FAILs it):
`neutral, happy, annoyed, worried, skeptical, sleepy, surprised, shocked, blink_half, blink_closed, talk_shut, talk_square, talk_wide, talk_oh`.

## Differences between the two example stories (both valid for the player)
| | example story 1 | example story 2 |
|---|---|---|
| top-level keys | title, version, fps, duration, samples, loops, mapping, **units, axes, stage**, channels, cues, **anchors**, sources | title, version, fps, duration, samples, loops, mapping, channels, cues, sources |
| channels | 48 (38 core + ground, pelvisRoll, bodyBob, legIK, floatCan*, canTiltX) | 39 (38 core + ground) |
| `ground` | array of 0 / 1 weights (changes while airborne) | array of 1s |

`write_story.py` always writes `units`, `axes`, `anchors` and `ground` (superset of both), `stage` only when `beats.json` has one.

## Rules the player depends on
- Every channel array has exactly `samples` entries; `N = samples - 1`; sampling wraps `t % duration`.
- Unknown / missing channels are read as 0 (`g(ch, k) = ch[k] || 0`), so a partial story still plays, but the guard demands all 38 core channels + ground.
- `twos=1` in the scene URL holds every pose for 2 frames at 30 fps: fast one-frame snaps survive it; sub-frame detail does not.
- Keep `rootX/Z` small unless the scene moves the stage: positions are in the start frame, not world.
