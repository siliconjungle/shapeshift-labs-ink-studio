# Licences (as found in the installed files, 29 Nov 2026; check again before shipping anything commercial)

This repository contains ONLY its own scripts (MIT, see `LICENSE`) plus `patches/kimodo-4bit.patch` (a modification of Apache-2.0 Kimodo files, kept under Apache-2.0 with the original notices).
It does not bundle Kimodo, MotionBricks, any weights, any NVIDIA sample clips, or the Radbro GLB. You install those yourself under their own licences. This is what the files say, not legal advice.

| Part | Where it was read | Licence found | What matters here |
|---|---|---|---|
| **This skill's scripts** | `LICENSE` | MIT ("radbroru-mbk contributors") | free to use / modify |
| **Kimodo code** | `kimodo/LICENSE`, README ("licensed under Apache-2.0") | Apache-2.0 | free to use / modify; `patches/kimodo-4bit.patch` modifies 3 files and keeps the notices |
| **Kimodo model weights**, `nvidia/Kimodo-SOMA-RP-v1.2` | the model's `LICENSE` and model card ("ready for commercial use") | **NVIDIA Open Model License Agreement** | commercially usable; NVIDIA claims no ownership of OUTPUTS (your generated motion); derivative models allowed; read the agreement for its conditions. Other Kimodo checkpoints differ: `Kimodo-SMPLX-RP-v1` is under the NVIDIA **R&D** model licence (research only). The SOMA RP models were trained on Bones Rigplay 1 (separate dataset terms). |
| **Kimodo text encoder** (LLM2Vec on Llama-3-8B-Instruct) | the Llama `LICENSE`, the LLM2Vec model cards, `kimodo/ATTRIBUTIONS.MD` | **Meta Llama 3 Community License** (base model) + MIT (McGill LLM2Vec adapters / code) | the encoder is Llama-3-derived: attribution ("Built with Meta Llama 3"), the acceptable-use policy and the 700 M monthly-user clause apply to the encoder, not to the motion it embeds. Weights are gated on Hugging Face. Embeddings (`.npy`) derive from it and stay out of the repo. Confirm the licence in full before a product. |
| **MotionBricks code** | `motionbricks/LICENSE`, README "License" | Apache-2.0 (code); CC-BY-4.0 (NVIDIA docs and media) | free to use / modify |
| **MotionBricks models** (checkpoints + the bundled ONNX files) | README, `assets/onnx/LICENSE.md` | **NVIDIA Open Model Agreement** | permits commercial use and redistribution of modified models, subject to the agreement. The `mb` in-betweening uses the bundled `soma` ONNX through TensorRT. |
| **MotionBricks SAMPLE MOTIONS** (`assets/motions`: 38 human BVH + 37 G1 CSV clips from Bones RigPlay 1) | `assets/motions/LICENSE.txt`, `README.md` | **NVIDIA Sample Data Evaluation License** | **evaluation / testing of NVIDIA technologies ONLY, internal, non-transferable; derivative works may not be distributed.** |
| NVIDIA TensorRT runtime packages | MotionBricks README | NVIDIA TensorRT Software License Agreement | separate from the above |
| Dependencies (warp, scipy, numpy, gradio, transformers, bitsandbytes ...) | pip metadata, `motionbricks/licenses/` | each their own (Apache-2.0, BSD, MIT) | installed by the Kimodo / MotionBricks setup |

## LOCOMOTION IS EVALUATION-ONLY (corrected)
An earlier version of these notes said the skill never reads the MotionBricks sample clips. That is wrong for the **locomotion** mode:
MotionBricks' own character (`SOMACharacter`) plays the idle clips `assets/motions/soma/locomotion/idle/*.bvh` and its blend-space primitives (`assets/smart_primitives/soma/*.json`) reference 30 of the sample BVH files.
So everything made with `motionbricks.locomotion` (a walk / run / crouch / idle clip, and any `story.json` that contains it) is **for testing only: do NOT ship it, do NOT publish it**.
**In-betweening** (`motionbricks.inbetween`) uses only the ONNX model and YOUR Kimodo poses: it is not affected.
The skill enforces this in the open: the `mb` stage prints a licence warning, writes `licence: evaluation-only (...)` into `npz/mb-report.json` and `evaluation_only` into the story's `sources`, and `check` prints a WARN.

## Practical rules
1. Generated Kimodo motion and in-betweens are yours to use under the Open Model licences (NVIDIA claims no ownership of outputs). Keep the licence notices if you redistribute the MODELS.
2. Never commit weights, ONNX / plan files, `.npz` / `.npy` outputs, NVIDIA sample clips or locomotion outputs to a repo (`.gitignore` blocks the file types).
3. Credit NVIDIA Kimodo / MotionBricks, Bones and Meta Llama 3 in published work when the licences ask for it.
4. The Radbro GLB and the Radbro design belong to its owner and are not part of this skill.
