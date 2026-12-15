# Aplio

Tailored, ATS-optimized one-page resumes for every job I apply to.
Dashboard: https://jaswanth-akireddy.github.io/aplio/ (sign-in required)

- **Website:** `index.html` on GitHub Pages. Sign-in and data via Supabase (owner-only, row-level security).
- **Generation:** a Claude scheduled task follows [TAILORING.md](TAILORING.md) at 8:37 AM and 5:37 PM IST,
  and right away whenever someone presses **Generate now** on the dashboard. Each run claims the queued
  jobs, tailors the person's master resume, compiles it with LaTeX (`scripts/build_resume.sh`), and
  records the result.
- **Generate now:** the button calls the `generate-now` Supabase Edge Function
  ([source](supabase/functions/generate-now/index.ts)). The database function `request_generation`
  checks the signed-in user, that a job is queued, and that no run is already working or starting
  (12 starts an hour at most). Then the function fires the scheduled task through its API trigger.
  The trigger's token is the Edge Function secret `APLIO_FIRE_TOKEN`; it is never in the browser or this repo.
- **Files:** resumes are stored in `files/` **encrypted** (AES-256-GCM, `scripts/seal.py`).
  The key lives in Supabase, so only the signed-in owner's browser can open them.

No personal data is stored in this repo in readable form.
