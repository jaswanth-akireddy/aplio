// Aplio "Import from link": reads a job posting from its link and returns the details
// (company, role, location, job ID, description, experience) so the dashboard can fill the
// Add job form. Nothing is written to the database here.
//
// Supported: LinkedIn job links (the public guest view), Greenhouse, Lever, Ashby, Workday,
// Oracle Cloud, SmartRecruiters, and any page that publishes schema.org JobPosting
// data (most career sites). Anything else falls back to the page title and description.
//
// Deployed with verify_jwt off, like generate-now: the caller's token is checked on every call by
// the database (is_owner), so only Aplio users can use it.

const PUBLISHABLE_KEY = "sb_publishable_7SjddeCRymitnm_X7VcrEQ_qbY_I6kZ"; // public by design
const SITE = "https://jaswanth-akireddy.github.io";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const MAX_BYTES = 3_000_000;
const MAX_DESC = 20_000;

type Env = { get(name: string): string | undefined };
type Json = Record<string, unknown>;
// deno-lint-ignore no-explicit-any
type Any = any;

export type Job = {
  url: string;
  company: string | null;
  role: string | null;
  location: string | null;
  job_ref: string | null;
  description: string | null;
  experience: string | null;
  posted: string | null;
  source: string;
};

export class ImportError extends Error {
  reason: string;
  constructor(reason: string, message: string) { super(message); this.reason = reason; }
}

// ---------------------------------------------------------------- text helpers

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", rsquo: "'",
  lsquo: "'", rdquo: '"', ldquo: '"', bull: "•", hellip: "...", middot: "·", trade: "™", reg: "®", copy: "©",
};
export function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/** Turns posting HTML into readable plain text with line breaks and "- " bullets. */
export function htmlToText(html: string | null | undefined): string {
  if (!html) return "";
  let s = String(html);
  // Some APIs return HTML that is itself entity-escaped (&lt;p&gt;...).
  if (!/<[a-z]/i.test(s) && /&lt;[a-z]/i.test(s)) s = decode(s);
  s = s.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/li>/gi, "")
    .replace(/<\/(p|div|ul|ol|h[1-6]|tr|section|article)>/gi, "\n")
    .replace(/<(p|div|ul|ol|h[1-6]|tr|section|article)(\s[^>]*)?>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  s = decode(s).replace(/\u00a0/g, " ").replace(/[ \t\f\v\r]+/g, " ");
  const out: string[] = [];
  for (const raw of s.split("\n")) {
    const l = raw.trim();
    if (l === "" || l === "-") { if (out.length && out[out.length - 1] !== "") out.push(""); continue; }
    // No blank line between items of the same list.
    if (l.startsWith("- ") && out.length >= 2 && out[out.length - 1] === "" && out[out.length - 2].startsWith("- ")) out.pop();
    out.push(l);
  }
  s = out.join("\n").trim();
  return s.length > MAX_DESC ? s.slice(0, MAX_DESC) + "\n..." : s;
}

const clean = (s: unknown): string | null => {
  if (s == null) return null;
  const t = decode(String(s)).replace(/\s+/g, " ").trim();
  return t ? t.slice(0, 300) : null;
};

/** Finds the first "3+ years" / "3-5 years" / "at least 2 years" style requirement. */
export function findExperience(text: string | null | undefined): string | null {
  if (!text) return null;
  const re = /(?:(?:minimum|min\.?|at least|over)\s+(?:of\s+)?)?(\d{1,2})(?:\.\d)?\s*(\+|plus)?\s*(?:(?:-|–|to)\s*(\d{1,2})\s*\+?)?\s*(?:years?|yrs?)\b/gi;
  for (const m of text.matchAll(re)) {
    const a = Number(m[1]), b = m[3] ? Number(m[3]) : null;
    if (a > 25 || (b != null && (b > 30 || b <= a))) continue;
    // Skip "founded 10 years ago" style hits: an experience word must follow, or "experience" lead in.
    const after = text.slice(m.index! + m[0].length, m.index! + m[0].length + 70).toLowerCase();
    const before = text.slice(Math.max(0, m.index! - 40), m.index!).toLowerCase();
    if (/^\s*(ago|old|of (history|age|growth))/.test(after)) continue;
    if (!/experience|exp\b|industry|professional|hands-on|relevant|work(ing)?\b|develop|engineering|software|coding|programming|building|backend|frontend|full[- ]stack/.test(after) &&
        !/experience\s*(of|:|-|–|required)?\s*(minimum|min\.?|at least)?\s*(of\s*)?$/.test(before)) continue;
    const min = /minimum|min\.?|at least/i.test(m[0]);
    return b != null ? `${a}-${b} years` : `${a}${m[2] || min ? "+" : ""} years`;
  }
  return null;
}

