import { createHmac } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Octokit } from '@octokit/rest';
import { diffWordsWithSpace, parsePatch } from 'diff';
import apiVersion from '../config/github-api.json' with { type: 'json' };
import { classificationLocator, deferClassification, finishRetry, readRetryTarget, subscriptionClient } from './subscription-model.mjs';
import { nativeReleaseApp } from '../packages/runner/dist/index.js';
import { authenticatedBotIdentityTransport } from './steward-bot-identity.mjs';

const label = 'Internal';
const appBot = 301115370;
const internal = name => name?.toLowerCase() === 'internal';
// A delivery admitted while open can finish after the exact change was merged.
const live = (pr, target) => pr.number === target.number &&
  ((pr.state === 'open' && !pr.merged) || (pr.state === 'closed' && pr.merged === true)) &&
  pr.base?.repo?.id === target.repositoryId && pr.base.ref === target.branch && pr.head.sha === target.head;

export function impactTarget(payload) {
  const repo = payload?.repository, pr = payload?.pull_request;
  const correction = ['labeled', 'unlabeled'].includes(payload?.action) && internal(payload.label?.name) &&
    Number.isSafeInteger(payload.sender?.id) && payload.sender.id !== appBot;
  if ((!correction && !['opened', 'edited', 'synchronize', 'reopened', 'ready_for_review'].includes(payload?.action)) ||
      repo?.owner?.id !== 302208797 || !/^splrad\/[\w.-]+$/i.test(repo.full_name) ||
      !Number.isSafeInteger(repo.id) || repo.archived || repo.disabled || repo.fork ||
      !Number.isSafeInteger(pr?.number) || pr.number < 1 || pr.state !== 'open' ||
      pr.base?.repo?.id !== repo.id || pr.base.ref !== repo.default_branch || !/^[a-f0-9]{40}$/.test(pr.head?.sha ?? '') ||
      (pr.user?.id === appBot && pr.head.ref === 'release-please--branches--' + repo.default_branch)) return null;
  return { repository: repo.full_name, repositoryId: repo.id, number: pr.number, head: pr.head.sha,
    branch: repo.default_branch, description: repo.description ?? '', correction,
    title: pr.title, body: pr.body ?? '' };
}

function completePatch(file, patch = file.patch) {
  if (typeof patch !== 'string' || !patch) return false;
  const lines = patch.split('\n');
  return lines.filter(line => line.startsWith('+')).length === file.additions &&
    lines.filter(line => line.startsWith('-')).length === file.deletions;
}

// Minified bundles can repeat megabytes of unchanged text in a single +/- line.
// Retain every edit and enough adjacent context to locate it in the pinned comparison.
function compactHunk({oldStart, newStart, lines}) {
  function side(sign) {
    const parts = [];
    for (const [i, line] of lines.entries()) {
      if (line.startsWith(sign) || line.startsWith(' ')) {
        parts.push(line.slice(1), lines[i+1]?.startsWith('\\') ? '' : '\n');
      }
    }
    return parts.join('');
  }
  const before = side('-'), after = side('+');
  const changes = diffWordsWithSpace(before, after, {timeout:5000, maxEditLength:4096});
  if (!changes || changes.filter(c => !c.added).map(c => c.value).join('') !== before ||
      changes.filter(c => !c.removed).map(c => c.value).join('') !== after) throw Error('IMPACT_INCOMPLETE_DIFF');
  const edits = changes.map(({added, removed, value}) => {
    if (added) return {insert:value};
    if (removed) return {delete:value};
    if (value.length <= 160) return {equal:value};
    return {prefix:value.slice(0,80), unchangedCodeUnits:value.length-160, suffix:value.slice(-80)};
  });
  return {oldStart, newStart, edits};
}

