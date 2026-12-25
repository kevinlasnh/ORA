"""ORA free-play backend for the wheeled humanoid V2.0 upper-body tabletop scene.

The scene is operator judged. This backend deliberately publishes no task
success predicate and keeps one simulator session alive across instructions.
The MuJoCo process and its IPC client live in ``ora.environment`` so the
orchestrator backend only composes the RunSpec and selects that session.
"""

from __future__ import annotations

import copy
import random
from pathlib import Path
from typing import Any, Mapping, Sequence

from ora.orchestrator.backends.registry import (
    BackendCapabilities,
    Check,
    OrchestratorBackend,
    PreflightContext,
)
from ora.orchestrator.play import binding
from ora.orchestrator.play import scenes as play_scenes
from ora.orchestrator.play.scenes import PlayScene, PlaySceneError
from ora.orchestrator.spec.values import RunSpecError

ENVIRONMENT = "humanoid_table"
TASK = "operator_task"
TOOL_SURFACE = "humanoid_table_v1"
ROBOT_CARD = "ora/policy/embodiments/fixed-humanoid-0901-piper/manual-v1.md"
ENVIRONMENT_BOUNDARY = "ora/policy/environments/humanoid-table/boundary-v1.md"
PROMPT_CORE = "ora/policy/core/thin-react-v1.md"
PROMPT_PLANNER = "ora/policy/planners/native/policy-v3.md"
PUBLIC_CAMERAS = ("head_camera", "left_wrist_cam", "right_wrist_cam")
SIMULATOR_ROOT = Path(__file__).resolve().parents[5] / "demos" / "humanoid_table_sim"
WORKSPACE_BOUNDS_M = {
    "x": [-0.6, 0.8], "y": [-0.65, 0.65], "z": [0.70, 1.45],
}


def resolve_runtime(
    runtime: dict[str, Any], policy: Mapping[str, Any], resolved_surface: Any,
    *, task: str, seed: int, task_instruction: str,
) -> None:
    """Bind the transport and the public scene facts used by the Worker."""

    if runtime.get("transport") != "local_rpc":
        raise RunSpecError("humanoid_table runtime.transport must be local_rpc")
    runtime.setdefault("main_camera", "head_camera")
    runtime.setdefault("policy_cameras", list(PUBLIC_CAMERAS))
    runtime.setdefault("simulator_root", str(SIMULATOR_ROOT))
    runtime.setdefault("request_timeout_s", 600)
    runtime.setdefault("connection_timeout_s", 3)
    runtime.setdefault("startup_timeout_s", 30)
    runtime.setdefault("close_timeout_s", 30)
    runtime.setdefault("public_environment_context", {
        "schema": "ora.public-environment-context.v1",
        "environment_id": ENVIRONMENT,
        "embodiment_id": "fixed_humanoid_0901_piper",
        "robot_models": ["fixed_humanoid_0901_piper"],
        "controller": "target_state_v4",
        "public_cameras": list(PUBLIC_CAMERAS),
    })
    if tuple(runtime["policy_cameras"]) != PUBLIC_CAMERAS:
        raise RunSpecError("humanoid_table policy_cameras must be head_camera, left_wrist_cam, right_wrist_cam")
    runtime.setdefault("workspace_bounds_m", copy.deepcopy(WORKSPACE_BOUNDS_M))


def preflight_runtime(plan: Mapping[str, Any], context: PreflightContext) -> list[Check]:
    """Check only source paths needed to launch the external scene process."""

    root = Path(str(plan["runtime"].get("simulator_root", SIMULATOR_ROOT))).resolve()
    return [
        context.check("simulator source", (root / "app.py").is_file(), str(root)),
        context.check("simulator config", (root / "config.yaml").is_file(), str(root / "config.yaml")),
    ]


def build_environment_session(**kwargs: Any) -> Any:
    """Construct the parent-owned Unix-socket client for the MuJoCo worker."""

    from ora.environment.humanoid_rpc import HumanoidRpcEnvironmentSession

    return HumanoidRpcEnvironmentSession(**kwargs)


