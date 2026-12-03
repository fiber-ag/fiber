#!/bin/sh
# ctranslate2 loads cuBLAS 12 and cuDNN 9 from the library path; torch's wheels already put both in the venv.
set -e
cd "$(dirname "$0")/.."
libs=$(uv run --frozen --no-dev python -c 'import nvidia.cublas.lib as b, nvidia.cudnn.lib as d; print(b.__path__[0] + ":" + d.__path__[0])')
export LD_LIBRARY_PATH="$libs${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec uv run --frozen --no-dev fiber-speech "$@"
