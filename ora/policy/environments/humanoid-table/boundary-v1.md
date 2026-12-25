# Wheeled humanoid V2.0 upper-body tabletop boundary v1

## World and reset

The environment is the upper body of the wheeled humanoid V2.0 in the MuJoCo
scene `demos/humanoid_table_sim`. The base is fixed on the floor at
`[-0.10, 0.0, 0.0]` m facing `+X`; the waist is held in a fixed Z-fold pose
with the torso upright; there is no navigation or waist-lift command. The table
is `0.28 m` deep by `0.56 m` wide with its top at `z = 0.80 m`; the open box
sits at `[0.39, 0.0, 0.80]` and four 4 cm blocks sit around it on the tabletop.
The reset pose is the initial joint state from that scene's `config.yaml`
(upper arms vertical down, forearms horizontal forward, grippers horizontal and
coaxial with the forearms, fingers left/right, wrist cameras above, head pitched
down at the table). A reset restores that pose and the current scene objects.
A new free-play instruction continues from the current world state unless the
operator requests a reset.

## Public observations

The public observation may contain current RGB-D frames and calibration for
`head_camera`, `left_wrist_cam`, and `right_wrist_cam`, together with the two
arms' measured joint positions, TCP poses and gripper measurements. RGB-D camera
frames and robot state are captured from the same simulator state. Depth is
simulated optical-axis distance in metres. Camera calibration is dynamic for
mounted cameras and must be consumed from the same observation as its frame.
Head, torso and waist states are operator-panel controls and are not part of
the agent action space; no object ground truth is published.

## Public actions

The adapter accepts bounded pose targets for either arm and symmetric gripper
opening targets. A pose target is expressed in world metres with quaternion
orientation `[x, y, z, w]`; the robot faces `+X` toward the table and `+Y` is
left. The model-facing gripper command is normalized from 0 (closed) to 1
(fully open), corresponding to a nominal total jaw separation of 0 through
0.070 metres in the simulator. The adapter reports a measured execution receipt
after advancing the simulator. The controller owns conversion to joint targets
through 7-DOF arm IK and a straight Cartesian TCP path, checks workspace,
joint limits and a wrist/gripper/finger clearance envelope against the tabletop
and box rim, and rejects invalid or unreachable requests (for example
`target_outside_workspace`, `target_ik_unreachable`, `target_ik_branch_jump`,
`target_table_clearance`, `target_box_clearance`). The base and waist remain
fixed; the agent does not move the robot's base or change waist height.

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

The humanoid body and arm meshes are visual-only collision approximations
(convex hulls); self-collision is disabled. The controller's clearance check is
an orientation-aware envelope for the wrist, gripper body and fingers against
the tabletop and box, not a complete trajectory or object-collision proof. The
first empty-handed move from the reset pose into a pitched grasp may switch IK
branch; extreme switches are refused, but the motion is not a full collision
planner. The table's rear/box-side strip within gripper width cannot always be
approached without collision, and the box occupies the rear-centre tabletop.
TCP offsets, gripper geometry, gravity compensation, damping/gains, friction
and camera calibration are simulation values derived from the current
URDF/assets and tuned for this tabletop task; real hardware calibration is
outside this environment boundary.
