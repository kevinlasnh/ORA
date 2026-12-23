"""固定人形执行器回执必须在复合动作执行夹爪前生效。"""

import pytest

from ora.orchestrator.episode.action_executor import execute_runtime_action
from ora.orchestrator.episode.actions import post_action_boundary


ACTION = {
    "schema": "ora-action.v4", "observation_id": "o", "action_id": "a",
    "action": "target_state", "bound_observation_sha256": "h",
    "arguments": {
        "arm": "right",
        "pose": {"position_m": [0.1, 0.0, 1.0], "orientation_xyzw": [0, 0, 0, 1]},
        "gripper": 0.0,
    },
}


class Runtime:
    def __init__(self, status, reason, schema="humanoid-table-receipt.v1"):
        self.status_value = status
        self.reason = reason
        self.schema = schema
        self.executed = []

    def status(self):
        return {"terminal": False, "reason": None}

    def execute(self, phase):
        self.executed.append(phase["action"])
        # 两个位姿相同，使测试专门验证执行状态能否覆盖几何到位结果。
        return {"receipt": {
            "schema": self.schema, "execution_status": self.status_value, "reason": self.reason,
            "commanded_pose_xyz_xyzw": [0.1, 0, 1, 0, 0, 0, 1],
            "reached_pose_xyz_xyzw": [0.1, 0, 1, 0, 0, 0, 1],
        }}


@pytest.mark.parametrize("reason", ["simulator_warning", "step_limit", "wall_timeout", "aborted"])
def test_failure_skips_gripper_even_when_pose_is_geometrically_reached(reason):
    runtime = Runtime("not_reached", reason)
    result = execute_runtime_action(runtime, ACTION)
    assert runtime.executed == ["move_pose"]
    assert [phase["status"] for phase in result["phase_receipts"]] == [
        "not_reached", "skipped_motion_not_reached",
    ]
    assert result["pose_reached"] is False
    assert result["pose_residual"]["reason"] == reason


@pytest.mark.parametrize("status,schema", [
    ("reached", "humanoid-table-receipt.v1"),
    ("not_reached", "other-receipt.v1"),
])
def test_success_and_other_backend_preserve_existing_behavior(status, schema):
    runtime = Runtime(status, "example", schema)
    result = execute_runtime_action(runtime, ACTION)
    assert runtime.executed == ["move_pose", "set_gripper"]
    assert result["pose_reached"] is True


def test_numerical_fault_is_infrastructure_boundary():
    boundary = post_action_boundary({}, {"terminal": True, "reason": "humanoid_control_health_fault"})
    assert boundary is not None and boundary[1] == "humanoid_control_health_fault"
