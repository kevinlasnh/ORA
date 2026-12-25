# Wheeled Humanoid V2.0 upper-body tabletop embodiment v1

## Identity and topology

This environment id (`humanoid_table`), tool surface (`humanoid_table_v1`) and
embodiment id (`fixed_humanoid_0901_piper`) are retained for ORA configuration
compatibility. The actual simulation is the upper body of the wheeled humanoid
V2.0 from `src/wheeled_humanoid_description/` mounted in
`demos/humanoid_table_sim`.

The robot base is fixed on the floor at `[-0.10, 0.0, 0.0]` m (no free joint, no
navigation). The waist is held at a Z-fold pose with joint values
`(waist_pitch_1, waist_pitch_2, waist_pitch_3) = (0.7330, -1.4661, 0.7330)` rad,
which lowers the shoulder to about `1.181 m` and keeps the torso upright.
`torso_yaw = 0`; the head pitch is `+0.6283 rad` (about 36 degrees downward) so
`head_camera` sees the tabletop. The active manipulation chain is the two
7-DOF arms (`lj_j1`..`lj_j7` for the left arm, `rj_j1`..`rj_j7` for the right
arm) plus the two Piper parallel-jaw grippers (`lj_gripper_finger_left_joint`,
`lj_gripper_finger_right_joint`, `rj_gripper_finger_left_joint`,
`rj_gripper_finger_right_joint`). Head, torso and waist are operator-panel
controls only in this version; the agent commands the arms and grippers.

The table is `0.28 m` deep (world X from `0.20` to `0.48`), `0.56 m` wide
(world Y from `-0.28` to `0.28`), with the top at `z = 0.80 m`. An open box
`0.18 × 0.14 × 0.08 m` sits at `[0.39, 0.0, 0.80]` (rear centre, opening up).
Four `0.04 m` cubes sit around it: `red` at `(0.22, -0.18)`, `yellow` at
`(0.22, 0.18)`, `blue` at `(0.40, -0.22)`, `green` at `(0.40, 0.22)`, all with
centres at `z = 0.82 m`.

## Controlled points

`left_tcp` and `right_tcp` are sites attached to `lj_tool0` / `rj_tool0` with
offset `[0.0, 0.0, 0.223]` m in the tool frame. `arm_state` reports the site
position, the tool quaternion and the total jaw opening (`q_left + q_right`).
The point is a near-fingertip reference between the fingers, not the geometric
centre of a finger pad; never add the 0.223 m offset again. `robot.submit_action`
takes world-frame TCP positions (metres) and quaternions in `[x, y, z, w]`
order, plus a normalized gripper command. All coordinates are world metres on
the floor at `z = 0`; the robot faces `+X`, and `+Y` is the robot's left.

## Frames and units

World positions use metres and orientations use quaternions in `[x, y, z, w]`
order. Joint positions and joint targets use radians. TCP axes follow the tool
frame: `+Z` points from the wrist toward the fingertips (approach axis), `+Y` is
the jaw-closing axis (left/right of the gripper), and `+X` is the camera side.
In the initial home pose the tool `+Z` is horizontal `+X` (forward), tool `+X`
is world `+Z` (camera above the gripper) and the two fingers are left/right.
This is the same TCP convention as the previous table simulation.

The required home pose (also the reset pose) has the upper arms hanging
vertically down, forearms horizontal forward at 90 degrees, grippers horizontal
and coaxial with the forearms, fingers left/right and wrist cameras above. At
home the TCPs are about `(0.316/0.321, ±0.255, 0.894)` m, i.e. about 9 cm above
the table. From this pose the robot can start pick-and-place tasks immediately.

## Motion capabilities

`robot.submit_action` accepts bounded world-frame TCP pose targets and a
normalized gripper command (`0` closed .. `1` fully open, mapping to a nominal
total jaw separation of `0..0.070 m`). The controller solves 7-DOF arm IK with
multiple branch restarts, plans a straight Cartesian TCP path (with orientation
slerp) at about `0.12 m/s`, and executes it through the simulator's position
servos. Arrival is verified at `5 mm` position and `0.05 rad` orientation
tolerance.