function recoverPatch(file, section) {
  const {filename, previous_filename:previous, status, sha} = file;
  if (!section || section.includes('\0')) throw Error('IMPACT_INCOMPLETE_DIFF');
  if (status === 'renamed' && previous && file.additions === 0 && file.deletions === 0 &&
      section === `similarity index 100%\nrename from ${previous}\nrename to ${filename}\n`) return section;
  const index = /^index [a-f0-9]{7,40}\.\.([a-f0-9]{7,40}) 100(?:644|755)\n/.exec(section);
  if (status !== 'modified' || !index || !/^[a-f0-9]{40}$/.test(sha) || !sha.startsWith(index[1])) {
    throw Error('IMPACT_INCOMPLETE_DIFF');
  }
  const header = index[0] + `--- a/${filename}\n+++ b/${filename}\n`;
  const patch = section.slice(header.length);
  if (!section.startsWith(header) || !patch.startsWith('@@ ') || !completePatch(file, patch)) {
    throw Error('IMPACT_INCOMPLETE_DIFF');
  }
  const parsed = parsePatch(section);
  if (parsed.length !== 1 || !parsed[0].hunks.length) throw Error('IMPACT_INCOMPLETE_DIFF');
  if (patch.length <= 65536) return patch;
  return {format:'ordered text edits per hunk', hunks:parsed[0].hunks.map(compactHunk)};
}

// GitHub can omit individual patches even when its immutable comparison is complete.
export async function impactFiles(pr, io) {
  const files = await io.files();
  if (!files.length || files.length !== pr.changed_files || new Set(files.map(f => f.filename)).size !== files.length) {
    throw Error('IMPACT_INCOMPLETE_DIFF');
  }
  if (files.every(file => completePatch(file))) return files;
  const diff = await io.compare(pr.base.sha, pr.head.sha);
  if (typeof diff !== 'string' || !diff.startsWith('diff --git ') || !diff.endsWith('\n')) throw Error('IMPACT_INCOMPLETE_DIFF');
  const sections = new Map();
  for (const section of diff.split(/^diff --git /m).slice(1)) {
    const end = section.indexOf('\n'), name = section.slice(0, end);
    if (end < 0 || end === section.length-1 || sections.has(name)) throw Error('IMPACT_INCOMPLETE_DIFF');
    sections.set(name, section.slice(end+1));
  }
  // Both GitHub views must describe exactly the same files, including those already carrying a patch.
  const key = file => `a/${file.previous_filename ?? file.filename} b/${file.filename}`;
  const expected = new Set(files.map(key));
  if (expected.size !== files.length || sections.size !== expected.size ||
      [...expected].some(name => !sections.has(name))) throw Error('IMPACT_INCOMPLETE_DIFF');
  return files.map(file => {
    if (completePatch(file)) return file;
    return {...file, patch:recoverPatch(file, sections.get(key(file)))};
  });
}

