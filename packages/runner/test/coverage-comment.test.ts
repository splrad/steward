import {expect,it,vi} from 'vitest';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const {localizeCoverage}=await import(pathToFileURL(resolve('scripts/coverage-comment.mjs')).href);

const target={repository:'splrad/LayerScape',id:1187527897,pr:288,head:'a'.repeat(40)};
const report={label:'C# / code-coverage/update-check',file:'src/AFR.Deployer/Services/UpdateCheckService.cs'};
const marker='<!-- code-coverage-overview -->';
const issue='https://api.github.com/repos/splrad/LayerScape/issues/288';
const original=[marker,'### Code coverage overview','<h4>'+report.label+'</h4>',
  '<table><tr><th>main</th><th><a id="cc-sha-link" href="/splrad/LayerScape/commit/'+target.head+'">aaaaaaa</a></th><th>+/-</th></tr>',
  '<tr><td>63%</td><td>65%</td><td>+2%</td></tr></table>',
  ':information_source: Calculations represent line coverage. Results may change as calculations are updated.'].join('\r\n');

function fixture(){
  const comment={id:17,node_id:'node',issue_url:issue,html_url:'https://github.com/splrad/LayerScape/pull/288#issuecomment-17',
    user:{id:223894421,login:'github-code-quality[bot]',type:'Bot'},updated_at:'2026-12-01T00:00:00Z',body:original};
  const pr={head:{sha:target.head},base:{repo:{id:target.id}},state:'open'};
  const get=async(path:string)=>({headers:new Headers(),value:structuredClone(
    path.includes('/issues/288/comments')?[comment]:path.includes('/pulls/')?pr:comment)});
  const translate=vi.fn(async()=> '这些数值表示行覆盖率，重新计算后可能变化。');
  const write=vi.fn(async(_comment:any,body:string)=>{comment.body=body;return true;});
  return {comment,pr,target,report,io:{get},translate,write,budget:{remaining:10,deadline:Date.now()+60_000}};
}
it('updates the original once and preserves its native marker, English and measurements',async()=>{
  const f=fixture();await localizeCoverage(f);await localizeCoverage(f);
  expect(f.write).toHaveBeenCalledTimes(1);expect(f.translate).toHaveBeenCalledTimes(1);
  expect(f.comment.body).toContain('| 63% | 65% | +2% |');
  expect(f.comment.body.startsWith(marker+'\n### 更新检查行覆盖率')).toBe(true);
  expect(f.comment.body).toContain(original.slice(marker.length).trimStart());
  f.comment.body=original.replace('65%','66%').replace('+2%','+3%');
  await localizeCoverage(f);
  expect(f.write).toHaveBeenCalledTimes(2);expect(f.comment.body).toContain('| 63% | 66% | +3% |');
});
it('preserves an unavailable baseline and negative deltas',async()=>{
  for(const [cells,expected] of [
    [['—','65%','—'],'GitHub 尚无 main 的行覆盖率基线。'],
    [['67%','65%','-2%'],'| 67% | 65% | -2% |'],
  ] as const){
    const f=fixture();f.comment.body=original.replace('<td>63%</td><td>65%</td><td>+2%</td>',cells.map(s=>'<td>'+s+'</td>').join(''));
    await localizeCoverage(f);expect(f.comment.body).toContain(expected);
  }
});
it.each(['human','other PR','stale SHA','other report','unrelated bot comment'])('ignores %s',async(kind)=>{
  const f=fixture();
  if(kind==='human')f.comment.user.id=8;
  if(kind==='other PR')f.comment.issue_url+='/other';
  if(kind==='stale SHA')f.pr.head.sha='b'.repeat(40);
  if(kind==='other report')f.comment.body=original.replace(report.label,'C# / other');
  if(kind==='unrelated bot comment')f.comment.body='other content';
  await localizeCoverage(f);expect(f.translate).not.toHaveBeenCalled();expect(f.write).not.toHaveBeenCalled();
});
it('discards translation if GitHub replaced the report during model execution',async()=>{
  const f=fixture();f.translate.mockImplementationOnce(async()=>{f.comment.body='new report';return '行覆盖率。';});
  await localizeCoverage(f);expect(f.write).not.toHaveBeenCalled();
});
it('leaves the native comment intact when a translation adds a percentage',async()=>{
  const f=fixture();f.translate.mockResolvedValue('覆盖率为100%。');
  await expect(localizeCoverage(f)).rejects.toThrow('COVERAGE_TRANSLATION');
  expect(f.write).not.toHaveBeenCalled();
});
it.each(['exhausted','expired'])('defers an %s wake to maintenance without consuming a model call',async reason=>{
  const f=fixture();
  if(reason==='exhausted') f.budget.remaining=0;
  else f.budget.deadline=Date.now()-1;
  await expect(localizeCoverage(f)).rejects.toThrow('COVERAGE_TRANSLATION_DEFERRED');
  expect(f.translate).not.toHaveBeenCalled();expect(f.comment.body).toBe(original);
  f.budget={remaining:1,deadline:Date.now()+60_000};
  await localizeCoverage(f);expect(f.budget.remaining).toBe(0);expect(f.write).toHaveBeenCalledOnce();
});
it('propagates model unavailability and rereads the official report on a recovery attempt',async()=>{
  const f=fixture();f.translate.mockRejectedValueOnce(Error('WAIT_QUOTA'));
  await expect(localizeCoverage(f)).rejects.toThrow('WAIT_QUOTA');
  expect(f.comment.body).toBe(original);
  f.comment.body=original.replace('65%','66%').replace('+2%','+3%');
  await localizeCoverage(f);expect(f.comment.body).toContain('| 63% | 66% | +3% |');
});
