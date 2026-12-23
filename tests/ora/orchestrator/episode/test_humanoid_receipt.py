"""固定人形动作故障必须在 Supervisor 的回执中如实呈现。"""

from types import SimpleNamespace

from ora.orchestrator.episode import actions


def test_humanoid_warning_overrides_geometric_pose_success(monkeypatch):
    # 模拟执行器虽然最后落入几何阈值，却同时报告了数值告警。
    receipt = {
        "schema": "ora.composite-motion-receipt.v1", "pose_reached": True,
        "pose_residual": {"translation_m": 0.001},
        "phase_receipts": [{"phase": "pose", "status": "reached", "receipt": {"receipt": {
            "schema": "humanoid-table-receipt.v1", "execution_status": "not_reached",
            "reason": "simulator_warning",
        }}}],
    }
    monkeypatch.setattr(actions, "execute_runtime_action", lambda *args, **kwargs: receipt)
    result, _ = actions.dispatch_action(SimpleNamespace(runtime=None), {}, {}, should_stop=lambda: False)
    assert result["pose_reached"] is False
    assert result["phase_receipts"][0]["status"] == "not_reached"
    assert result["pose_residual"] == {"translation_m": 0.001, "reason": "simulator_warning"}
    boundary = actions.post_action_boundary(result, {"terminal": True, "reason": "humanoid_control_health_fault"})
    assert boundary is not None and boundary[1] == "humanoid_control_health_fault"


def test_other_backend_receipt_is_unchanged(monkeypatch):
    receipt = {"schema": "ora.composite-motion-receipt.v1", "pose_reached": True,
               "phase_receipts": [{"phase": "pose", "status": "reached", "receipt": {"receipt": {
                   "schema": "other-receipt.v1", "execution_status": "not_reached"}}}]}
    monkeypatch.setattr(actions, "execute_runtime_action", lambda *args, **kwargs: receipt)
    result, _ = actions.dispatch_action(SimpleNamespace(runtime=None), {}, {}, should_stop=lambda: False)
    assert result["pose_reached"] is True
    assert result["phase_receipts"][0]["status"] == "reached"
