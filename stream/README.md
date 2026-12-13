# stream

One isolated YouTube service that runs on the GPU box and pushes clean data to Fiber. It captures YouTube live streams
and recorded YouTube videos that Fiber queues, transcribes them, separates and names speakers, and pushes the cleaned
result to Fiber over HTTPS. Live streams and video runs share five slots; videos take the slots streams leave free. Fiber's production
database receives only clean data, and Fiber's pipeline turns that data into claims.

| Package | Port | What it is |
| --- | --- | --- |
| `speech/` | 8100 | Python: audio capture, transcription, diarization and speaker naming (GPU) |
| `worker/` | 8092 | TypeScript: sessions, scheduling and the push to Fiber (was yt-stream's `backend/`) |
| `proxy/` | 4002 | Python: LLM proxy |
| `deploy/` | - | Compose file and scripts for the box |

The ports above are the development ports. On the box the worker listens on 8095 and speech on 8101; see `deploy/README.md`.

Run every command from inside a package (for example `cd worker && pnpm test`), not from this folder.

Design: `docs/superpowers/specs/2026-12-10-stream-box-design.md` at the repository root. How the pipeline works: `docs/how-it-works.md`.
