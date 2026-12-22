"""The free-play agent environment: credential-shaped variables never reach Pi or the operator shell."""

from __future__ import annotations

from ora.agent.pi.core_process import play_environment


def test_play_environment_drops_credential_shaped_variables_and_keeps_the_rest():
    environment = {
        "ORA_PI_API_KEY": "ora-key",
        "DEEPSEEK_LOW_API_KEY": "provider-key",
        "OPENAI_API_KEY": "openai-key",
        "SOME_TOKEN": "token",
        "DB_PASSWORD": "password",
        "CREDENTIAL_PATH": "/tmp/credential",
        "ORA_ROBOT_SOCKET": "/tmp/robot.sock",
        "PATH": "/usr/bin",
        "HOME": "/home/tester",
        "SAFE": "kept",
    }
    assert play_environment(environment) == {
        "ORA_ROBOT_SOCKET": "/tmp/robot.sock",
        "PATH": "/usr/bin",
        "HOME": "/home/tester",
        "SAFE": "kept",
    }
