// Tests for import-job. Run: node --experimental-strip-types --test supabase/functions/import-job/index.test.ts
// (or deno test). Pages are fixtures shaped like each site's real responses; no network is used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findExperience, handle, htmlToText, importJob, linkedinId } from "./index.ts";

type Route = [RegExp, number, string, string?];
function fakeFetch(routes: Route[], seen: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push(`${init?.method ?? "GET"} ${url}`);
    for (const [re, status, body, type] of routes) {
      if (re.test(url)) return new Response(body, { status, headers: { "content-type": type ?? "text/html" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

const LINKEDIN = `<section class="top-card-layout container-lined overflow-hidden babybear:rounded-[0px]">
  <div class="top-card-layout__card"><div class="top-card-layout__entity-info-container">
  <a href="https://in.linkedin.com/jobs/view/x"><h2 class="top-card-layout__title font-sans text-lg papabear:text-xl font-bold leading-open text-color-text mb-0 topcard__title">Software Engineer II, Backend</h2></a>
  <h4 class="top-card-layout__second-subline font-sans text-sm leading-open text-color-text-low-emphasis mt-0.5">
    <div class="topcard__flavor-row"><span class="topcard__flavor">
      <a class="topcard__org-name-link topcard__flavor--black-link" data-tracking-control-name="public_jobs_topcard-org-name" href="https://in.linkedin.com/company/acme">
        Acme Corp &amp; Co
      </a></span>
      <span class="topcard__flavor topcard__flavor--bullet">
        Bengaluru, Karnataka, India
      </span></div>
    <div class="topcard__flavor-row"><span class="posted-time-ago__text topcard__flavor--metadata">
        2 days ago
      </span></div></h4></div></div></section>
<div class="description__text description__text--rich">
  <section class="show-more-less-html" data-max-lines="5">
    <div class="show-more-less-html__markup show-more-less-html__markup--clamp-after-5 relative overflow-hidden">
      <strong>About the role</strong><br><br>You will build payments APIs.<br><br><strong>Requirements</strong>
      <ul><li>3+ years of experience building backend services in Java or Go</li><li>Experience with <div>Kafka</div> and AWS</li></ul>
    </div>
    <button class="show-more-less-html__button">Show more</button>
  </section></div>
<ul class="description__job-criteria-list">
  <li class="description__job-criteria-item"><h3 class="description__job-criteria-subheader">
        Seniority level
      </h3><span class="description__job-criteria-text description__job-criteria-text--criteria">
        Mid-Senior level
      </span></li>
  <li class="description__job-criteria-item"><h3 class="description__job-criteria-subheader">
        Employment type
      </h3><span class="description__job-criteria-text description__job-criteria-text--criteria">
        Full-time
      </span></li></ul>`;

test("LinkedIn job ids come from every common link shape", () => {
  const id = (s: string) => linkedinId(new URL(s));
  assert.equal(id("https://www.linkedin.com/jobs/view/4123456789/"), "4123456789");
  assert.equal(id("https://in.linkedin.com/jobs/view/software-engineer-ii-at-acme-4123456789?trk=abc"), "4123456789");
  assert.equal(id("https://www.linkedin.com/jobs/collections/recommended/?currentJobId=4123456789"), "4123456789");
  assert.equal(id("https://www.linkedin.com/jobs/search/?currentJobId=4123456789&keywords=java"), "4123456789");
  assert.equal(id("https://www.linkedin.com/comm/jobs/view/4123456789/?trackingId=x"), "4123456789");
  assert.equal(id("https://www.linkedin.com/feed/"), null);
});

test("LinkedIn: reads the guest job view", async () => {
  const seen: string[] = [];
  const j = await importJob("https://in.linkedin.com/jobs/view/software-engineer-ii-at-acme-4123456789?trk=x",
    fakeFetch([[/jobs-guest\/jobs\/api\/jobPosting\/4123456789$/, 200, LINKEDIN]], seen));
  assert.deepEqual(seen, ["GET https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/4123456789"]);
  assert.equal(j.role, "Software Engineer II, Backend");
  assert.equal(j.company, "Acme Corp & Co");
  assert.equal(j.location, "Bengaluru, Karnataka, India");
  assert.equal(j.job_ref, "4123456789");
  assert.equal(j.url, "https://www.linkedin.com/jobs/view/4123456789/");
  assert.equal(j.experience, "3+ years");
  assert.equal(j.source, "linkedin");
  assert.match(j.description!, /^About the role\n\nYou will build payments APIs\./);
  assert.match(j.description!, /- 3\+ years of experience building backend services/);
  assert.match(j.description!, /Kafka/);
  assert.match(j.description!, /\(LinkedIn: Mid-Senior level, Full-time\)$/);
  assert.doesNotMatch(j.description!, /Show more/);
});

test("LinkedIn: a refusal becomes a clear 'blocked' error", async () => {
  await assert.rejects(importJob("https://www.linkedin.com/jobs/view/4123456789", fakeFetch([[/linkedin/, 429, ""]])),
    (e: Error & { reason?: string }) => e.reason === "blocked");
  await assert.rejects(importJob("https://www.linkedin.com/feed/", fakeFetch([])), (e: Error & { reason?: string }) => e.reason === "bad_url");
});

test("Greenhouse: uses the public job board API", async () => {
  const api = JSON.stringify({
    title: "Software Engineer, Backend", location: { name: "Hyderabad, India" }, absolute_url: "https://job-boards.greenhouse.io/acmeindia/jobs/1234567",
    content: "&lt;p&gt;Build things.&lt;/p&gt;&lt;ul&gt;&lt;li&gt;3+ years of industry experience&lt;/li&gt;&lt;/ul&gt;", company_name: "Acme Inc",
  });
  const j = await importJob("https://job-boards.greenhouse.io/acmeindia/jobs/1234567?gh_src=x",
    fakeFetch([[/boards-api\.greenhouse\.io\/v1\/boards\/acmeindia\/jobs\/1234567$/, 200, api, "application/json"]]));
  assert.equal(j.company, "Acme Inc");
  assert.equal(j.role, "Software Engineer, Backend");
  assert.equal(j.location, "Hyderabad, India");
  assert.equal(j.description, "Build things.\n\n- 3+ years of industry experience");
  assert.equal(j.experience, "3+ years");
});

test("Lever and Workday adapters", async () => {
  const lever = JSON.stringify({ text: "SDE II", categories: { location: "Pune" }, descriptionPlain: "Join us.", lists: [{ text: "Requirements", content: "<li>2-5 years of software development</li>" }], hostedUrl: "https://jobs.lever.co/acme/1" });
  const l = await importJob("https://jobs.lever.co/acme/0f6a1d64-4b0e-4b0b-9e33-5b0a4a9b2a11", fakeFetch([[/api\.lever\.co\/v0\/postings\/acme\//, 200, lever]]));
  assert.equal(l.role, "SDE II"); assert.equal(l.company, "Acme"); assert.equal(l.experience, "2-5 years");

  const wd = JSON.stringify({ jobPostingInfo: { title: "Software Engineer III", jobDescription: "<p>Minimum of 3 years experience in Java.</p>", location: "IN KA BANGALORE", jobReqId: "R-1000001", externalUrl: "https://globex.wd5.myworkdayjobs.com/GlobexExternal/job/x" }, hiringOrganization: { name: "Globex" } });
  const seen: string[] = [];
  const w = await importJob("https://globex.wd5.myworkdayjobs.com/en-US/GlobexExternal/job/IN-KA-BANGALORE-Home-Office-PW-II/Software-Engineer-III_R-1000001",
    fakeFetch([[/\/wday\/cxs\/globex\/GlobexExternal\/job\//, 200, wd]], seen));
  assert.equal(seen[0], "GET https://globex.wd5.myworkdayjobs.com/wday/cxs/globex/GlobexExternal/job/IN-KA-BANGALORE-Home-Office-PW-II/Software-Engineer-III_R-1000001");
  assert.equal(w.company, "Globex"); assert.equal(w.job_ref, "R-1000001"); assert.equal(w.experience, "3+ years");
});

test("Oracle Cloud adapter", async () => {
  const body = JSON.stringify({ items: [{ Title: "Software Engineer III - Java", PrimaryLocation: "Bengaluru, Karnataka, India", ExternalDescriptionStr: "<p>Hello</p>", ExternalQualificationsStr: "<ul><li>Formal training or certification and 3+ years applied experience</li></ul>" }] });
  const seen: string[] = [];
  const j = await importJob("https://abcd.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1/job/210000001?utm_source=LinkedIn", fakeFetch([[/recruitingCEJobRequisitionDetails/, 200, body]], seen));
  assert.match(seen[0], /finder=ById;Id=%22210000001%22,siteNumber=CX_1/);
  assert.equal(j.company, "ABCD"); assert.equal(j.role, "Software Engineer III - Java"); assert.equal(j.experience, "3+ years");
});

test("Any career page with schema.org JobPosting", async () => {
  const page = `<html><head><title>Careers</title><script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","name":"X"},
    {"@type":"JobPosting","title":"Software Engineer - Java","identifier":{"@type":"PropertyValue","value":"100000001"},
     "hiringOrganization":{"@type":"Organization","name":"Initech"},"datePosted":"2026-09-02T00:00:00Z",
     "jobLocation":[{"@type":"Place","address":{"addressLocality":"Hyderabad","addressRegion":"TS","addressCountry":"IN"}},{"@type":"Place","address":{"addressLocality":"Bengaluru","addressCountry":{"name":"IN"}}}],
     "description":"&lt;p&gt;Requires 2+ years of software development experience.&lt;/p&gt;"}]}</script></head><body></body></html>`;
  const j = await importJob("https://careers.initech.example/jobs/100000001", fakeFetch([[/initech/, 200, page]]));
  assert.equal(j.company, "Initech"); assert.equal(j.role, "Software Engineer - Java"); assert.equal(j.job_ref, "100000001");
  assert.equal(j.location, "Hyderabad, TS, IN; Bengaluru, IN"); assert.equal(j.posted, "2026-09-02"); assert.equal(j.experience, "2+ years");
  assert.equal(j.description, "Requires 2+ years of software development experience.");
});

test("Pages without job data fall back to title, never a short blurb as the description", async () => {
  const page = `<html><head><title>SDE 2 | Example Bank</title><meta property="og:description" content="Apply now"></head></html>`;
  const j = await importJob("https://careers.example.com/job/1", fakeFetch([[/example/, 200, page]]));
  assert.equal(j.role, "SDE 2 | Example Bank"); assert.equal(j.description, null);
});

test("Unsafe or odd links are refused before any request", async () => {
  const seen: string[] = [];
  for (const u of ["ftp://x.com/a", "https://localhost/a", "https://127.0.0.1/a", "https://[::1]/a", "https://blkq.supabase.co/rest/v1/jobs", "not a link", "https://intranet/a"]) {
    await assert.rejects(importJob(u, fakeFetch([], seen)), (e: Error & { reason?: string }) => e.reason === "bad_url", u);
  }
  assert.equal(seen.length, 0);
});

test("experience phrases", () => {
  assert.equal(findExperience("You have 3-5 years of experience in software"), "3-5 years");
  assert.equal(findExperience("At least 4 years of professional coding"), "4+ years");
  assert.equal(findExperience("We were founded 10 years ago. 2+ yrs experience with Python."), "2+ years");
  assert.equal(findExperience("No numbers here"), null);
  assert.equal(findExperience("Experience: 5-8 years"), "5-8 years");
  assert.equal(findExperience("Over 20 years we have grown to 5000 people"), null);
});

test("htmlToText keeps structure", () => {
  assert.equal(htmlToText("<h3>Hi</h3><p>One&nbsp;two</p><ul><li>A</li><li>B</li></ul>"), "Hi\n\nOne two\n\n- A\n- B");
});

test("handler: signed-out and non-Aplio callers are refused", async () => {
  const env = { get: (k: string) => (k === "SUPABASE_URL" ? "https://db.example.com" : undefined) };
  const post = (auth?: string) => new Request("https://f/import-job", { method: "POST", headers: auth ? { authorization: auth, origin: "https://jaswanth-akireddy.github.io" } : {}, body: JSON.stringify({ url: "https://jobs.lever.co/a/b" }) });
  assert.equal((await handle(post(), env, fakeFetch([]))).status, 401);
  const no = await handle(post("Bearer t"), env, fakeFetch([[/rpc\/is_owner/, 200, "false", "application/json"]]));
  assert.equal(no.status, 401);
  const seen: string[] = [];
  const yes = await handle(post("Bearer t"), env, fakeFetch([[/rpc\/is_owner/, 200, "true", "application/json"],
    [/api\.lever\.co/, 200, JSON.stringify({ text: "SDE", categories: {} })]], seen));
  const body = await yes.json();
  assert.equal(yes.headers.get("access-control-allow-origin"), "https://jaswanth-akireddy.github.io");
  assert.equal(body.ok, false); // "b" isn't a Lever posting id, so it goes to the generic reader, which 404s
  assert.equal(body.reason, "not_found");
});