export async function classifyPull(target, io, classify) {
  const state = async () => {
    const pr = await io.pull();
    if (!live(pr, target)) return null;
    const events = (await io.events()).filter(event => ['labeled','unlabeled'].includes(event.event) && internal(event.label?.name));
    const latest = events.at(-1);
    const labeled = pr.labels.some(item => internal(item.name));
    // An existing label without a matching native actor is maintained by its owner.
    const owner = events.findLast(event => event.actor?.id !== appBot);
    const manual = Boolean(owner) || (latest ? (latest.event === 'labeled') !== labeled : labeled);
    return { pr, labeled, manual, owner, latest, eventId: latest?.id ?? null };
  };
  // REST label writes have no conditional version. A later App event may have
  // overtaken a maintainer. Restore the most recent owner's decision and never
  // classify a label event. Manual deliveries also run in the same PR queue.
  async function restoreOwner(snapshot) {
    if (!snapshot?.owner?.actor?.id || snapshot.latest.actor?.id !== appBot) return;
    const desired = snapshot.owner.event === 'labeled';
    if (snapshot.labeled === desired) return;
    const now = await state();
    if (!now || now.eventId !== snapshot.eventId || now.owner?.id !== snapshot.owner.id || now.labeled === desired) return;
    if (desired) await io.add();
    else await io.remove();
  }
  const before = await state();
  if (!before || before.manual || target.correction) {
    await restoreOwner(before);
    return 'preserved';
  }
  if (before.pr.title !== target.title || (before.pr.body ?? '') !== target.body) return 'superseded';
  let decision;
  try {
    const files = await impactFiles(before.pr, io);
    const readme = await io.readme(before.pr.base.sha);
    if (readme.trim() || target.description.trim()) {
      const latest = await state();
      if (!latest || latest.manual || latest.eventId !== before.eventId || latest.pr.base.sha !== before.pr.base.sha ||
          latest.pr.title !== target.title || (latest.pr.body ?? '') !== target.body) return 'superseded';
      const {text} = await classify(JSON.stringify({ project: target.description, readme, title: before.pr.title,
        body: before.pr.body, files: files.map(({filename,previous_filename,status,patch}) => ({filename,previous_filename,status,patch})) }));
      const result = JSON.parse(text);
      if (!['internal','eligible'].includes(result?.decision) || typeof result.reason !== 'string' || !result.reason.trim())
        throw Error('IMPACT_RESULT');
      decision = result.decision;
    }
  } catch (error) {
    if (['WAIT_AUTH','WAIT_QUOTA'].includes(error.message)) throw error;
    throw Error('IMPACT_CLASSIFICATION_UNAVAILABLE', {cause:error});
  }
  if (!decision) throw Error('IMPACT_CLASSIFICATION_UNAVAILABLE');
  const writable = async () => {
    const now = await state();
    return now && !now.manual && now.eventId === before.eventId && now.pr.title === before.pr.title &&
      now.pr.body === before.pr.body && now.pr.base.sha === before.pr.base.sha;
  };
  if (!await writable()) return 'superseded';
  if (decision === 'internal' && !before.labeled) {
    await io.ensureLabel();
    if (!await writable()) return 'superseded';
    await io.add();
    await restoreOwner(await state());
  } else if (decision === 'eligible' && before.labeled) {
    await io.remove();
    await restoreOwner(await state());
  }
  return decision;
}

export async function comparisonDiff(client, repository, base, head) {
  const {data} = await client.rest.repos.compareCommitsWithBasehead({
    ...repository, basehead:base+'...'+head, mediaType:{format:'diff'}, request:{parseSuccessResponseBody:false},
  });
  return new TextDecoder('utf-8',{fatal:true}).decode(await new Response(data).arrayBuffer());
}

function impactIO(target, token) {
  const client = new Octokit({ auth: token, request: {headers:{'x-github-api-version':apiVersion.version}},
    log: { debug(){}, info(){}, warn(){}, error(){} } });
  const [owner, repo] = target.repository.split('/');
  const r = {owner, repo}, pull = {...r, pull_number:target.number}, issue = {...r, issue_number:target.number};
  return {
    pull: async () => (await client.rest.pulls.get(pull)).data,
    events: () => client.paginate(client.rest.issues.listEvents, {...issue, per_page:100}),
    files: () => client.paginate(client.rest.pulls.listFiles, {...pull, per_page:100}),
    compare: (base, head) => comparisonDiff(client, r, base, head),
    readme: async ref => {
      try {
        const {data} = await client.rest.repos.getReadme({...r,ref});
        if (data.encoding !== 'base64' || !data.content) return '';
        const bytes = Buffer.from(data.content,'base64');
        if (bytes.includes(0)) return '';
        try { return new TextDecoder('utf-8', {fatal:true}).decode(bytes); } catch { return ''; }
      } catch (e) { if (e.status === 404) return ''; throw e; }
    },
    ensureLabel: async () => {
      try { await client.rest.issues.getLabel({...r,name:label}); return; }
      catch (e) { if (e.status !== 404) throw e; }
      try { await client.rest.issues.createLabel({...r,name:label,color:'57606a',description:'项目内部维护，发行说明起草时排除'}); }
      catch (e) { if (e.status !== 422) throw e; await client.rest.issues.getLabel({...r,name:label}); }
    },
    add: () => client.rest.issues.addLabels({...issue,labels:[label]}),
    remove: () => client.rest.issues.removeLabel({...issue,name:label}),
  };
}