/** Inner HTML of the first element whose class attribute contains `cls`, nesting-aware. */
export function innerByClass(html: string, cls: string): string | null {
  const re = new RegExp(`<([a-z0-9]+)\\b[^>]*\\bclass=["'][^"']*\\b${cls.replace(/[-_]/g, (c) => "\\" + c)}\\b[^"']*["'][^>]*>`, "i");
  const m = re.exec(html);
  if (!m) return null;
  const tag = m[1].toLowerCase();
  const start = m.index + m[0].length;
  const tagRe = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
  tagRe.lastIndex = start;
  let depth = 1, t: RegExpExecArray | null;
  while ((t = tagRe.exec(html))) {
    if (t[0].endsWith("/>")) continue;
    depth += t[1] ? -1 : 1;
    if (depth === 0) return html.slice(start, t.index);
  }
  return html.slice(start);
}

function meta(html: string, name: string): string | null {
  const a = new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]*content=["']([^"']*)["']`, "i").exec(html);
  const b = a ?? new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${name}["']`, "i").exec(html);
  return b ? clean(b[1]) : null;
}

// ---------------------------------------------------------------- schema.org JobPosting

export function findJobPosting(html: string): Any | null {
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const m of html.matchAll(re)) {
    let data: Any;
    try { data = JSON.parse(m[1].trim()); } catch {
      try { data = JSON.parse(m[1].trim().replace(/[\u0000-\u001f]+/g, " ")); } catch { continue; }
    }
    const stack: Any[] = [data];
    while (stack.length) {
      const d = stack.pop();
      if (!d || typeof d !== "object") continue;
      if (Array.isArray(d)) { stack.push(...d); continue; }
      const type = d["@type"];
      if (type === "JobPosting" || (Array.isArray(type) && type.includes("JobPosting"))) return d;
      if (d["@graph"]) stack.push(d["@graph"]);
    }
  }
  return null;
}

function placeName(loc: Any): string | null {
  if (!loc) return null;
  if (typeof loc === "string") return clean(loc);
  if (Array.isArray(loc)) {
    const names = [...new Set(loc.map(placeName).filter(Boolean))];
    return names.length ? clean(names.slice(0, 3).join("; ") + (names.length > 3 ? ` +${names.length - 3}` : "")) : null;
  }
  const a = loc.address ?? loc;
  if (typeof a === "string") return clean(a);
  const country = typeof a.addressCountry === "object" ? a.addressCountry?.name : a.addressCountry;
  const parts = [a.addressLocality, a.addressRegion, country].map(clean).filter(Boolean) as string[];
  return parts.length ? [...new Set(parts)].join(", ") : clean(loc.name);
}

export function fromJobPosting(jp: Any, url: string, source: string): Job {
  const org = typeof jp.hiringOrganization === "string" ? jp.hiringOrganization : jp.hiringOrganization?.name;
  const id = typeof jp.identifier === "object" ? (jp.identifier?.value ?? jp.identifier?.name) : jp.identifier;
  const location = withRemote(placeName(jp.jobLocation), /telecommute/i.test(String(jp.jobLocationType ?? "")));
  const description = htmlToText(jp.description);
  let experience: string | null = null;
  const er = jp.experienceRequirements;
  if (er && typeof er === "object" && er.monthsOfExperience) {
    const y = Math.round(Number(er.monthsOfExperience) / 12);
    if (y > 0) experience = `${y}+ years`;
  } else if (typeof er === "string") experience = findExperience(er);
  return {
    url, source,
    company: clean(org),
    role: clean(jp.title),
    location,
    job_ref: clean(id),
    description: description || null,
    experience: experience ?? findExperience(description),
    posted: clean(jp.datePosted)?.slice(0, 10) ?? null,
  };
}

