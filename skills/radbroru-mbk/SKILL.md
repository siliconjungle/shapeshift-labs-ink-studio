---
name: radbroru-mbk
description: Make body animation for Radbro, the chibi PS1-style character of the Three.js Radbro scenes, with NVIDIA Kimodo (text-to-motion, SOMA-77 skeleton) and MotionBricks (in-betweening between target poses), and write the story.json of joint-angle channels the Radbro player reads. USE whenever the user wants to animate Radbro, generate Radbro motion from a text prompt, use Kimodo or MotionBricks, in-between two poses, retarget SOMA motion onto Radbro, hand-key or IK-fix a Radbro action, make or fix a Radbro story.json / motion clip, or check one for pops, foot slide, bad joints or floor sinking. Packages the whole pipeline (text-encoder cache, Kimodo, MotionBricks, retarget, blend, author, story writer, guard, preview) with drive-safe caches. Not for faces, VFX, the scene itself or other characters.
---

# radbroru-mbk: Kimodo + MotionBricks -> Radbro body animation

`<skill>` = the folder that holds this file. Run every stage as `python -B "<skill>/scripts/mbk.py" <stage> --project <work folder>` with ANY python 3 (`mbk.py` starts the right venv itself and sets every cache / temp variable to the configured drive first). Stages longer than 2 minutes (`embed` ~2.5 min, `all` ~4 min) need a long tool timeout or a background run. Personal workflow notes, if any, are in `LOCAL-NOTES.md` (gitignored) next to this file: read it when it exists.

## 0. Rules that always apply
- **Drive rule.** Every path (work folder, `--out`, config, caches, repos) must be absolute and on the configured drive (`required_drive`, e.g. `F:`), never C: or D:; every stage refuses anything else (`REFUSED`). If the drive is not connected: stop and ask. Use absolute paths in commands. Git Bash `/tmp` is on C:: never use it.
- **Shared GPU.** The stages wait for free memory themselves; never start the text encoder by hand or leave it running (5.5 GB). Check `nvidia-smi` before GPU stages if another job may be running.
- **Read-only**: the Kimodo / MotionBricks repos and venvs, other projects' folders. Write only inside your work folder (`patch-kimodo` is the one explicit exception: it writes into the Kimodo install, only when asked).
- **Licences** (`references/licences.md`): no weights, `.npz`, GLB, logs or caches in a git repo. **MotionBricks LOCOMOTION output is evaluation-only (testing, never ship)**: it plays NVIDIA sample clips internally. In-betweening is fine.
- Say what changed in plain words; compare visual results with a named reference and rate them out of 10.

