# Fixed Humanoid 0901 Piper simulation embodiment v1

## Identity and topology

Fixed-base dual-arm humanoid simulation built from the workspace URDF
`src/APEC_grasp/assets/robot/URDF0901/urdf/55AA固定人形URDF.SLDASM.urdf` and
its repaired workspace mesh assets. The left arm uses joints `ZBJ1` through
`ZBJ7`; the right arm uses `YBJ1` through `YBJ7`. The waist uses `WJ1` and
`WJ2`; the head uses `TBJ1` and `TBJ2`. Each arm has seven revolute joints.

Each wrist carries a simulation adaptation of the AgileX Piper parallel-jaw
gripper. The gripper has two independently simulated slide joints per hand.
The hand geometry is the Piper model pinned in the simulation README. Its
Piper model and the fixed humanoid flange adapter are simulation assets. They
do not establish the hardware identity or mechanical compatibility of a real
Piper X or of the company's robot.

## Controlled points

`left_tcp` is the controlled approach reference on the left `ZB7` wrist link.
`right_tcp` is the controlled approach reference on the right `YB7` wrist
link. Both offsets are the simulation value `[0.0, 0.0, 0.223]` m in the
respective wrist-link frame. This point is a near-fingertip approach point and
is not the geometric centre of either finger pad. Commands must not add this
offset a second time.

## Frames and units

World positions use metres and orientations use quaternions in `[x,y,z,w]`
order. Joint positions and joint targets use radians. The simulation root is
the fixed robot base. At the configured root yaw, world `+X` points toward the
table work area and world `+Y` spans the two arms. A link-local point is
transformed as `p_world = p_link_world + R_world_link * p_link`.

Each TCP's local `+Z` points toward the fingertips and is the approach axis.
The local `+Y` axis is the nominal jaw-closing axis. These axes are derived
from the current MuJoCo wrist frame and are simulation conventions.

## Motion capabilities

The simulation accepts bounded target-state commands through its environment
adapter. A command may target either arm's joint state or a TCP pose when the
adapter's IK/controller capability is present. It must report the commanded
target, measured state and execution receipt. The current GUI is an operator
view and does not itself provide the ORA action transport. The simulator
advances with `timestep=0.002` s and the viewer uses 20 physics steps per
display frame.

## Gripper semantics

Each finger slide joint is in `[0.0, 0.035]` m. A positive command opens that
finger away from the other finger. For symmetric commands, the nominal total
jaw opening is `q_left + q_right`, in `[0.0, 0.070]` m. This is a simulation
command convention, not a calibrated encoder reading. The reference opening
in the scene is `0.025` m per finger. A command receipt does not establish
contact, retention or placement.

## Sensors and cameras

`head_camera` is a head-mounted RGB-D camera attached to `TBFY` and follows
`TBJ1` and `TBJ2`. Its configured local optical position is `[0.0, 0.10,
0.145]` m and its field of view is 65 degrees. `left_wrist_cam` is attached to
the left wrist gripper and `right_wrist_cam` to the right wrist gripper. The
wrist cameras use the configured simulation mount and 65 degree field of
view. All three provide RGB and simulated optical-axis depth in metres. Their
rendered frames, resolution and calibration metadata come from the same
observation as the reported robot state. Do not infer depth from RGB alone.

## Preservation and evidence limits

The current simulation uses visual-only body and arm meshes and simplified
collision geometry. The workspace controller must enforce its own joint and
workspace limits. Motion completion does not prove collision clearance,
contact or grasp retention. This free-play embodiment intentionally leaves
task success and termination under operator observation. A new instruction
continues from the current world state until the operator stops or resets it.

## Dynamic facts and provenance

Current joint state, TCP pose, gripper command versus measured slide state,
camera calibration and action receipts come from the active simulator worker.
The fixed initial scene pose in `demos/humanoid_table_sim/config.yaml` is the
reset pose. The robot description values above are source-bound simulation
facts or explicitly labelled approximations. Real-arm calibration, Piper X
hardware identity, flange-hole compatibility, camera intrinsics and physical
collision margins remain unknown until measured.
