"""The robot of an ORA free-play run, for scripts run outside the model (standard library only).

Free play is robot-only by default: the model has no shell, codemode or
``ora-robot`` call. The run still opens its robot socket, and the agent
process's environment carries ``ORA_ROBOT_SOCKET``, ``ora-robot`` on ``PATH``
and this package on ``PYTHONPATH`` for your ``!`` shell and external scripts::

    from ora.robot_client import Robot

    robot = Robot()
    robot.tools()                                  # the run's ToolSurface: names and schemas
    robot.call("observe", views=["agentview"])     # a read-only tool, answered at once
    robot.call("close_gripper")                    # one world-changing action, through the Supervisor
    robot.observe(save="view.png")                 # the latest published observation

Every ``call`` takes the path the model's own tool calls take: the run's
Supervisor admits it, executes a world-changing one alone and returns its
receipt with the new observation, or returns why it refused. With
``--code-mode`` the model's programs reach the robot through ORA's ``robot``
library in ORA's sandbox instead, and this client is not installed. Each call
is recorded in the run's agent trace, marked as coming from a script. The
package imports nothing outside the standard library, so it runs under any
``python3`` without ORA installed. See ``docs/reference/public-interfaces.md``.
"""

from .client import PROTOCOL, SOCKET_ENV, Robot, RobotError

__all__ = ["PROTOCOL", "SOCKET_ENV", "Robot", "RobotError"]