## 1. First time on this PC
1. `python -B "<skill>/scripts/mbk.py" setup` : drive, paths, venvs, weights, torch CUDA, bitsandbytes, the **Kimodo 4-bit patch**, TensorRT, GPU memory. First run creates `config.json` from `config.example.json`: replace every placeholder path. Exit: 0 OK, 1 FAIL, 2 WARN (read the lines).
2. If `setup` WARNs that the Kimodo repo has no 4-bit encoder change: `python -B "<skill>/scripts/mbk.py" patch-kimodo --check`, then without `--check` (it modifies 3 files of the user's Kimodo install: ask first). Cached embeddings work without it; a new prompt needs it on a 16 GB card.
3. Run `<kimodo python> -B <skill>/tests/run_tests.py` (no GPU) if scripts were changed.

## 2. Which tool for which motion (decide per ACTION, not per clip)
| Need | Use | Why |
|---|---|---|
| A new body action from words ("shrugs and looks away", "strains to pull a heavy sword") | **Kimodo** (text -> motion), 1.5 - 3 s segments | natural weight shifts, breathing, follow-through |
| A smooth move BETWEEN two poses you already have (wind-up -> slash, flick -> stance) | **MotionBricks in-betweening** | plans footwork and balance between target poses; chooses its own length |
| Walk / run / crouch / idle | MotionBricks locomotion: **EVALUATION ONLY, never ship** | uses NVIDIA sample clips internally |
| A held acting pose with exact timing, a contact, a snap, a fist, a toss | **Hand keys + IK** (`keys` / `ik` in beats.json, or `author.py`) | generated motion is small and realistic; anime needs authored wind-ups and exact contacts |
| Anime exaggeration of a generated action | `gains` | scales a motion about the standing pose over a window |
| Life on top of hand-keyed or MotionBricks windows | `detail_layer` | high-pass of a Kimodo segment time-warped onto the story window (never over the same Kimodo frames the timeline already plays) |
Rule of thumb: Kimodo for the body of the action, MotionBricks for the connective tissue, hand keys for everything the audience must read. See `references/examples.md` and `references/style-guide.md`.

## 3. A new action = a new folder with ONE file
Make `<work folder>` on the configured drive (inside the project that needs the action), copy `templates/beats.example.json` to `<work folder>/beats.json`, edit it, run the stages. Every field is explained in README.md ("beats.json: every field").

### How to write a beat list
1. **Split the story into actions** (coin, press, punch, charge, fall ...): one clean gesture each, a start pose and an end pose. Name them: they go in `cues.actions` (the guard checks every seam).
2. **Give each action a source**: Kimodo segment, MotionBricks in-between, or hand keys; write one sentence on what the audience must see.
3. **Kimodo segments**: `id`, `seconds` (1.5 - 3), `text` = one body, present tense, concrete limbs ("raises the right hand to chest height, waves it twice, lowers it"). No props, faces, fingers. Fix `seed`.
4. **MotionBricks in-betweens**: FROM = a Kimodo frame where the old motion ends (`context`), TO = a Kimodo frame holding the pose to reach (`target`, `ntgt` 1 - 4). Use `{"seg": id, "at": "start"|"end"|n}`. The stage `kimodo` writes `npz/kimodo.json` with the segment frame ranges; `templates/preview.html` shows poses.
5. **Timeline**: rows `t0,t1,source,a,b,mode` covering `0..duration` with no gaps (the Kimodo + MotionBricks blend happens here, in `retarget`: cuts crossfade and each incoming row's root is aligned to the outgoing one). `lin` plays a -> b, `pp` plays a -> b -> a (a hold with life in it). Keep speed changes within ~0.7x - 1.4x.
6. **Fixed beats**: effects key on times (hit, burst, catch): put them in `cues.beats`; real snaps go in `cues.beats.fast = [[t0,t1]]`, intended foot slides in `cues.beats.slide`, foot moves in `cues.steps`.
7. **Anime pass**: `gains` (wind-up, coil, deep crouch), `keys` (exact poses), `ik` (hands on START-FRAME points), `detail_layer` (life), `author.py` (`plant()` feet, choreography).
8. **Loops**: `loops: true` + `loop_ease`; the last sample becomes the first.

## 4. The pipeline: one command per stage
`<cmd>` = `python -B "<skill>/scripts/mbk.py"`, `W` = the work folder (absolute).
| # | stage | command | reads | writes | time (16 GB GPU) |
|---|---|---|---|---|---|
| 1 | embed prompts | `<cmd> embed --project W` | `kimodo.segments[].text` | `<cache_root>/text-embeddings/*.npy`, `W/text-embeddings/manifest.json` | ~2.5 min if any prompt is new (starts + stops the 4-bit encoder), seconds if cached |
| 2 | Kimodo | `<cmd> kimodo --project W` | embeddings (must be fresh), `seed` | `W/npz/kimodo.npz`, `kimodo.json` | ~1 min |
| 3 | MotionBricks | `<cmd> mb --project W` | `motionbricks`, `kimodo.npz` | `W/npz/mb-<name>.kimodo.npz`, `mb-report.json` | ~40 s |
| 4 | retarget | `<cmd> retarget --project W` | `timeline`, `retarget`, sources | `W/npz/base-60fps.npz`, `channels.base.npz` | ~25 s per 5 s |
| 5 | blend | `<cmd> blend --project W` | `gains`, `detail_layer`, `keys`, `ik`, `loops` | `channels.blend.npz`, `blend-report.json` | seconds |
| 5b | author (optional) | `<cmd> author --project W` | `W/author.py` (a copy of `scripts/author_template.py`) | `channels.final.npz`, `ACTIONS.md` | seconds |
| 6 | story | `<cmd> story --project W [--out <path>/story.json] [--channels final\|blend\|base]` | the NEWEST channels file | `W/story.json` (+ copy at `--out`) | seconds |
| 7 | guard | `<cmd> check --project W [--draft]` | `W/story.json` | PASS / FAIL report, `W/logs/guard.json` | seconds |
| - | everything | `<cmd> all --project W [--out ...] [--force kimodo] [--from retarget] [--skip-mb] [--draft]` | | all of the above | skips stages whose beats sections did not change; MotionBricks-only projects skip 1 - 2 |
Hand keys and gains are cheap: iterate with `blend` / `story` / `check` (seconds); only prompts and the Kimodo section cost minutes. Env helper for your own shell: PowerShell `. "<skill>/scripts/setup_env.ps1"` (add `-Check`), bash `source "<skill>/scripts/setup_env.sh"`.

## 5. Hand-key / IK author (when beats.json is not enough)
Copy `scripts/author_template.py` to `W/author.py`. One `@action(name, t0, t1, source, what)` block per action: `key(channel, (t, value, mode)...)`, `hand(side, 'grip'|'tip', path, window)` (arm IK on the real rig FK; points are START-FRAME, converted every frame), `plant(side, t0, t1)` (foot lock, faded). Neighbouring blocks meet at the same pose. Run `author`, then `story`, `check`. Axes, signs, rest values and the spread offset: `references/channels.md`.

## 6. Check the result (always, before showing anyone)
1. `check` must print `GUARD: PASS` (strict thresholds; `--draft` is only for work in progress). Every sample is checked: format (player keys, 38 core channels + ground), face names, NaN, joint limits, pops and one-sample spikes, action seams, loop closure, floor sinking, foot slide (> 1 cm on a planted foot), hands inside the torso. Prop / scene channels are ignored. WARN lines are judgement calls; FAIL lines are fixed first (`references/pitfalls.md`). A story with locomotion output WARNs "evaluation-only".
2. Compare the shape with a real story (`references/story-schema.md`).
3. Look at it: `templates/preview.html` (scrub on your Radbro GLB) and the real scene (`&pose=<t>` stills, `twos`). The guard checks numbers, not looks.

## 7. Common failures
| Symptom | Cause / fix |
|---|---|
| `REFUSED: ... is not on F:` | a path is on C: / D: or relative: use an absolute path on the configured drive |
| `GPU has less than N MiB free` | another job uses the GPU: wait and re-run; do not force |
| embed: out of memory / `setup` WARN about 4-bit | apply `patch-kimodo` (ask first); close GPU-heavy apps |
| encoder `InvalidPathError ... gradio cache dir` | `TEXT_ENCODER_TMP_FOLDER` must be inside TEMP (the skill sets it) |
| `no cached embedding for segment(s) [...]` | a prompt changed after `embed`: run `embed` again |
| an interrupted `embed` left the encoder running | stop the python process listening on `encoder_port` |
| guard FAIL `5a pops` on an overhead arm | IK branch flip: author the arm with keys over that window |
| guard FAIL `8 ground` | `ground` fades faster than `rootY` rises: key them together |
| guard FAIL `9 foot slide` | `plant()` in `author.py`, or declare the slide in `cues.beats.slide` |
More in `references/pitfalls.md`.

## 7b. References (read when needed)
`references/channels.md` (every channel, axis, sign, rest, limits, the spread offset), `story-schema.md`, `threejs-wiring.md` (player pattern + preview), `pitfalls.md`, `licences.md`, `examples.md` (the two worked stories), `style-guide.md` (motion taste checklist).
