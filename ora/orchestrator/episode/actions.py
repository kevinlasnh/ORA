"""The Supervisor's execution of one accepted proposal.

`dispatch_action` routes the persisted proposal by schema: a committed skill
sequence runs its stage loop, and every other action goes through
`execute_runtime_action`. `post_action_boundary` decides whether the fresh
observation after that execution ends the round.
"""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable, Mapping

from ora.contracts import SKILL_SEQUENCE_ACTION_SCHEMA

from .action_executor import execute_runtime_action
from .records import _append
from .skill_sequence_job import run_skill_sequence
from .termination import (
    TerminationDecision,
    environment_boundary,
    infrastructure_boundary,
)

if TYPE_CHECKING:
    from .loop import EpisodeLoop

#: Environment-reported reasons that are infrastructure, not task, boundaries.
_INFRASTRUCTURE_STATUS_REASONS = {
    "libero_control_health_fault",
    "humanoid_control_health_fault",
}


def dispatch_action(
    loop: EpisodeLoop, action: dict[str, Any], current: Mapping[str, Any], *,
    should_stop: Callable[[], bool],
) -> tuple[dict[str, Any], tuple[dict[str, Any], Path] | None]:
    """Execute one proposal; return its receipt and any observation it captured."""

    captured_after_action: tuple[dict[str, Any], Path] | None = None
    if action.get("schema") == SKILL_SEQUENCE_ACTION_SCHEMA:
        receipt, captured_after_action = run_skill_sequence(
            loop.runtime, action, tools=loop.tools, current=current,
            observation_root=loop.observation_root,
            main_camera=loop.projector.main_camera,
            record=lambda event: _append(loop.events, event),
            should_stop=should_stop,
        )
    else:
        receipt = execute_runtime_action(
            loop.runtime, action,
            should_stop=should_stop,
        )
        # 固定人形的执行器会额外报告超时、中止或数值故障；即使最后一次
        # 位置残差恰好落入阈值，也不能将这些未完成动作写成到位。
        if receipt.get("schema") == "ora.composite-motion-receipt.v1":
            for phase in receipt.get("phase_receipts", []):
                record = phase.get("receipt") or {}
                detail = record.get("receipt") or {}
                if (phase.get("phase") == "pose" and detail.get("schema") == "humanoid-table-receipt.v1"
                        and detail.get("execution_status") != "reached"):
                    phase["status"] = "not_reached"
                    receipt["pose_reached"] = False
                    receipt["pose_residual"] = {**(receipt.get("pose_residual") or {}),
                                                "reason": detail.get("reason", "not_reached")}
    return receipt, captured_after_action


def post_action_boundary(
    receipt: Mapping[str, Any], environment_status: Mapping[str, Any],
) -> tuple[TerminationDecision, str] | None:
    """The round boundary, if any, that the executed action reached."""

    del receipt
    if not environment_status["terminal"]:
        return None
    environment_reason = str(
        environment_status.get("reason") or "trusted_runtime_boundary"
    )
    decision = (
        infrastructure_boundary(environment_reason, scope="round")
        if environment_reason in _INFRASTRUCTURE_STATUS_REASONS
        else environment_boundary(environment_reason)
    )
    return decision, environment_reason
