# Free play

`ora play` loads a random scene this host has qualified, with no task, and
opens the run's Pi terminal UI. You give the robot instructions one at a
time; the agent carries out each one, reports what it did and sees, and waits
for the next. A message sent while it works joins the running instruction.

    ora play --env synthetic                      choose a provider profile, then play
    ora play --env synthetic --provider env       ORA_BASE_URL, ORA_MODEL, ORA_API_KEY
    ora play --env libero --provider PROFILE --service-report REPORT --confirm-launch
    ora play --env robotwin --scene-set tabletop-v1 ...   one of ORA's RoboTwin scene sets
    ora play --env robodojo --scene kitchen_tidy ...      one Isaac Sim tabletop
    ora play --env ENV --prepare-only             write the RunSpec under outputs/ora-play/specs/
    ora play --env ENV --spec FILE --confirm-launch       launch a prepared one
    ora play audit --env robotwin|robodojo ...    qualify ORA's own play scenes on this host

## Keys

    Enter             the next instruction, or a message to the running one
    Esc               stop the running instruction at its next boundary
    /reset            load another of the scenes drawn for this session
    /view             the operator view: a camera for you, never for the agent
    /quit             end the session; ORA evaluates and seals the run
    /stop             operator stop; the run stays incomplete
    !command          a shell command of yours in the run's workspace (!! keeps it out of the conversation)
    /model, Ctrl+P    choose or cycle the model; /thinking sets the reasoning effort
    Ctrl+D, /detach   leave the terminal; `ora attach` comes back

## What the agent has

The agent runs on Pi with the robot as its device. By default the model gets
ORA's robot tools only: Pi's read, write, edit and bash tools, its codemode
and any other non-robot tool are not declared to it. Every robot call goes
through the Supervisor one action at a time, with its receipt. Your Pi
settings, skills, prompt templates, AGENTS.md files and extensions are still
loaded; with the robot tools only Pi leaves its skills list out of the prompt
and extension tools other than the robot tools are not declared. Free play
offers no check_task or lifecycle tool, and the scene's task language and
success predicate are withheld.

`--code-mode` is the explicit exception: the model gets ORA's `read`, `write`,
`edit` and `bash` in ORA's sandbox and the robot library, and every robot call
still goes through the Supervisor. A real cell is always robot-only and refuses
`--code-mode`.

The agent process runs as you; your `!` shell and any Pi extension code can
read any file you can (`ora help safety`). In default robot-only runs the robot
socket remains for your `!` shell and external scripts, which can use
`ora-robot` or `ora.robot_client`; the model itself has no shell tool.

## Budgets

Each instruction: 24 robot decisions, 80 model calls, 20 minutes. The whole
session: 400 robot decisions, 1600 model calls, 4 hours. When an
instruction's budget runs out, it ends and the session waits.

## Evidence

A session is one run under `outputs/ora-play/`, evaluated and sealed at
`/quit`. It is never scored (`official_success: null`) and never learnable
(`free_play_session`), so it reaches no score and no SFT export. The agent
trace records every model call, tool call, script call with its origin, your
`!` shell command, model change and compaction.

More: docs/usage/play.md. Every option: `ora play --help`.