// ---------------------------------------------------------------- fetching

export function checkUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(String(raw).trim()); } catch { throw new ImportError("bad_url", "That doesn't look like a link."); }
  if (u.protocol === "http:") u.protocol = "https:";
  if (u.protocol !== "https:") throw new ImportError("bad_url", "Only web links (https) can be imported.");
  const h = u.hostname.toLowerCase();
  if (!h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":") || /(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(h) ||
      h.endsWith(".supabase.co") || h.endsWith(".supabase.in")) {
    throw new ImportError("bad_url", "That link can't be imported.");
  }
  u.username = ""; u.password = "";
  return u;
}

type Fetcher = typeof fetch;
async function get(fetchImpl: Fetcher, url: string, accept = "text/html,application/xhtml+xml,*/*;q=0.8", init: RequestInit = {}): Promise<string> {
  checkUrl(url);
  let r: Response;
  try {
    r = await fetchImpl(url, {
      redirect: "follow", ...init,
      headers: { "User-Agent": UA, "Accept": accept, "Accept-Language": "en-US,en;q=0.9", ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new ImportError("fetch_failed", `Couldn't reach the site (${e instanceof Error ? e.message : String(e)}).`);
  }
  if (r.status === 404 || r.status === 410) throw new ImportError("not_found", "The posting wasn't found. It may have closed.");
  if (r.status === 401 || r.status === 403 || r.status === 429 || r.status === 999) {
    throw new ImportError("blocked", `The site refused the request (HTTP ${r.status}).`);
  }
  if (!r.ok) throw new ImportError("fetch_failed", `The site answered HTTP ${r.status}.`);
  const buf = await r.arrayBuffer();
  return new TextDecoder().decode(buf.byteLength > MAX_BYTES ? buf.slice(0, MAX_BYTES) : buf);
}
async function getJson(fetchImpl: Fetcher, url: string, init: RequestInit = {}): Promise<Any> {
  const text = await get(fetchImpl, url, "application/json", init);
  try { return JSON.parse(text); } catch { throw new ImportError("fetch_failed", "The site sent something unexpected."); }
}

const withRemote = (loc: string | null, remote: unknown) => remote ? (loc ? `${loc} (remote)` : "Remote") : loc;
const titleCase = (s: string) => s.replace(/[-_]+/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase()).trim();
const pick = (...v: (string | null | undefined)[]) => v.find((x) => x && String(x).trim()) ?? null;
function finish(j: Job): Job {
  if (!j.experience) j.experience = findExperience(j.description);
  if (j.description) j.description = j.description.slice(0, MAX_DESC + 4);
  return j;
}

// ---------------------------------------------------------------- site adapters

export function linkedinId(u: URL): string | null {
  if (!/(^|\.)linkedin\.com$/i.test(u.hostname)) return null;
  const q = u.searchParams.get("currentJobId") ?? u.searchParams.get("jobId");
  if (q && /^\d{6,}$/.test(q)) return q;
  const m = /\/jobs\/view\/(?:[^/?#]*?-)?(\d{6,})/.exec(u.pathname) ?? /\/jobs-guest\/jobs\/api\/jobPosting\/(\d{6,})/.exec(u.pathname);
  return m ? m[1] : null;
}

export function parseLinkedIn(html: string, id: string): Job {
  const text = (cls: string) => { const h = innerByClass(html, cls); return h ? clean(h.replace(/<[^>]+>/g, " ")) : null; };
  const criteria: Record<string, string> = {};
  const cre = /job-criteria-subheader[^>]*>([\s\S]*?)<\/h3>\s*<span[^>]*job-criteria-text[^>]*>([\s\S]*?)<\/span>/gi;
  for (const m of html.matchAll(cre)) criteria[clean(m[1].replace(/<[^>]+>/g, ""))!.toLowerCase()] = clean(m[2].replace(/<[^>]+>/g, "")) ?? "";
  const description = htmlToText(innerByClass(html, "show-more-less-html__markup") ?? innerByClass(html, "description__text"));
  const role = text("top-card-layout__title") ?? text("topcard__title");
  if (!role && !description) throw new ImportError("blocked", "LinkedIn didn't return the posting.");
  let posted: string | null = null;
  const pm = /<span[^>]*posted-time-ago__text[^>]*>([\s\S]*?)<\/span>/i.exec(html);
  if (pm) posted = clean(pm[1].replace(/<[^>]+>/g, ""));
  const extra = [criteria["seniority level"], criteria["employment type"]].filter(Boolean).join(", ");
  return finish({
    url: `https://www.linkedin.com/jobs/view/${id}/`,
    source: "linkedin",
    company: text("topcard__org-name-link") ?? text("top-card-layout__second-subline") ?? null,
    role,
    location: text("topcard__flavor--bullet"),
    job_ref: id,
    description: description ? description + (extra ? `\n\n(LinkedIn: ${extra})` : "") : null,
    experience: null,
    posted,
  });
}

async function linkedin(u: URL, f: Fetcher): Promise<Job | null> {
  const id = linkedinId(u);
  if (!id) return null;
  const html = await get(f, `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${id}`);
  return parseLinkedIn(html, id);
}

async function greenhouse(u: URL, f: Fetcher): Promise<Job | null> {
  const m = /^(?:job-boards|boards)(?:\.eu)?\.greenhouse\.io$/i.test(u.hostname) ? /^\/(?:embed\/job_app\?for=)?([^/]+)\/jobs\/(\d+)/.exec(u.pathname) : null;
  const board = m?.[1] ?? (u.hostname.endsWith("greenhouse.io") ? u.searchParams.get("for") : null);
  const id = m?.[2] ?? u.searchParams.get("token") ?? u.searchParams.get("gh_jid");
  if (!board || !id || !/^\d+$/.test(id)) return null;
  const j = await getJson(f, `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board)}/jobs/${id}`);
  return finish({
    url: pick(j.absolute_url, u.href)!, source: "greenhouse",
    company: clean(j.company_name) ?? titleCase(board.replace(/(india|careers|jobs)$/i, "")),
    role: clean(j.title), location: clean(j.location?.name),
    job_ref: clean(j.requisition_id) ?? String(id),
    description: htmlToText(j.content) || null, experience: null,
    posted: clean(j.first_published ?? j.updated_at)?.slice(0, 10) ?? null,
  });
}

async function lever(u: URL, f: Fetcher): Promise<Job | null> {
  const m = /^jobs(\.eu)?\.lever\.co$/i.test(u.hostname) ? /^\/([^/]+)\/([0-9a-f-]{36})/i.exec(u.pathname) : null;
  if (!m) return null;
  const host = u.hostname.includes(".eu.") ? "api.eu.lever.co" : "api.lever.co";
  const j = await getJson(f, `https://${host}/v0/postings/${encodeURIComponent(m[1])}/${m[2]}`);
  const lists = (j.lists ?? []).map((l: Any) => `${l.text}\n${htmlToText(l.content)}`).join("\n\n");
  const description = [htmlToText(j.description) || j.descriptionPlain, lists, htmlToText(j.additional) || j.additionalPlain]
    .filter(Boolean).join("\n\n").trim();
  return finish({
    url: pick(j.hostedUrl, u.href)!, source: "lever", company: titleCase(m[1]),
    role: clean(j.text), location: clean(j.categories?.location ?? (j.categories?.allLocations ?? []).join("; ")),
    job_ref: m[2], description: description || null, experience: null,
    posted: j.createdAt ? new Date(j.createdAt).toISOString().slice(0, 10) : null,
  });
}

async function ashby(u: URL, f: Fetcher): Promise<Job | null> {
  const m = /^jobs\.ashbyhq\.com$/i.test(u.hostname) ? /^\/([^/]+)\/([0-9a-f-]{36})/i.exec(u.pathname) : null;
  if (!m) return null;
  const board = await getJson(f, `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(m[1])}`);
  const j = (board.jobs ?? []).find((x: Any) => String(x.id).toLowerCase() === m[2].toLowerCase());
  if (!j) throw new ImportError("not_found", "The posting wasn't found on the company's job board. It may have closed.");
  return finish({
    url: pick(j.jobUrl, u.href)!, source: "ashby", company: titleCase(decodeURIComponent(m[1])),
    role: clean(j.title),
    location: withRemote(clean([j.location, ...(j.secondaryLocations ?? []).map((s: Any) => s.location)].filter(Boolean).join("; ")), j.isRemote),
    job_ref: m[2], description: htmlToText(j.descriptionHtml) || clean(j.descriptionPlain) || null, experience: null,
    posted: clean(j.publishedAt)?.slice(0, 10) ?? null,
  });
}

async function workday(u: URL, f: Fetcher): Promise<Job | null> {
  if (!/\.myworkdayjobs\.com$/i.test(u.hostname) && !/\.myworkdaysite\.com$/i.test(u.hostname)) return null;
  const tenant = u.hostname.split(".")[0];
  const parts = u.pathname.split("/").filter(Boolean);
  const ji = parts.indexOf("job");
  if (ji < 1) return null;
  let siteParts = parts.slice(0, ji);
  if (/^[a-z]{2}(-[A-Z]{2})?$/.test(siteParts[0] ?? "") && siteParts.length > 1) siteParts = siteParts.slice(1);
  if (siteParts[0] === "recruiting" && siteParts.length > 2) siteParts = siteParts.slice(2); // myworkdaysite.com/recruiting/<tenant>/<site>
  const site = siteParts[siteParts.length - 1];
  const rest = parts.slice(ji + 1).join("/");
  const j = await getJson(f, `https://${u.hostname}/wday/cxs/${tenant}/${site}/job/${rest}`);
  const p = j.jobPostingInfo ?? {};
  const locs = [p.location, ...(p.additionalLocations ?? [])].filter(Boolean);
  return finish({
    url: pick(p.externalUrl, u.href)!, source: "workday",
    company: clean(j.hiringOrganization?.name) ?? titleCase(tenant),
    role: clean(p.title), location: clean(locs.join("; ")),
    job_ref: clean(p.jobReqId), description: htmlToText(p.jobDescription) || null, experience: null,
    posted: clean(p.startDate)?.slice(0, 10) ?? null,
  });
}

async function oracle(u: URL, f: Fetcher): Promise<Job | null> {
  const m = /\.oraclecloud\.com$/i.test(u.hostname) ? /\/hcmUI\/CandidateExperience\/[^/]+\/sites\/([^/]+)\/job\/(\d+)/i.exec(u.pathname) : null;
  if (!m) return null;
  const api = `https://${u.hostname}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails` +
    `?expand=all&onlyData=true&finder=ById;Id=%22${m[2]}%22,siteNumber=${encodeURIComponent(m[1])}`;
  const data = await getJson(f, api);
  const j = data.items?.[0];
  if (!j) throw new ImportError("not_found", "The posting wasn't found. It may have closed.");
  const t = u.hostname.split(".")[0];
  const description = [j.ExternalDescriptionStr, j.ExternalResponsibilitiesStr, j.ExternalQualificationsStr]
    .map(htmlToText).filter(Boolean).join("\n\n");
  return finish({
    url: `https://${u.hostname}/hcmUI/CandidateExperience/en/sites/${m[1]}/job/${m[2]}`, source: "oracle",
    company: t.length <= 4 ? t.toUpperCase() : titleCase(t), role: clean(j.Title),
    location: clean(j.PrimaryLocation), job_ref: m[2], description: description || null, experience: null,
    posted: clean(j.ExternalPostedStartDate)?.slice(0, 10) ?? null,
  });
}

async function smartrecruiters(u: URL, f: Fetcher): Promise<Job | null> {
  const m = /^(jobs|careers)\.smartrecruiters\.com$/i.test(u.hostname) ? /^\/([^/]+)\/(\d{6,})/.exec(u.pathname) : null;
  if (!m) return null;
  const j = await getJson(f, `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(m[1])}/postings/${m[2]}`);
  const s = j.jobAd?.sections ?? {};
  const description = [s.jobDescription, s.qualifications, s.additionalInformation]
    .map((x: Any) => x?.text ? `${x.title ? x.title + "\n" : ""}${htmlToText(x.text)}` : "").filter(Boolean).join("\n\n");
  const l = j.location ?? {};
  return finish({
    url: pick(j.postingUrl, u.href)!, source: "smartrecruiters",
    company: clean(j.company?.name) ?? titleCase(m[1]), role: clean(j.name),
    location: withRemote(clean([l.city, l.region, l.country?.toUpperCase?.()].filter(Boolean).join(", ")), l.remote),
    job_ref: clean(j.refNumber) ?? m[2], description: description || null, experience: null,
    posted: clean(j.releasedDate)?.slice(0, 10) ?? null,
  });
}

/** Any other page: schema.org JobPosting if present, else the page's title and description. */
export function parseGeneric(html: string, url: string): Job {
  const host = new URL(url).hostname.replace(/^(www|careers|jobs|apply)\./, "");
  const jp = findJobPosting(html);
  if (jp) {
    const j = fromJobPosting(jp, url, host);
    if (!j.company) j.company = meta(html, "og:site_name");
    return finish(j);
  }
  const title = meta(html, "og:title") ?? clean(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "");
  const desc = meta(html, "og:description") ?? meta(html, "description");
  if (!title && !desc) throw new ImportError("no_details", "The page didn't include the job details.");
  return finish({
    url, source: host, company: meta(html, "og:site_name"), role: title, location: null, job_ref: null,
    // A short summary isn't the posting; leave the description empty unless it looks substantial.
    description: desc && desc.length > 400 ? desc : null, experience: null, posted: null,
  });
}

export async function importJob(raw: string, f: Fetcher = fetch): Promise<Job> {
  const u = checkUrl(raw);
  for (const adapter of [linkedin, greenhouse, lever, ashby, workday, oracle, smartrecruiters]) {
    const j = await adapter(u, f);
    if (j) return j;
  }
  if (/(^|\.)linkedin\.com$/i.test(u.hostname)) {
    throw new ImportError("bad_url", "That LinkedIn link doesn't point to one job. Open the job and copy its link.");
  }
  return parseGeneric(await get(f, u.href), u.href);
}

// ---------------------------------------------------------------- HTTP handler

export function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin !== null &&
    (origin === SITE || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
  return {
    "Access-Control-Allow-Origin": allowed ? origin : SITE,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

export async function handle(req: Request, env: Env, fetchImpl: Fetcher = fetch): Promise<Response> {
  const headers = { ...corsHeaders(req.headers.get("origin")), "Content-Type": "application/json" };
  const reply = (status: number, body: Json) => new Response(JSON.stringify(body), { status, headers });

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return reply(405, { ok: false, reason: "method_not_allowed" });

  const auth = req.headers.get("authorization") ?? "";
  if (!/^Bearer\s+\S+$/i.test(auth)) return reply(401, { ok: false, reason: "signed_out" });
  const base = env.get("SUPABASE_URL");
  if (!base) return reply(500, { ok: false, reason: "server_error", detail: "SUPABASE_URL is not set" });

  // Only Aplio users may use this (checked by the database with the caller's own token).
  try {
    const r = await fetchImpl(`${base}/rest/v1/rpc/is_owner`, {
      method: "POST",
      headers: { apikey: req.headers.get("apikey") || PUBLISHABLE_KEY, Authorization: auth, "Content-Type": "application/json" },
      body: "{}",
    });
    if (!r.ok || (await r.json()) !== true) return reply(401, { ok: false, reason: "signed_out" });
  } catch (e) {
    return reply(502, { ok: false, reason: "server_error", detail: `database: ${String(e)}` });
  }

  let body: Json = {};
  try { body = await req.json(); } catch { /* empty */ }
  if (typeof body.url !== "string" || !body.url.trim()) return reply(400, { ok: false, reason: "bad_url", detail: "No link given." });

  try {
    const job = await importJob(body.url, fetchImpl);
    return reply(200, { ok: true, job });
  } catch (e) {
    if (e instanceof ImportError) return reply(200, { ok: false, reason: e.reason, detail: e.message });
    return reply(200, { ok: false, reason: "fetch_failed", detail: String(e instanceof Error ? e.message : e).slice(0, 200) });
  }
}

declare const Deno: { env: Env; serve(h: (req: Request) => Response | Promise<Response>): unknown } | undefined;
if (typeof Deno !== "undefined") Deno.serve((req) => handle(req, Deno!.env));