The controller checks an orientation-aware clearance envelope for the wrist,
gripper body and fingers against the tabletop (`z = 0.80 m`) and box rim
(`z = 0.88 m`). Targets or waypoints that would put these parts into the table
or box are rejected before any actuator command. Typical failure codes are
`target_outside_workspace`, `target_ik_unreachable`, `target_ik_branch_jump`,
`target_table_clearance` and `target_box_clearance`. A failed plan returns
`state_changed: false` and `world_state_certainty: unchanged`; the session stays
alive for the next instruction.

For picking, a 45-degree pitched downward grasp is the reliable convention:
approach with the tool `+Z` pitched 45 degrees down and `+X` up-forward, place
the TCP about 2.2 cm ahead of the block centre at `z ≈ 0.84 m`, close the jaws,
lift to `z ≈ 1.0 m`, rotate to the horizontal (tool `+X` up) pose, move above
the box, lower to `z ≈ 0.95 m` and open. Horizontal (0-degree) grasps are safe
for blocks near the front of the table, while the far side of the box needs the
pitched approach so the wrist and gripper body clear the box.

## Gripper semantics

Each finger slide joint is in `[0.0, 0.035]` m. A positive command opens that
finger away from the other finger; the nominal jaw opening is `q_left + q_right`
in `[0.0, 0.070]` m. The reset opening is `0.025 m` per finger. A command
receipt reports the measured aperture but does not prove contact, retention or
placement. Finger pads and blocks use friction `[3.0, 0.05, 0.002]` and
`condim = 4`; closing to about `0.01 m` total opening on a `0.04 m` block is
what creates the clamping force.

## Sensors and cameras

`head_camera` is mounted on `head_pitch` (local optical position
`[0.1559, -0.0226, 0.0860]` m in the MuJoCo head body, 65 degree field of view)
and looks down about 53 degrees from horizontal at the reset head pitch. It
sees the whole tabletop, box and blocks at reset. `left_wrist_cam` and
`right_wrist_cam` are mounted on `lj_tool0` / `rj_tool0` at tool-frame
`[0.075, 0.0, 0.16]` m, 65 degrees; in the home pose they sit above the gripper
and look forward-down along the fingers. All three publish RGB and simulated
optical-axis depth in metres together with calibration in the same observation
as the robot state. Do not infer depth from RGB alone.

## Preservation and evidence limits

Robot visual meshes are visual-only; collision geometry uses convex hulls for
the body/arms and boxes for the gripper and hand parts. Self-collision is
disabled in the scene (robot collision masks `contype=2, conaffinity=1`), so the
controller does not prove arm self-clearance or trajectory-level object
clearance; it only enforces joint limits, workspace bounds and the table/box
clearance envelope above. From the reset pose, the first empty-handed move into
a pitched grasp may switch IK branch; `path.max_waypoint_jump_rad` rejects
extreme switches, but you should still move empty-handed and avoid commanding
paths through the box or blocks. Motion completion does not prove collision
clearance, contact, grasp retention or placement. Task success and termination
remain under operator observation in Free Play.

## Dynamic facts and provenance

Current joint state, TCP pose, gripper command versus measured slide state,
camera calibration and action receipts come from the active simulator worker.
The reset pose is `config.scene.initial_joints` in
`demos/humanoid_table_sim/config.yaml`. Robot dimensions, meshes, joint limits
and masses come from `src/wheeled_humanoid_description/` (32 DOF, 139.607 kg,
URDF/MJCF generated from the V2.0 CAD). The table, box and four-block layout are
simulation task assets in `demos/humanoid_table_sim`. Gravity compensation,
joint damping/gains, friction, gripper and camera calibration are simulation
parameters tuned for this tabletop task and are not certified hardware values.
Real-arm calibration, Piper X hardware identity, flange-hole compatibility,
camera intrinsics and physical collision margins remain unknown until measured.
