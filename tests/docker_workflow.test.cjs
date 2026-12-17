// Publishing policy and the actual workflow's tag shell block; no Docker push/run.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const workflow=fs.readFileSync(path.join(root,'.github/workflows/docker-publish.yml'),'utf8');

test('Docker publishing is manual-only, multi-platform, and reports immutable identity',()=>{
    const triggers=workflow.match(/^on:\r?\n([\s\S]*?)(?=^\S)/m)?.[1];
    assert.ok(triggers);
    assert.deepEqual([...triggers.matchAll(/^  ([a-z_]+):/gm)].map(m=>m[1]),['workflow_dispatch']);
    assert.match(workflow,/platforms: linux\/amd64,linux\/arm64\/v8/);
    const qemu=workflow.indexOf('uses: docker/setup-qemu-action@'),buildx=workflow.indexOf('uses: docker/setup-buildx-action@');
    assert.ok(qemu>=0 && buildx>qemu,'ARM64 QEMU setup must precede Buildx');
    assert.match(workflow,/org\.opencontainers\.image\.revision=\$\{\{ github\.sha \}\}/);
    assert.match(workflow,/IMAGE_DIGEST: \$\{\{ steps\.build\.outputs\.digest \}\}/);
    assert.doesNotMatch(workflow,/ssh |scp |docker load|compose .*up|workflow_run:/);
});

test('the actual tag step preserves stable, preview and branch tags plus commit-date-shortsha',()=>{
    const block=workflow.match(/- name: Compute tags\r?\n\s+id: tags\r?\n\s+run: \|\r?\n([\s\S]*?)(?=\r?\n      - name:)/);
    assert.ok(block,'Tag shell step is missing');
    const script=block[1].replace(/^          /gm,'');
    const scratch=path.join(root,'.build');fs.mkdirSync(scratch,{recursive:true});
    const directory=fs.mkdtempSync(path.join(scratch,'docker-workflow-tags-'));
    const bash=process.platform==='win32'?'C:/Program Files/Git/bin/bash.exe':'bash';
    const git=(...args)=>execFileSync('git',args,{cwd:directory,encoding:'utf8',windowsHide:true,
        env:{...process.env,GIT_AUTHOR_DATE:'2026-11-15T12:00:00Z',GIT_COMMITTER_DATE:'2026-11-15T12:00:00Z'}}).trim();
    try{
        git('init','--quiet');
        git('-c','user.name=Workflow Test','-c','user.email=workflow-test@example.invalid','commit','--allow-empty','--quiet','-m','Generated tag fixture');
        const short=git('rev-parse','--short','HEAD');
        const file=path.join(directory,'tags.sh');fs.writeFileSync(file,script);
        for(const [branch,alias]of [['main','latest'],['master','latest'],['develop','preview'],['feature/manual.image_build--test','feature-manual-image-build-test']]){
            const output=path.join(directory,'output');fs.writeFileSync(output,'');
            execFileSync(bash,[file.replaceAll('\\','/')],{cwd:directory,windowsHide:true,
                env:{...process.env,GITHUB_REF_NAME:branch,GITHUB_OUTPUT:output.replaceAll('\\','/')}});
            assert.equal(fs.readFileSync(output,'utf8').trim(),`tags=vargajoe/media-catalog:${alias},vargajoe/media-catalog:20261115-${short}`);
        }
    }finally{
        assert.equal(path.dirname(fs.realpathSync(directory)),fs.realpathSync(scratch));
        fs.rmSync(directory,{recursive:true,force:true});
    }
});