class HumanoidPlay:
    environment = ENVIRONMENT
    display_name = "Wheeled humanoid V2.0 upper-body tabletop"
    scene_sets = False
    bound_record = False

    def list_scenes(self, *, task: str | None, task_config: str | None,
                    scene_set: str | None, root: Path, **_sources: Any) -> list[PlayScene]:
        if task not in (None, TASK):
            return []
        return [PlayScene(ENVIRONMENT, TASK, 0, {"kind": "humanoid_tabletop_v1"})]

    def draw(self, rng: random.Random, listing: dict[str, Any]) -> PlayScene:
        scenes = play_scenes.list_play_scenes(ENVIRONMENT, **listing)
        if not scenes:
            raise PlaySceneError(f"the humanoid tabletop has one scene, {TASK}")
        return play_scenes.draw_from(scenes, rng)

    def label(self, scene: PlayScene) -> str:
        return "Wheeled humanoid V2.0 upper-body tabletop"

    def build_spec(self, spec: dict[str, Any], chosen: PlayScene, *, host: str | None,
                   resource_profile: str | None, service_report: Path | None, root: Path) -> None:
        spec["runtime"] = {
            "kind": ENVIRONMENT, "transport": "local_rpc", "task": TASK, "seed": 0,
            "main_camera": "head_camera", "policy_cameras": list(PUBLIC_CAMERAS),
            "simulator_root": str(SIMULATOR_ROOT),
            "workspace_bounds_m": copy.deepcopy(WORKSPACE_BOUNDS_M),
            "action_codec": "target_state_v4",
            "public_environment_context": {
                "schema": "ora.public-environment-context.v1",
                "environment_id": ENVIRONMENT,
                "embodiment_id": "fixed_humanoid_0901_piper",
                "robot_models": ["fixed_humanoid_0901_piper"],
                "controller": "target_state_v4",
                "public_cameras": list(PUBLIC_CAMERAS),
            },
        }
        spec["policy"] = {
            **dict(spec.get("policy") or {}),
            "tool_surface": {"profile": TOOL_SURFACE, "component_overrides": {}},
            "action_codec": "target_state_v4",
            "supports_images": True,
        }
        spec["policy_context"] = {
            "codex_project": [PROMPT_CORE, ENVIRONMENT_BOUNDARY],
            "episode_prefix": [PROMPT_PLANNER, "ora/policy/prompt_bundles/templates/episode-task-play-v2.md"],
            "tool_manual": [ROBOT_CARD],
        }
        spec["qualification"] = {"required": False}
        spec["budgets"] = {
            "max_robot_decisions": 400, "max_model_calls": 1600,
            "max_sim_steps": 50000, "wall_time_s": 14400,
        }

    def refuse_benchmark(self, runtime: Mapping[str, Any]) -> None:
        binding.refuse_scene_set(runtime)

    def bind_runtime(self, runtime: Mapping[str, Any], scene: Mapping[str, Any],
                     scenes: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
        binding.require_scene(scene, {"environment": ENVIRONMENT, "task": TASK}, scene_set_allowed=False)
        return dict(runtime)

    def require_scenes(self, runtime: Mapping[str, Any], scenes: Sequence[Mapping[str, Any]]) -> None:
        if any(scene.get("environment") != ENVIRONMENT or scene.get("task") != TASK for scene in scenes):
            raise RunSpecError(f"humanoid_table free play only supports {TASK}")


BACKEND = OrchestratorBackend(
    kind=ENVIRONMENT,
    resolve_runtime=resolve_runtime,
    preflight_runtime=preflight_runtime,
    capabilities=BackendCapabilities(
        captures_execution=False, persistent_session=True,
        native_requires_images=True,
    ),
    play=HumanoidPlay(),
    environment_session_factory=build_environment_session,
)

__all__ = ["BACKEND", "HumanoidPlay", "build_environment_session", "preflight_runtime", "resolve_runtime"]
