#!/usr/bin/env bash
# Run the upstream wheel in disposable installations. No checkout or user settings are changed.
set -euo pipefail

source_root=$(cd "$(dirname "$0")/../.." && pwd)
revision=53f0c03a5c87c4e17e39430ac8c51b475b681cd6
python_bin=$(command -v "${PYTHON:-python3.12}")
node_bin=$(command -v node)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export HOME="$scratch/home" PYTHONNOUSERSITE=1 YARN_ENABLE_TELEMETRY=0
export PLAYWRIGHT_BROWSERS_PATH="$scratch/browsers"
unset PYTHONPATH JUPYTER_PATH JUPYTER_CONFIG_PATH JUPYTER_CONFIG_DIR JUPYTER_DATA_DIR
unset JUPYTER_RUNTIME_DIR JUPYTERLAB_SETTINGS_DIR IPYTHONDIR JUPYTER_TOKEN JUPYTER_TOKEN_FILE
mkdir -p "$HOME" "$scratch/src"
git -C "$source_root" archive "$revision" | tar -xf - -C "$scratch/src"
cp "$source_root/ui-tests/phase0.cjs" "$scratch/src/ui-tests/"
cd "$scratch/src"
"$node_bin" --check ui-tests/phase0.cjs
"$python_bin" -m venv "$scratch/loro"
"$python_bin" -m venv "$scratch/yjs"
if [[ ${1:-} == --check ]]; then
    echo "Staged $revision and checked the browser script. No packages installed or browser launched."
    exit 0
fi

# Fail before installing dependencies if this environment cannot host a loopback server.
"$scratch/loro/bin/python" - <<'PY'
import socket
with socket.socket() as probe:
    probe.bind(("127.0.0.1", 0))
PY

base_path=$PATH
export PATH="$scratch/loro/bin:$base_path"
pins=('jupyterlab==4.7.0' 'jupyter-server==2.21.3' 'ipykernel==7.4.0')
python -m pip install "${pins[@]}"
jlpm install --immutable
jlpm build:prod
python -m pip wheel --no-deps --wheel-dir "$scratch/wheels" .
wheel=("$scratch"/wheels/jupyter_server_nbmodel-*.whl)
test -f "${wheel[0]}"
(cd ui-tests && jlpm install --immutable && jlpm playwright install chromium)
failed=0
for backend in loro yjs; do
    export PATH="$scratch/$backend/bin:$base_path"
    package=${wheel[0]}
    if [[ "$backend" == yjs ]]; then package+="[yjs]"; fi
    python -m pip install "${pins[@]}" "$package"
    python -m pip check
    jupyter server extension list
    jupyter labextension list
    for auth in token password; do
        for recovery in 0 1; do
            echo "backend=$backend auth=$auth recovery=$recovery"
            # A fixed high port: the default search starts at 8888, where a real server may run.
            PORT="${PROBE_PORT:-18100}" BACKEND="$backend" AUTH="$auth" RECOVERY="$recovery" \
                "$node_bin" ui-tests/phase0.cjs || failed=1
        done
    done
done
exit "$failed"
