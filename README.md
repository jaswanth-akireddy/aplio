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
- **Tracking:** each job has a status (Ready to apply, Applied, Interviewing, Offer, Rejected), the date
  it was applied to, a follow-up reminder (a week after applying, changeable), private notes and a
  status history (`job_events`). **Mark applied** on a card, or answer "Did you apply?" after opening
  Apply. Follow-ups that are due show in their own tab. **Export CSV** downloads everything.
- **Import from link:** paste a LinkedIn or career-site link in **Add job** and the `import-job` Edge Function
  ([source](supabase/functions/import-job/index.ts)) reads the posting: LinkedIn's public job view,
  Greenhouse, Lever, Ashby, Workday, Oracle Cloud, SmartRecruiters, or any page with schema.org job data.
  If a site refuses, paste the description instead. Database changes: [migration](supabase/migrations/20261219000000_application_tracking.sql).
- **Files:** resumes are stored in `files/` **encrypted** (AES-256-GCM, `scripts/seal.py`).
  The key lives in Supabase, so only the signed-in owner's browser can open them.

No personal data is stored in this repo in readable form.
