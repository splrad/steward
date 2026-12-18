import {readFile} from 'node:fs/promises';
import {expect,it} from 'vitest';
import YAML from 'yaml';
import {discoverWorkflowFiles} from '../src/workflow-tools.js';
it('discovers current native workflows and actual product templates without a workflow mirror',async()=>{
  const files=await discoverWorkflowFiles(process.cwd(),true);
  expect(files).toContain('.github/workflows/pr-validation-native.yml');
  expect(files).toContain('.github/workflows/governance-promotion.yml');
  expect(files).toContain('templates/release/steward-release-publish.yml');
  expect(files).not.toContain('.github/workflows/pr-validation.yml');
});
it('installs locked artifacts only from the selected Steward checkout', async () => {
  const workflows = await discoverWorkflowFiles(process.cwd(), true);
  for (const file of workflows.filter(path => path.startsWith('.github/workflows/') || path.startsWith('templates/release/'))) {
    const workflow = YAML.parse(await readFile(file, 'utf8'));
    for (const job of Object.values(workflow.jobs ?? {}) as any[]) {
      const steps = job.steps ?? [];
      for (const [index, step] of steps.entries()) {
        const miseAction = step.uses?.startsWith('jdx/mise-action@');
        const sourceInstall = file === '.github/workflows/steward-source.yml' && step.run?.includes("'mise', 'install', '--locked'");
        if ((!miseAction || step.with?.install === false) && !sourceInstall) continue;

        const env = {...workflow.env, ...job.env, ...step.env};
        if (file === '.github/workflows/pr-validation-native.yml' && step.id === 'settings-mise') {
          // The proposed settings toolchain belongs to the candidate, outside the trusted policy checkout.
          expect(env.MISE_GLOBAL_CONFIG_FILE).toBeUndefined();
          continue;
        }
        const root = file.startsWith('templates/release/') ? 'controller'
          : file === '.github/workflows/pr-validation-native.yml' || sourceInstall ? 'policy' : '.';
        const config = root === '.' ? 'mise.toml' : root + '/mise.toml';
        expect(step.with?.working_directory ?? step['working-directory'] ?? '.', file).toBe(root);
        expect(step.env, file).toMatchObject({
          MISE_GLOBAL_CONFIG_FILE: '${{ github.workspace }}/' + config,
          MISE_SAFE: '1',
          MISE_LOCKED_VERIFY_PROVENANCE: '1',
        });
        const checkout = steps.slice(0, index).filter((s: any) =>
          s.uses?.startsWith('actions/checkout@') && (s.with?.path ?? '.') === root).at(-1);
        expect(checkout, file).toBeDefined();
        if (root === '.') {
          expect(checkout.with?.repository, file).toBeUndefined();
          expect(['${{ github.workflow_sha }}', '${{ github.sha }}'], file).toContain(checkout.with.ref);
        }
        if (root === 'controller') expect(checkout.with.repository, file).toBe('splrad/steward');
        if (root === 'policy' && !sourceInstall) {
          expect(checkout.with, file).toMatchObject({repository:'${{ job.workflow_repository }}', ref:'${{ job.workflow_sha }}'});
        }
        if (sourceInstall) expect(checkout.with.ref, file).toBe('${{ github.event.pull_request.base.sha || github.sha }}');
      }
    }
  }
});

