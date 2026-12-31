import {readdir,readFile} from 'node:fs/promises';
import {verifyLocalSource} from './security-policy.mjs';
import {verifyToolchain} from './verify-toolchain.mjs';
import {assertRepositoryInstructions} from '../packages/runner/dist/index.js';
import YAML from 'yaml';
const args=process.argv.slice(2);
if(args.length && (args.length!==2||args[0]!=='--toolchain-root'||!args[1]))throw Error('CONFIG_ARGUMENTS');
await verifyToolchain(process.cwd(),args[1]);
const legacy=JSON.parse(await readFile('config/review/legacy-instructions.json','utf8'));
await assertRepositoryInstructions(process.cwd(),await readFile('templates/repository/AGENTS.md'),{templateSource:true,legacy});
verifyLocalSource(process.cwd());
const organizationInstructions=await readFile('config/review/copilot-organization.md','utf8');
const languageBody='审查标题、摘要、行内意见和修正建议以简体中文为主，可按表达需要使用其他语言。\n\n'
  +'审查输出中的代码标识、文件路径、命令、日志原文、严重级别标签及平台固定字段保留原文。\n';
if(organizationInstructions!==languageBody)throw Error('ORGANIZATION_INSTRUCTIONS_FORMAT');
const copier=YAML.parse(await readFile('copier.yml','utf8'));
if(copier._subdirectory!=='templates/repository')throw Error('TEMPLATE_SOURCE');
const bootstrap=JSON.parse(await readFile('config/governance/bootstrap.json','utf8'));
if(bootstrap.schemaVersion!==1||!Array.isArray(bootstrap.rules))throw Error('BOOTSTRAP_REGISTRATION');
const organizationTimezone='Asia/Shanghai';
function checkTimezone(timezone,path){
  if(timezone!==organizationTimezone)throw Error(`Expected ${organizationTimezone} in ${path}`);
}
const sharedUpdaters=['.github','config/private-lifecycle'];
for(const directory of [...sharedUpdaters,'config/private-model-jobs']){
  const dependabotPath=directory+'/dependabot.yml';
  for(const update of YAML.parse(await readFile(dependabotPath,'utf8')).updates){
    checkTimezone(update.schedule.timezone,dependabotPath);
  }
}
for(const directory of sharedUpdaters){
  const renovatePath=directory+'/renovate.json';
  checkTimezone(JSON.parse(await readFile(renovatePath,'utf8')).timezone,renovatePath);
}
for(const name of await readdir('.github/workflows')){
  if(!/\.ya?ml$/.test(name))continue;
  const path='.github/workflows/'+name;
  const workflow=YAML.parse(await readFile(path,'utf8'));
  for(const schedule of workflow.on?.schedule??[])checkTimezone(schedule.timezone,path);
}
console.log('native configuration verified');
