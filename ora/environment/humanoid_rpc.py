"""EnvironmentSession client for the fixed humanoid tabletop GUI RPC.

The GUI owns the MuJoCo state and is the only writer. This client only
serializes ORA's observation and action requests over the local Unix socket.
"""

from __future__ import annotations

import hashlib
import json
import os
import socket
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, Mapping

from ora.contracts.policy_receipt import policy_receipt
from .base import ENVIRONMENT_STATUS_SCHEMA, validate_environment_status


def _write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(temporary, path)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class HumanoidRpcError(RuntimeError):
    """The tabletop simulator RPC failed or returned an invalid response."""


class HumanoidRpcEnvironmentSession:
    """One continuous ORA session attached to the GUI-owned MuJoCo world."""

    def __init__(self, *, runtime_config: Mapping[str, Any], output_root: Path,
                 task: str, seed: int, max_sim_steps: int,
                 action_codec: str | None = None,
                 redact_environment_names: Any = (),
                 **_: Any) -> None:
        self.runtime = dict(runtime_config)
        self.output_root = Path(output_root).resolve()
        self.output_root.mkdir(parents=True, exist_ok=True)
        self.task = task
        self.seed = seed
        self.max_sim_steps = max_sim_steps
        self.action_codec = action_codec or "target_state_v4"
        self.owner_token = uuid.uuid4().hex
        socket_value = self.runtime.get("rpc_socket") or os.environ.get("HUMANOID_TABLE_RPC_SOCKET")
        self.owns_socket = not bool(socket_value)
        # Unix socket 路径长度有限，输出目录可能很深，缺省使用随机短路径。
        self.socket_path = (Path(socket_value).expanduser() if socket_value else
                            Path(tempfile.gettempdir()) / f"ora-humanoid-{uuid.uuid4().hex[:16]}.sock")
        self.simulator_root = Path(self.runtime.get("simulator_root", "demos/humanoid_table_sim"))
        if not self.simulator_root.is_absolute():
            self.simulator_root = Path(__file__).resolve().parents[4] / self.simulator_root
        self.startup_timeout_s = float(self.runtime.get("startup_timeout_s", 30))
        self.request_timeout_s = float(self.runtime.get("request_timeout_s", 600))
        self.connection_timeout_s = float(self.runtime.get("connection_timeout_s", 3))
        self.process: subprocess.Popen[Any] | None = None
        self.started = False
        self.claimed = False
        self.terminal = False
        self.observation_sequence = 0
        self.action_sequence = 0
        self.last_receipt: dict[str, Any] | None = None

    def describe(self) -> Mapping[str, Any]:
        from .definitions import resolve_runtime_descriptor
        return resolve_runtime_descriptor(self.runtime, action_codec=self.action_codec).as_dict()

    def _call(self, method: str, params: Mapping[str, Any] | None = None) -> dict[str, Any]:
        request = {"method": method, "params": dict(params or {}), "token": self.owner_token}
        deadline = time.monotonic() + self.connection_timeout_s
        while True:
            connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                connection.settimeout(max(0.1, deadline - time.monotonic()))
                connection.connect(str(self.socket_path))
                connection.settimeout(self.request_timeout_s)
                break
            except (FileNotFoundError, ConnectionRefusedError, socket.timeout, OSError) as exc:
                connection.close()
                if self.process is not None and self.process.poll() is not None:
                    raise HumanoidRpcError(f"仿真窗口已退出，退出码 {self.process.returncode}") from exc
                if time.monotonic() >= deadline:
                    raise HumanoidRpcError(f"连接仿真 RPC 失败：{exc}") from exc
                time.sleep(0.05)
        # 一旦发送可能产生物理动作的请求，连接中断就不能重发，否则会重复执行。
        try:
            with connection:
                connection.sendall((json.dumps(request, ensure_ascii=False) + "\n").encode("utf-8"))
                with connection.makefile("rb") as stream:
                    line = stream.readline()
        except OSError as exc:
            raise HumanoidRpcError(f"仿真 RPC 已发送但结果未知：{exc}") from exc
        if not line:
            raise HumanoidRpcError("仿真 RPC 已发送但返回空响应，动作结果未知")
        response = json.loads(line)
        if response.get("ok") is not True:
            raise HumanoidRpcError(str(response.get("error", "仿真 RPC 请求失败")))
        result = response.get("result")
        if not isinstance(result, dict):
            raise HumanoidRpcError("仿真 RPC result 必须是对象")
        return result

    def _launch_if_needed(self) -> None:
        if self.socket_path.exists():
            try:
                probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                probe.settimeout(0.5)
                probe.connect(str(self.socket_path))
                probe.close()
                return
            except OSError:
                # 图形进程异常退出可能遗留 socket，只在连接被拒绝且属于本会话时清理。
                if not self.owns_socket:
                    raise HumanoidRpcError(f"无法连接指定的仿真 RPC：{self.socket_path}") from None
                self.socket_path.unlink(missing_ok=True)
        elif not self.owns_socket:
            raise HumanoidRpcError(f"指定的仿真 RPC 不存在：{self.socket_path}")
        run = self.simulator_root / "run.sh"
        if not run.is_file():
            raise HumanoidRpcError(f"仿真启动入口不存在：{run}")
        from .rpc import _worker_environment

        # 仿真子进程只接收 ORA worker 白名单变量，模型密钥不进入仿真环境。
        environment = _worker_environment(Path(__file__).resolve().parents[2], {"MUJOCO_GL": "egl"})
        with (self.output_root / "humanoid-table-gui.log").open("ab") as log:
            self.process = subprocess.Popen(
                [str(run), "--rpc-socket", str(self.socket_path)],
                cwd=str(self.simulator_root), stdout=log, stderr=subprocess.STDOUT,
                env=environment,
            )
        deadline = time.monotonic() + self.startup_timeout_s
        while not self.socket_path.exists():
            if self.process.poll() is not None:
                raise HumanoidRpcError(f"仿真窗口进程已退出，见 {self.output_root / 'humanoid-table-gui.log'}")
            if time.monotonic() >= deadline:
                raise HumanoidRpcError("等待仿真 RPC socket 超时")
            time.sleep(0.05)

    def start(self) -> dict[str, Any]:
        try:
            self._launch_if_needed()
            self._call("claim", {"token": self.owner_token, "pid": os.getpid()})
            self.claimed = True
            state = self._call("start")
        except Exception:
            self.close()
            raise
        self.started = True
        return {
            "schema": "humanoid-table-reset.v1",
            "task": self.task,
            "seed": self.seed,
            "round_index": 0,
            "public_environment_context": {
                "schema": "ora.public-environment-context.v1",
                "environment_id": "humanoid_table",
                "embodiment_id": "fixed_humanoid_0901_piper",
                "robot_models": ["fixed_humanoid_0901_piper"],
                "controller": self.action_codec,
                "public_cameras": ["head_camera", "left_wrist_cam", "right_wrist_cam"],
            },
            "state": state,
        }

    def restart_round(self, round_index: int, *, seed: int | None = None) -> dict[str, Any]:
        if not self.started:
            raise HumanoidRpcError("仿真会话尚未启动")
        self._call("reset", {"round_index": round_index, "seed": seed})
        self.last_receipt = None
        return {
            "schema": "humanoid-table-reset.v1", "task": self.task,
            "seed": self.seed if seed is None else seed, "round_index": round_index,
        }

    def observe(self, destination: Path) -> tuple[dict[str, Any], list[Path]]:
        if not self.started:
            raise HumanoidRpcError("仿真会话尚未启动")
        observation_id = f"humanoid_table:{self.observation_sequence:06d}"
        source = Path(destination) / observation_id
        result = self._call("observe", {"directory": str(source)})
        # 证据目录由客户端编号；仿真进程的内部计数仅用于诊断。
        returned_id = observation_id
        cameras = result.get("cameras")
        proprioception = result.get("proprioception")
        if not isinstance(cameras, Mapping) or not isinstance(proprioception, Mapping):
            raise HumanoidRpcError("仿真观察缺少 cameras 或 proprioception")
        # ORA 验证每个观察文件的内容哈希，并按标准键查找主相机 RGB。
        bound_cameras = {}
        for name, camera in cameras.items():
            camera = dict(camera)
            files = dict(camera.get("files") or {})
            bound_files = {}
            for role, reference in files.items():
                reference = dict(reference)
                relative = Path(reference["path"])
                artifact = (source / relative).resolve()
                if relative.is_absolute() or not artifact.is_relative_to(source.resolve()) or not artifact.is_file():
                    raise HumanoidRpcError(f"仿真观察文件无效：{relative}")
                key = "rgb_lossless_png" if role == "rgb" else role
                bound_files[key] = {"path": relative.as_posix(), "sha256": _sha256(artifact),
                                    "bytes": artifact.stat().st_size}
            camera["files"] = bound_files
            bound_cameras[name] = camera
        observation = {
            "schema": "ora-observation.v1", "observation_id": returned_id,
            "task": self.task, "sequence": self.observation_sequence,
            "main_camera": "head_camera", "cameras": bound_cameras,
            "proprioception": dict(proprioception),
            "previous_execution_receipt": policy_receipt(self.last_receipt),
            "forbidden_modalities_absent": ["actor_state", "object_gt_pose", "segmentation", "contact",
                                              "success_predicate", "expert_program", "task_source"],
        }
        _write_json(source / "proprioception.json", dict(proprioception))
        _write_json(source / "observation.json", observation)
        images = [source / name / "rgb.png" for name in ("head_camera", "left_wrist_cam", "right_wrist_cam")]
        if any(not path.is_file() for path in images):
            raise HumanoidRpcError("仿真观察没有写出完整的三路 RGB 图像")
        self.observation_sequence += 1
        return observation, images

    def execute(self, action: Mapping[str, Any]) -> dict[str, Any]:
        result = self._call("execute", {"action": dict(action)})
        path = self.output_root / "receipts" / f"action-{self.action_sequence:06d}.json"
        receipt = {"schema": "ora.humanoid-table-receipt.v1", **result}
        _write_json(path, receipt)
        record = {"path": path.relative_to(self.output_root).as_posix(), "sha256": _sha256(path), "receipt": receipt}
        self.last_receipt = record
        self.action_sequence += 1
        return record

    def status(self) -> Mapping[str, Any]:
        raw = self._call("status")
        terminal = self.terminal or bool(raw.get("terminal", False))
        return validate_environment_status({
            "schema": ENVIRONMENT_STATUS_SCHEMA,
            "phase": "terminal" if terminal else "running", "terminal": terminal,
            "reason": str(raw.get("reason") or "operator_stop") if terminal else None,
            "source": "humanoid_table_rpc", "policy_visibility": "control_only", "signals": [],
        })

    @property
    def is_terminal(self) -> bool:
        return bool(self.status()["terminal"])

    def abort(self, reason: str) -> None:
        self.terminal = True
        try:
            self._call("abort", {"reason": reason})
        except HumanoidRpcError:
            pass

    def persist_official_verdict(self) -> dict[str, Any]:
        verdict = {"schema": "ora.humanoid-table-verdict.v1", "official_success": None,
                   "diagnostic_complete": True, "source": "operator_judged_free_play"}
        # 自由交互不提供任务判定，履行空结果接口且不生成结果文件。
        return verdict

    def finalize_operator_video(self) -> dict[str, Any] | None:
        return None

    def close(self) -> None:
        try:
            # 附着已有窗口时释放控制权，但不停止或删除用户的仿真会话。
            if self.socket_path.exists() and self.claimed:
                try:
                    self._call("close", {})
                except HumanoidRpcError:
                    # 关闭窗口后仍需回收自身子进程与 socket，不能掩盖原有故障。
                    pass
        finally:
            if self.process is not None and self.process.poll() is None:
                self.process.terminate()
                try:
                    self.process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.process.kill()
            self.process = None
            self.claimed = False
            if self.owns_socket:
                self.socket_path.unlink(missing_ok=True)


__all__ = ["HumanoidRpcEnvironmentSession", "HumanoidRpcError"]