it('uses the policy-verified test root for both scanner tests and inventory checks', async () => {
  const {jobs} = YAML.parse(await readFile('.github/workflows/steward-source.yml', 'utf8'));
  const steps = jobs.test.steps;
  const locks = steps.findIndex((step: any) => step.id === 'locks');
  expect(steps[locks].run).toContain('python policy/scripts/steward-ci-candidate.py full-lock');
  const install = steps.findIndex((step: any) => step.run === 'mise install --locked github:jdx/arbitre');
  expect(install).toBeGreaterThan(locks);
  expect(steps[install]).toMatchObject({
    if: "steps.locks.outputs.test-root == 'arbitre-tests'",
    'working-directory': 'arbitre-tests',
    env: { MISE_GLOBAL_CONFIG_FILE: '${{ github.workspace }}/arbitre-tests/mise.toml',
      MISE_SAFE: '1', MISE_LOCKED_VERIFY_PROVENANCE: '1' },
  });
  const full = steps.findIndex((step: any) => step.id === 'full-tests');
  expect(full).toBeGreaterThan(install);
  expect(steps[full].env.STEWARD_TEST_TOOLCHAIN_ROOT).toBe("${{ github.workspace }}/${{ steps.locks.outputs.test-root || 'policy' }}");
  expect(steps[full].run).toContain('verify:config -- --toolchain-root "$STEWARD_TEST_TOOLCHAIN_ROOT"');
});
it('uses platform workflow provenance and readonly validation jobs',async()=>{
  const d=YAML.parse(await readFile('.github/workflows/pr-validation-native.yml','utf8'));
  for(const [id,job] of Object.entries(d.jobs) as [string,any][])for(const step of job.steps){
    if(step.with?.path==='policy'){expect(step.with.repository).toBe('${{ job.workflow_repository }}');expect(step.with.ref).toBe('${{ job.workflow_sha }}');}
    if(step.with?.path==='target'){expect(step.with.ref).toBe(id==='scope'
      ? '${{ github.event.pull_request.head.sha || github.sha }}'
      : '${{ needs.scope.outputs.head }}');expect(step.with['fetch-depth']).toBe(0);}
    if(step.run){
      expect(step.run).not.toContain('${{');
      expect(step.run).not.toContain('configuration-authorization.mjs');
    }
  }
  expect(d.permissions).toEqual({contents:'read','pull-requests':'read'});
  const triggers={pull_request:{types:['opened','synchronize','reopened']},push:{branches:['**']}};
  expect(d.on).toEqual(triggers);
  const product=YAML.parse(await readFile('.github/workflows/steward-source.yml','utf8'));
  expect(product.on).toEqual(triggers);
  expect(d.jobs.summary.if).toBe('${{ always() && ('+d.jobs.scope.if+') }}');
});
it('builds the admitted product source with its packaging command and attests the selected attachments',async()=>{
  const workflow=YAML.parse(await readFile('templates/release/steward-release-publish.yml','utf8'));
  const delivery=workflow.jobs.delivery;
  expect(delivery.name).toBe('delivery/root');
  expect(delivery.needs).toBe('admit');
  expect(workflow.jobs.admit.needs).toBe('controller');
  const [source,build,attest,upload]=delivery.steps;
  expect(source.with.ref).toBe('${{ inputs.source_sha }}');
  expect(build.run).toBe('bash .github/scripts/build-release.sh');
  expect(build.env.RELEASE_VERSION).toBe('${{ needs.admit.outputs.version }}');
  expect(attest.uses).toMatch(/^actions\/attest@[0-9a-f]{40}$/);
  expect(attest.with['subject-path']).toBe('dist/release/*');
  expect(upload.with.path).toBe(attest.with['subject-path']);
  expect(upload.with['if-no-files-found']).toBe('error');
});
it('activates the trusted policy tool paths before validation outside its checkout',async()=>{
  const d=YAML.parse(await readFile('.github/workflows/pr-validation-native.yml','utf8'));
  for(const job of Object.values(d.jobs) as any[]){
    const installed=job.steps.findIndex((s:any)=>s.uses?.startsWith('jdx/mise-action@'));
    if(installed<0)continue;
    const activated=job.steps.findIndex((s:any)=>s.run==='mise bin-paths | tac >> "$GITHUB_PATH"');
    expect(activated).toBeGreaterThan(installed);
    expect(job.steps[activated]).toMatchObject({'working-directory':'policy',shell:'bash',env:{MISE_SAFE:'1',MISE_LOCKED:'1',MISE_NODE_COMPILE:'false'}});
    expect(job.steps[installed].with.env).toBe(false);
    const execution=job.steps.findIndex((s:any)=>/^(?:npm|node)\b/m.test(s.run??''));
    expect(activated).toBeLessThan(execution);
  }
});

it('binds WinGet execution to the controller tool before channel credentials are present',async()=>{
  const d=YAML.parse(await readFile('templates/release/steward-release-channels.yml','utf8'));
  for(const name of ['winget-submit','winget-verify']) {
    const steps=d.jobs[name].steps;
    const install=steps.findIndex((s:any)=>s.uses?.startsWith('jdx/mise-action@'));
    const resolve=steps.findIndex((s:any)=>s.id==='winget-tool');
    const business=steps.findIndex((s:any)=>s.name==='business-'+name);
    expect(steps[install].with).toMatchObject({working_directory:'controller',install_args:'--locked',env:false,persist_github_token:false});
    expect(resolve).toBeGreaterThan(install);expect(business).toBeGreaterThan(resolve);
    expect(steps[resolve].env).toBeUndefined();
    expect(steps[resolve].run).toContain('mise -C controller which wingetcreate');
    expect(steps[resolve].run).toContain('"exe=$exe" >> $env:GITHUB_OUTPUT');
    expect(steps[business].env.WINGETCREATE_EXE).toBe('${{ steps.winget-tool.outputs.exe }}');
    expect(steps[business].run).toContain('& $env:WINGETCREATE_EXE update SPLRAD.LayerScape.Deployer --version $version --urls "$url|x64" --out generated --format yaml');
    expect(steps[business].run).not.toMatch(/\bmise\b/);
    expect(steps.filter((s:any)=>s.run).map((s:any)=>s.run).join('\n')).not.toMatch(/mise -C product/);
  }
});
it('verifies exact and default WinGet downloads without executing the installer',async()=>{
  const workflow=YAML.parse(await readFile('templates/release/steward-release-channels.yml','utf8'));
  for(const job of ['winget-submit','winget-verify']){
    const script=workflow.jobs[job].steps.find((s:any)=>s.name==='business-'+job).run;
    expect(script).toContain('Invoke-WebRequest -Uri $urls[0] -OutFile');
    expect(script).toContain("foreach ($selection in @('exact','default'))");
    expect(script).toContain('WINGET_DOWNLOAD_BYTES');
    expect(script).not.toMatch(/winget uninstall|@\('install'|WINGET_INSTALLED_BYTES/);
  }
});
