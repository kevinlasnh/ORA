# Fixed humanoid table simulation boundary v1

## World and reset

The environment is a fixed-base dual-arm humanoid on a table in the MuJoCo
scene `demos/humanoid_table_sim`. The reset pose is the initial joint state
from that scene's `config.yaml`. A reset restores that pose and the current
scene objects. A new free-play instruction continues from the current world
state unless the operator requests a reset.

## Public observations

The public observation may contain the current RGB-D frames and calibration for
`head_camera`, `left_wrist_cam`, and `right_wrist_cam`, together with the two
arms' measured joint positions, TCP poses and gripper measurements. RGB-D camera
frames and robot state are captured from the same simulator state. Depth is
simulated optical-axis distance in metres. Camera calibration is dynamic for
mounted cameras and must be consumed from the same observation as its frame.

## Public actions

The adapter accepts bounded pose targets for either arm and symmetric gripper
opening targets. A pose target is expressed in world metres with quaternion
orientation `[x,y,z,w]`. The model-facing gripper command is normalized from
0 (closed) to 1 (fully open), corresponding to a nominal full jaw separation
of 0 through 0.070 metres in the simulator. The adapter reports a measured
execution receipt after advancing the simulator. The controller owns conversion
to joint targets and rejects invalid or unreachable requests.

## Authority and evidence

The environment worker is the only trusted writer of MuJoCo state. The GUI is
an operator view of that same state. Observations expose no object ground
truth, segmentation, contact labels, task source, expert program or hidden
success predicate. A receipt says what the controller executed and what state
was measured afterward. It does not assert contact, retention, placement or
task success.

## Continuous operator-guided play

This environment intentionally has no task-success verdict. ORA remains in a
continuous free-play session and accepts a new operator instruction after each
instruction. The operator decides whether the requested task was completed and
may issue the next instruction or stop/reset the session.

## Known limits

The humanoid body and arm meshes are visual-only in the current scene. The
adapter's workspace and joint limits are execution bounds, not a complete
self-collision or table-collision proof. The TCP offsets, gripper geometry and
camera calibration are simulation values derived from the current URDF and
assets. Real hardware calibration is outside this environment boundary.
