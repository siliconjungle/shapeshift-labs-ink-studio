# radbroru-mbk: make Radbro move (Kimodo + MotionBricks -> story.json)

## What it is
A Claude Code skill plus a set of small scripts. You describe an action in words ("he draws a heavy sword, then crouches"). The scripts:
1. turn your words into numbers (Kimodo's "text brain"),
2. make the body motion with **Kimodo** (text to motion) and, where you want a smooth move between two poses, with **MotionBricks**,
3. squeeze that motion onto Radbro's chibi body,
4. add anime touches (bigger wind-ups, hands placed on points, planted feet),
5. write one file, `story.json`, that the Three.js Radbro player plays,
6. check it for pops, bad joints, sliding feet, sinking into the floor, hands through the body, and say PASS or FAIL.

A new action needs only a new folder with one file in it: `beats.json`.

## What you must install yourself (not included, each under its own licence)
| Thing | Licence found | Notes |
|---|---|---|
| **Kimodo** code (its own Python environment, a "venv") | Apache-2.0 | for the 4-bit text brain it needs a small patch that this repo ships (see "The Kimodo patch") |
| **Kimodo weights** `nvidia/Kimodo-SOMA-RP-v1.2` | NVIDIA Open Model License (commercial use OK; NVIDIA claims no ownership of what you generate) | Hugging Face cache |
| **Text brain**: Llama-3-8B-Instruct + McGill LLM2Vec | Meta Llama 3 Community License (Llama) + MIT (LLM2Vec) | gated on Hugging Face: log in and accept the licence once |
| **MotionBricks** code (its own venv) | Apache-2.0 (code), CC-BY-4.0 (docs) | |
| **MotionBricks models** (the ONNX files inside its repo, run through NVIDIA TensorRT, a GPU engine) | NVIDIA Open Model Agreement | |
| MotionBricks **sample clips** | NVIDIA Sample Data Evaluation License: **testing only, never ship** | **MotionBricks' walk / run / idle ("locomotion") plays these clips inside, so locomotion output is testing-only too** |
| Radbro GLB (3D model) | yours | only needed to look at results |
Full text of what was found: `references/licences.md`. This repo itself is MIT (`LICENSE`). Nothing from the list above is stored in it (no weights, no clips, no outputs).

## Install the skill
1. Keep this folder on a drive that is not C: or D: (for example `F:\...\radbroru-mbk-skill`).
2. First run: `python -B scripts\mbk.py setup` creates `config.json` from `config.example.json`. Open it and replace every placeholder path (`F:/path/to/...`) with the real one. All paths must be absolute and on the same drive (`required_drive`), and **never C: or D:**: every script refuses anything else.
3. Run `python -B scripts\mbk.py setup` again. It checks the drive, the two Python environments, the weights, that the graphics card is seen, the 4-bit patch, TensorRT and free graphics memory. It ends with `OK`, `WARN` (works, read the lines) or `FAIL`.
4. Let Claude find the skill: make a "junction" (a folder shortcut) from Claude's skills folder to this one, once, in PowerShell:
   `New-Item -ItemType Junction -Path "$env:USERPROFILE\.claude\skills\radbroru-mbk" -Target "<full path of this folder>"`
5. Optional self-test (no graphics card needed): `<kimodo python> -B tests\run_tests.py`.

## The Kimodo patch (only if `setup` warns about it)
Stock Kimodo loads its text brain in full precision (about 16 GB): too big for a 16 GB card. `patches/kimodo-4bit.patch` adds an optional 4-bit mode (about 5.5 GB). `python -B scripts\mbk.py patch-kimodo --check` tells you if it would apply; `python -B scripts\mbk.py patch-kimodo` applies it. **This writes into your own Kimodo folder (3 files)**, so it only runs when you run it. `--revert` undoes it. The patch keeps NVIDIA's licence notices (Apache-2.0). Without it you can still use any text that was embedded before.

## The one-line commands
Use full paths. `W` = your work folder, for example `F:\projects\my-action` (it holds `beats.json`). `-B` stops Python from writing cache files.
```
python -B scripts\mbk.py embed    --project W     1. words -> numbers (slow once, ~3 min; skipped if already known)
python -B scripts\mbk.py kimodo   --project W     2. Kimodo makes the motion (~1 min)
python -B scripts\mbk.py mb       --project W     3. MotionBricks in-betweens (~40 s, optional)
python -B scripts\mbk.py retarget --project W     4. fit it to Radbro (~25 s)
python -B scripts\mbk.py blend    --project W     5. anime gains, keys, hand placement (seconds)
python -B scripts\mbk.py author   --project W     5b. your own author.py, if you made one (seconds)
python -B scripts\mbk.py story    --project W     6. write W\story.json  (add --out <path> for a copy, e.g. into the app)
python -B scripts\mbk.py check    --project W     7. PASS / FAIL report on W\story.json
python -B scripts\mbk.py all      --project W     everything above, skipping what did not change
```
Any Python 3 will do for `mbk.py`; it starts the right environment itself and sets every cache folder on your drive. Long steps (`embed`, `all`) take minutes: give them time.
In PowerShell you can also `. scripts\setup_env.ps1` (sets the cache folders in your window) or `& scripts\setup_env.ps1 -Check`.

## Where things go
- `W\beats.json` your input. `W\story.json` the result (always written here; `check` reads this one). `W\npz\` the motion data in between (not for git). `W\logs\` logs and the guard report.
- Embeddings, caches and the TensorRT plan: `cache_root` in `config.json`.
- To use a story in the scene: `python -B scripts\mbk.py story --project W --out "<app>\public\radbro\motion\<name>\story.json"`.
- To look at a story without a scene: `templates\preview.html` (see `references\threejs-wiring.md`). You supply your own Radbro GLB.

## beats.json: every field
Start from `templates/beats.example.json`. Times are seconds. `{"seg": "wave", "at": "end"}` means "the last frame of the Kimodo segment called wave" (`"start"`, `"end"` or a number of frames in).

| field | meaning |
|---|---|
| `title` | name written into story.json |
| `fps` | samples per second of the story (60, as the existing scenes) |
| `duration` | length in seconds (the timeline must cover 0 to this) |
| `loops` | `true` if the last frame must equal the first (the end eases back to the start pose) |
| `seed` | Kimodo's random seed. Same seed + same words = same motion |
| `root_xz` | `"keep"` (default, he moves as generated) or `"inplace"` (he stays on his spot) |
| `align_cuts` | `true` (default): at each timeline cut the incoming clip's position and heading are lined up with the outgoing one |
| `kimodo.model` | optional, default from `config.json` |
| `kimodo.steps` | denoising steps (100) |
| `kimodo.transition_frames` | frames blended where two prompts meet (5) |
| `kimodo.segments[]` | the actions Kimodo makes, in order: `id` (your name), `seconds`, `text` (the words: one body, concrete limbs) |
| `motionbricks.inbetween[]` | a smooth move between two poses: `name`; `context` (Kimodo frame where the move STARTS; the 4 frames before it are used; also needed with `chain`); `target` (Kimodo frame he must ARRIVE at); `ntgt` (1-4 target frames); `chain` (true = start from the previous in-between's end) |
| `motionbricks.locomotion[]` | **testing only, never ship**: `name`, `mode` (`idle`/`walk`/`run`/`crouch`), `seconds`; or `segments[]` with `seconds`, `strength`, `run`, `heading`, `mode` |
| `timeline[]` | what plays when: `t0`,`t1` (story seconds), `source` (`"kimodo"` or `"mb:<name>"`), `a`,`b` (source frames: number, `"end"` or `{"seg","at"}`), `mode` (`"lin"` play a to b, `"pp"` play a to b and back to a = a hold with life in it) |
| `crossfade` | seconds of blending at each cut (0.14) |
| `retarget` | arm solver options: `branch_penalty` (0.04), `branch_stay` (0.02), `high_arm_prior` (0.005, only while an arm is above horizontal) |
| `gains[]` | make a motion bigger: `channels`, `gain` (1.5 = 50% bigger), `window` [start, full-from, full-until, back-to-normal] |
| `detail_layer` | add Kimodo's small natural movements on top of hand-keyed or MotionBricks windows (NOT over the same Kimodo frames the timeline already plays): `windows[]` (`seg`, `gen` seconds inside the segment, `story` seconds to put it on), `gain` per channel, `mute[]` (channels + window where it is switched off) |
| `keys[]` | hand-keyed curve: `channel`, `rows` [[time, value, mode]...], `blend` window (fade in/out) |
| `ik[]` | hold a hand on a point/path: `side`, `point` (`grip`/`tip`), `target` [x,y,z] or `path` [[t,x,y,z]...], `window`, `frame` (`"start"` default = a point in the start frame, x his left, y up, z forward, rig metres; `"body"` = relative to his body) |
| `loop_ease` | seconds at the end that ease into frame 0 when `loops` is true (0.35) |
| `cues.expression` | face: [[time, name]...]; names must be one of `neutral happy annoyed worried skeptical sleepy surprised shocked blink_half blink_closed talk_shut talk_square talk_wide talk_oh` |
| `cues.actions` | [[name, t0, t1]...]: the guard checks every boundary (also written by `author.py`) |
| `cues.beats` | named times for effects; `fast: [[t0,t1]]` = windows where a snap is allowed; `slide: [[t0,t1]]` = windows where feet may slide |
| `cues.steps` | `{"left": [[t0,t1,name]], "right": [...]}` windows where a foot is allowed to move |
| `stage` | optional, copied to story.json (where he stands in the scene; `scale` is used by the guard) |
Curve modes: `f` flow (default), `e` ease in and out, `o` ease out, `i` ease in, `l` linear, `h` hold then snap, `["s", 4.2, 0.45]` spring with overshoot.

## When something fails
- `REFUSED`: a path is on C: / D: or is not a full path. Fix the path.
- "GPU has less than ... MiB free": another program uses the card. Wait and re-run; nothing heavy was started.
- Guard FAIL: read the line; `references/pitfalls.md` explains each one and the fix. `--draft` loosens the numbers for work in progress.

## What is in the folder
`SKILL.md` (what Claude reads), `scripts/` (the stages), `tests/`, `templates/` (example beats, preview page), `patches/`, `references/` (channels, story format, Three.js wiring, pitfalls, licences, worked examples, style guide), `config.example.json`, `LICENSE`.
