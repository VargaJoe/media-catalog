// Execute the actual Docker web-identity build step against disposable inputs.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');
const {spawnSync}=require('node:child_process');
const dockerfile=fs.readFileSync(path.join(__dirname,'../Dockerfile'),'utf8');
const match=dockerfile.match(/^RUN node -e '([\s\S]*?)'\r?$/m);
assert.ok(match,'Docker web-identity step must exist');
const command=match[1].replace(/\\\r?\n/g,' ');
function run(version,config){
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'media-catalog-web-build-'));
    try{
        fs.mkdirSync(path.join(directory,'static'));
        fs.writeFileSync(path.join(directory,'VERSION'),version+'\n');
        fs.writeFileSync(path.join(directory,'static/client-config.js'),'window.MEDIA_CATALOG_CLIENT = '+JSON.stringify(config)+';\n');
        const result=spawnSync(process.execPath,['-e',command],{cwd:directory,encoding:'utf8',windowsHide:true});
        const output={window:{}};
        vm.runInNewContext(fs.readFileSync(path.join(directory,'static/client-config.js'),'utf8'),output);
        return {status:result.status,config:JSON.parse(JSON.stringify(output.window.MEDIA_CATALOG_CLIENT))};
    }finally{
        assert.equal(path.dirname(fs.realpathSync(directory)),fs.realpathSync(os.tmpdir()));
        fs.rmSync(directory,{recursive:true,force:true});
    }
}
test('Docker web build takes VERSION and preserves browser-only settings',()=>{
    const original={native:false,platform:'web',version:'0.4.0',requestTimeoutMs:3210,futureSetting:true};
    const result=run('1.2.3-beta.1',original);
    assert.equal(result.status,0);
    assert.deepEqual(result.config,{...original,version:'1.2.3-beta.1'});
    assert.match(dockerfile,/COPY --from=photo-assets \/app\/static\/client-config\.js \/app\/static\/client-config\.js/);
});
test('Docker refuses invalid version or a native client masquerading as web',()=>{
    assert.notEqual(run('invalid build',{native:false,platform:'web',version:'old'}).status,0);
    assert.notEqual(run('1.2.3-beta.1',{native:true,platform:'android',version:'old'}).status,0);
});
