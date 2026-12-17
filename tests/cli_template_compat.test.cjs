// Exercise the real CLI archive consumer when overriding its tar dependency.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const cli=path.dirname(require.resolve('@capacitor/cli/package.json'));
const {extractTemplate}=require(path.join(cli,'dist/util/template.js'));

for(const [archive,expected] of [
    ['android-template.tar.gz','app/src/main/AndroidManifest.xml'],
    ['capacitor-cordova-android-plugins.tar.gz','src/main/AndroidManifest.xml'],
]) test(`Capacitor extracts ${archive} with the patched archive dependency`,async()=>{
    const scratch=path.join(root,'.build');
    await fs.mkdir(scratch,{recursive:true});
    const work=await fs.mkdtemp(path.join(scratch,'cli-template-compat-'));
    try {
        const destination=path.join(work,'Generated native project with spaces');
        await extractTemplate(path.join(cli,'assets',archive),destination);
        assert.match(await fs.readFile(path.join(destination,expected),'utf8'),/<manifest\b/);
        assert.ok((await fs.stat(path.join(destination,'build.gradle'))).isFile());
    } finally {
        const resolved=await fs.realpath(work), allowed=(await fs.realpath(scratch))+path.sep;
        assert.ok(resolved.startsWith(allowed),'Cleanup stays within the project scratch directory');
        await fs.rm(resolved,{recursive:true,force:true});
    }
});
