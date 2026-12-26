# Tests

- `npm test`: unit tests (needs `cd lock && npm ci --ignore-scripts` first; Linux, with `python3` and `git`).
- `python3 tests/scenarios.py --local`: drives the same scripted tool calls through pi and oppi against
  `tests/mock_llm.py`, prints what the model saw, and fails if it is not what the table in the main README says. Without
  `--local` it runs in a Linux container (`tests/docker/Dockerfile`, with the benchmark's Pi 1.2.0).
- `tests/types/`: strict type-check, with its own lockfile.
- `tests/harbor/`: Harbor job configs for pi vs oppi on TB-Lite tasks against a local model.
