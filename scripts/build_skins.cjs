// Build portable VMCS packages without a running catalog or native toolchain.
const fs = require('node:fs');
const path = require('node:path');
const archive = require('../static/skin-archive.js');
const format = require('../static/skin-format.js');
const presets = require('../static/skin-presets.js');
const root = path.resolve(__dirname,'..');
const example = path.join(root,'examples/amber');
const pulsar = path.join(root,'examples/pulsar');
const pulsarNext = path.join(root,'examples/pulsar-next');
const folio = path.join(root,'examples/folio');

function readFolder(folder) {
    const files = new Map();
    for (const name of format.packageFiles) {
        const file = path.join(folder,name);
        if (fs.existsSync(file)) files.set(name,new Uint8Array(fs.readFileSync(file)));
    }
    return files;
}

function build(folder,output) {
    const packages = folder ? [readFolder(folder)] : [
        ...presets.map(source => format.files({...source,manifest:{
            ...source.manifest,id:'vmcs-copy-'+source.manifest.id,name:source.manifest.name+' – másolat'
        }})),
        readFolder(example),
        readFolder(pulsar),
        readFolder(pulsarNext),
        readFolder(folio)
    ];
    for (const files of packages) {
        const skin = format.compile(files);
        const bytes = archive.write(files);
        fs.mkdirSync(output,{recursive:true});
        const file = path.join(output,skin.id+'.vmcs');
        fs.writeFileSync(file,bytes);
        console.log(file);
    }
}
if (require.main === module) build(process.argv[2],process.argv[3] || path.join(root,'.build/skin-packages'));
module.exports = {readFolder,example,pulsar,pulsarNext,folio};
