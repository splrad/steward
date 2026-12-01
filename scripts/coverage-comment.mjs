import {parseFragment} from 'parse5';
import {qualityPages} from '../packages/runner/dist/index.js';

const marker = '<!-- code-coverage-overview -->';
const author = 'github-code-quality[bot]';

function elements(node, tag) {
  return (node.childNodes ?? []).flatMap(child => [
    ...(child.tagName === tag ? [child] : []), ...elements(child, tag),
  ]);
}
const text = node => node.value ?? (node.childNodes ?? []).map(text).join('');
const attr = (node, key) => node?.attrs?.find(a => a.name === key)?.value;

export function coverageOverview(body, target, report) {
  if (!body.replaceAll('\r\n', '\n').startsWith(marker + '\n### Code coverage overview')) return;
  const html = parseFragment(body);
  const labels = elements(html, 'h4').map(text);
  if (labels.length !== 1 || labels[0] !== report.label) return;
  const table = elements(html, 'table')[0];
  const rows = table && elements(table, 'tr');
  if (rows?.length !== 2) return;
  const headers = elements(rows[0], 'th'), values = elements(rows[1], 'td').map(cell => text(cell).trim());
  if (headers.length !== 3 || values.length !== 3 ||
      !values.every(value => /^(?:—|[+\-−]?\d+(?:\.\d+)?%)$/.test(value))) return;
  const links = elements(headers[1], 'a');
  if (links.length !== 1 || attr(links[0], 'href') !== '/' + target.repository + '/commit/' + target.head) return;
  const note = body.split(/\r?\n/).find(line => line.startsWith(':information_source: '));
  if (!note) return;
  return {values, note:note.slice(':information_source: '.length)};
}

export async function localizeCoverage({target, report, io, translate, write, budget}) {
  const root = '/repos/' + target.repository, issue = root + '/issues/' + target.pr;
  const comments = await qualityPages(io, issue + '/comments');
  const matches = comments.filter(c => c.user?.id === 223894421 && c.user.login === author &&
    c.user.type === 'Bot' && c.issue_url === 'https://api.github.com' + issue &&
    typeof c.body === 'string' && c.body.startsWith(marker));
  if (matches.length !== 1) return;
  const [source] = matches;
  if (!Number.isSafeInteger(source.id) || source.id < 1 ||
      source.html_url !== 'https://github.com/' + target.repository + '/pull/' + target.pr + '#issuecomment-' + source.id) return;
  const overview = coverageOverview(source.body, target, report);
  if (!overview) return;
  const commentPath = root + '/issues/comments/' + source.id;
  // Re-read both objects around the subscription call. A new head or a refreshed
  // native report must never be knowingly replaced by an older translation.
  async function current() {
    const {value:pr} = await io.get(root + '/pulls/' + target.pr);
    if (pr.state !== 'open' || pr.base?.repo?.id !== target.id || pr.head?.sha !== target.head) return;
    const response = await io.get(commentPath);
    if (response.value.body === source.body && response.value.updated_at === source.updated_at &&
        response.value.user?.id === source.user.id && response.value.issue_url === source.issue_url) return response;
  }
  if (!await current()) return;
  const [base, head, delta] = overview.values;
  // A failed quality-summary job is retried by the central maintenance receiver.
  // Its next attempt reads the latest PR and has a fresh shared batch budget.
  if (budget.remaining <= 0 || Date.now() >= budget.deadline) throw Error('COVERAGE_TRANSLATION_DEFERRED');
  budget.remaining--;
  const note = await translate(overview.note, source);
  // Numeric coverage is copied from GitHub. Model output is a plain-text note.
  if (typeof note !== 'string' || !/\p{Script=Han}/u.test(note) || note.length > 1000 ||
      /[\r\n\d%<>@#\[\]|]/.test(note) || note.trim() === '原文未说明') throw Error('COVERAGE_TRANSLATION');
  const actual = await current();
  if (!actual) return;
  const body = [marker, '### 更新检查行覆盖率', '', '\x60' + report.file + '\x60', '',
    '| main | 本次 PR | 相对 main 的变化 |', '| ---: | ---: | ---: |', '| ' + [base,head,delta].join(' | ') + ' |', '',
    ...(base === '—' ? ['GitHub 尚无 main 的行覆盖率基线。', ''] : []),
    note.trim(), '', '<details><summary>GitHub 英文原文</summary>', '',
    source.body.slice(marker.length).trimStart(), '', '</details>'].join('\n');
  if (body.length > 65536) throw Error('COVERAGE_COMMENT_SIZE');
  let failure;
  try {
    if (await write(source, body) === false) return;
  } catch (error) { failure = error; }
  const {value:after} = await io.get(commentPath);
  if (after.body === body) return;
  if (after.body !== source.body) return; // The producer has already refreshed it.
  throw failure ?? Error('COVERAGE_COMMENT_UNCONFIRMED');
}
