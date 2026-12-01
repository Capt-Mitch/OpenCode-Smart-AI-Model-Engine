# Serenity admission and inference gateway

This package contains the Python implementation snapshot for the Smart Model Engine's single-slot coordinator and Strata gateway.

## Contents

- `jarvis/smo/coordinator.py`: SQLite-backed FIFO admission authority, fencing tokens, owner-bound lease capabilities, durable inference permits, and explicit recovery.
- `jarvis/smo/gateway.py`: fixed-upstream OpenAI-compatible Strata chat-completion forwarding with durable permit semantics.
- `jarvis/smo/service.py`: Windows mTLS HTTP service prototype and coordinator/gateway API.
- `tests/smo/`: coordinator, fake-upstream gateway, and service/certificate tests.

## Development

Python 3.11+; runtime uses the standard library. From this directory:

```powershell
python -m pip install -e ".[test]"
python -m py_compile jarvis/smo/coordinator.py jarvis/smo/gateway.py jarvis/smo/service.py
python -m pytest -o addopts= -q tests/smo
```

## Safety status

The service is not installed or started. It is not ready for production. End-to-end mTLS client/server validation, certificate revocation/rotation, service-identity Credential Manager access, plugin hook integration, and direct-Strata bypass prevention remain release blockers.

A gateway cannot enforce global single-flight while another local process can still call Strata directly. Do not claim global exclusivity until OS/network isolation and adversarial bypass tests prove that only the enforcing gateway can reach the inference endpoint.