// Manual recovery accepts only a Steward PR number. Retry references identify private App-owned checks.
async function freshTarget(app, record) {
  return app.forRepository(record.repositoryId, async token => {
    const github = new Octokit({auth:token,log:{debug(){},info(){},warn(){},error(){}}});
    const {data:repo} = await github.request('GET /repositories/{repository_id}',{repository_id:record.repositoryId});
    const {data:pr} = await github.rest.pulls.get({owner:repo.owner.login,repo:repo.name,pull_number:record.number});
    if (pr.state !== 'open' && !(pr.merged && record.head === pr.head.sha)) return null;
    return impactTarget({repository:repo,action:'opened',pull_request:{...pr,state:'open'}});
  }, 'release-label');
}

export function impactLane(key, target) {
  return createHmac('sha256',key).update(JSON.stringify(['classification',target.repositoryId,target.number])).digest('hex');
}

export function manualClassificationDelivery(runId) {
  if (!/^[1-9][0-9]*$/.test(runId) || !Number.isSafeInteger(Number(runId))) throw Error('IMPACT_DISPATCH');
  const id=BigInt(runId).toString(16).padStart(15,'0');
  return '00000000-0000-8000-8'+id.slice(0,3)+'-'+id.slice(3);
}

async function main(env) {
  const {sender, inputs} = JSON.parse(await readFile(env.GITHUB_EVENT_PATH,'utf8'));
  const manual = /^steward-pr-([1-9][0-9]*)(?:@([a-f0-9]{40}))?$/.exec(inputs?.delivery ?? '');
  const actor = manual ? 44151430 : appBot;
  if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || sender?.id !== actor || env.GITHUB_ACTOR_ID !== String(actor) ||
      env.GITHUB_REPOSITORY_ID !== '1296724484' || env.GITHUB_REF !== 'refs/heads/main') throw Error('IMPACT_DISPATCH');
  const app = await nativeReleaseApp(env.STEWARD_APP_PRIVATE_KEY, authenticatedBotIdentityTransport(fetch,env.STEWARD_CENTRAL_TOKEN));
  const retry = /^retry-([1-9][0-9]*)$/.exec(inputs.delivery);
  let target, delivery, force = Boolean(manual);
  if (manual || retry) {
    const record = manual ? {repositoryId:1296724484,number:Number(manual[1]),head:manual[2]} :
      await readRetryTarget(env.STEWARD_MODEL_TOKEN,Number(retry[1]),inputs.group);
    if (!record) return;
    force ||= record.force === true;
    target = await freshTarget(app,record);
    delivery = manual ? manualClassificationDelivery(env.GITHUB_RUN_ID) : record.delivery;
  } else {
    delivery = classificationLocator(inputs).delivery;
    target = impactTarget(await app.readPullDelivery(delivery));
  }
  if (!target) {
    if (retry && process.argv[2] !== 'resolve') await finishRetry(env.STEWARD_MODEL_TOKEN,Number(retry[1]));
    if (retry && process.argv[2] === 'resolve') await appendFile(env.GITHUB_OUTPUT,'lane='+inputs.group+'\n');
    return;
  }
  const lane = impactLane(env.STEWARD_APP_PRIVATE_KEY,target);
  if (process.argv[2] === 'resolve') {
    await appendFile(env.GITHUB_OUTPUT,'lane='+lane+'\n');
    return;
  }
  if (lane !== env.IMPACT_LANE) throw Error('IMPACT_DISPATCH');
  const sdk = subscriptionClient(env.STEWARD_MODEL_TOKEN);
  try {
    const outcome = await app.forRepository(target.repositoryId, token => classifyPull(target, impactIO(target, token), input=>sdk.call('classify',input,{scope:[target.repositoryId,target.number],force,delivery})),'release-label');
    process.stdout.write('Release impact classification: ' + outcome + '\n');
    if (manual) process.stdout.write('Reviewed Steward PR #'+target.number+' at '+target.head+'\n');
  } catch(error) {
    if (!retry) await deferClassification(env.STEWARD_MODEL_TOKEN,{delivery,group:lane,force},target);
    throw error;
  }
  if (retry) await finishRetry(env.STEWARD_MODEL_TOKEN,Number(retry[1]));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main(process.env).catch(error => {
    const message=['WAIT_AUTH','WAIT_QUOTA'].includes(error.message)?error.message:'IMPACT_CLASSIFICATION_UNAVAILABLE';
    process.stderr.write(message+'\n'); process.exitCode=1;
  });
