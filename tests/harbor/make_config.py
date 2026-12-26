"""Write a Harbor JobConfig comparing pi (PiLocked) and oppi on local TB-Lite tasks against a local endpoint.

usage: python tests/harbor/make_config.py OUT.json --tasks a,b,c [--attempts 2] [--concurrent 4]
       [--base-url http://host.docker.internal:8090/v1] [--model qwen3.5-9b] [--agents pi,oppi]
       [--tasks-dir DIR]   the tblite-verified task folder (default: $OPPI_TASKS_DIR)

smoke10.json and try1.json are examples of its output: replace /path/to/tblite-verified in them, or write your own.
"""
import argparse
import json
import os

AGENTS = {"pi": "oppi_harbor:PiLocked", "oppi": "oppi_harbor:Oppi"}

p = argparse.ArgumentParser()
p.add_argument("out")
p.add_argument("--tasks", required=True)
p.add_argument("--attempts", type=int, default=1)
p.add_argument("--concurrent", type=int, default=4)
p.add_argument("--base-url", default="http://host.docker.internal:8090/v1")
p.add_argument("--model", default="qwen3.5-9b")
p.add_argument("--agents", default="pi,oppi")
p.add_argument("--context", type=int, default=65536)
p.add_argument("--jobs-dir", default="tests/harbor/jobs")
p.add_argument("--timeout-multiplier", type=float, default=1.0)
p.add_argument("--tasks-dir", default=os.environ.get("OPPI_TASKS_DIR"))
a = p.parse_args()
if not a.tasks_dir:
    p.error("give --tasks-dir, or set OPPI_TASKS_DIR")

agents = [{
    "import_path": AGENTS[name],
    "model_name": f"openai/{a.model}",
    "kwargs": {"model_api": "openai-completions", "version": "1.2.0"},
    "env": {"OPENAI_BASE_URL": a.base_url, "OPENAI_API_KEY": "local",
            "HLB_CONTEXT_WINDOW": str(a.context), "HLB_MAX_OUTPUT_TOKENS": "16384", "HLB_INPUT_MODALITIES": "text"},
} for name in a.agents.split(",")]
config = {
    "jobs_dir": a.jobs_dir,
    "n_attempts": a.attempts,
    "n_concurrent_trials": a.concurrent,
    "agent_timeout_multiplier": a.timeout_multiplier,
    "environment": {"type": "docker"},
    "datasets": [{"path": a.tasks_dir, "task_names": a.tasks.split(",")}],
    "agents": agents,
}
json.dump(config, open(a.out, "w"), indent=2)
print(json.dumps(config, indent=1)[:400])
