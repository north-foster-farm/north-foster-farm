// The gate on a commit's required checks that `bin/nff promote`,
// `bin/nff hotfix finish` and `bin/nff rebase-staging` share (#1049,
// #1056). A check counts only from the CI workflow's own run for the
// commit: a check run counts when it is a job of a workflow run for
// that commit whose file defines the check, which GitHub shows by
// giving the job and its check run one id. A check run another
// workflow's token made bears the name and comes from the GitHub
// Actions app, but is no such job, so it counts neither as a pass nor
// as a failure, whatever dates it carries. Among the check runs that
// count, the highest id decides: a rerun of a job is a new job, with a
// higher id, in the same run. A skipped one is set aside while another
// counts, and a check whose every run was skipped is missing.
//
// The calls, for one commit: its check runs and its workflow runs, a
// page of 100 each, then the jobs of each of its runs of a workflow
// file that defines a check asked for, a page each.

export const REPO = "north-foster-farm/north-foster-farm";

// The file in .github/workflows/ whose job is each check the gate
// knows. Change it in the commit that moves or renames a required job:
// test/required-checks-extra.test.mjs reads the workflow files and
// fails until this matches them, and a check left out never passes.
export const WORKFLOW_OF = {
  "lint-and-test": "ci.yml",
  "supply-chain": "ci.yml",
  build: "ci.yml",
  "record-shape": "ci.yml",
  audit: "ci.yml",
  codeql: "codeql.yml",
  "release-audit": "release-audit.yml",
};

// The only app whose check runs count (#1049).
export const ACTIONS_APP = "github-actions";

const PAGE = 100;
const MAX_PAGES = 50;

const fileOf = (name) => WORKFLOW_OF[name]
  && `.github/workflows/${WORKFLOW_OF[name]}`;

// Every page of a list GitHub gives under `key`. A page short of full,
// or the total reached, is the last.
const everyPage = async (api, path, key) => {
  const all = [];
  const join = path.includes("?") ? "&" : "?";

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const got = await api(`${path}${join}per_page=${PAGE}&page=${page}`);
    const list = Array.isArray(got?.[key]) ? got[key] : [];
    const total = got?.total_count;

    all.push(...list);
    if (list.length < PAGE
      || (Number.isSafeInteger(total) && all.length >= total)) return all;
  }
  throw new Error(`Refused: GitHub lists more than ${MAX_PAGES * PAGE} `
    + `${key} at ${path}, more than the check gate reads. Nothing is `
    + "pushed.");
};

// The jobs of the commit's runs of the files that define `names`: each
// job's id, with its name and the file of its run.
const jobsOf = async (api, sha, names) => {
  const files = new Set(names.map(fileOf).filter(Boolean));
  const runs = (await everyPage(api, `repos/${REPO}/actions/runs?head_sha=`
    + `${sha}&exclude_pull_requests=true`, "workflow_runs"))
    .filter((r) => r.head_sha === sha && files.has(r.path));
  const jobs = new Map();

  for (const run of runs) {
    const listed = await everyPage(api,
      `repos/${REPO}/actions/runs/${run.id}/jobs?filter=all`, "jobs");

    for (const job of listed) jobs.set(job.id, { ...job, file: run.path });
  }

  return jobs;
};

// Whether check run `r` is the CI workflow's own job for check `name`.
const isOwn = (r, jobs) => {
  const job = jobs.get(r.id);

  return r.app?.slug === ACTIONS_APP && Boolean(job)
    && job.name === r.name && job.file === fileOf(r.name);
};

// The check runs of `sha` that count for the checks `names`: those of
// the workflow runs that define them, every page read.
export const countedRuns = async (api, sha, names) => {
  const runs = await everyPage(api, `repos/${REPO}/commits/${sha}/check-runs`,
    "check_runs");
  const asked = runs.filter((r) => names.includes(r.name));

  if (!asked.length) return [];

  const jobs = await jobsOf(api, sha, names);

  return asked.filter((r) => isOwn(r, jobs));
};

// The run that decides check `name` among counted runs: the highest id,
// a skipped run set aside while any other exists. -> the run, or
// undefined when there is none or every run was skipped.
export const decidingRun = (runs, name) => runs
  .filter((r) => r.name === name && r.app?.slug === ACTIONS_APP
    && r.conclusion !== "skipped")
  .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))[0];

export const isGreen = (r) => r?.status === "completed"
  && r.conclusion === "success";

// The checks of `names` whose deciding run did not finish green.
export const notGreen = (runs, names) => names
  .filter((name) => !isGreen(decidingRun(runs, name)));

// How check `name` ended: its deciding run's conclusion, "skipped" when
// every run of it was skipped, or "" while it has not ended or run.
export const endedAs = (runs, name) => {
  const run = decidingRun(runs, name);

  if (run) return run.status === "completed" ? String(run.conclusion) : "";

  return runs.some((r) => r.name === name && r.app?.slug === ACTIONS_APP)
    ? "skipped" : "";
};
