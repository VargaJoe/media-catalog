// The four stock packages are available synchronously, including offline.
// The CLI and the application use the same source and file format.
(function (root) {
    'use strict';
    const format = typeof module !== 'undefined' ? require('./skin-format.js') : root.SkinFormat;
    const [main,publication,,personal,notes,,,catalog] = format.groups.map(group => {
        if (typeof group === 'string') return group;
        const fields = group[1].split(' ');
        return {id:fields[0],title:group[0],fields};
    });
    const regular = [main,publication,'type',personal,notes,'characters','links'];
    const classic = `:root {
  --catalog-bg: #f8fafb;
  --catalog-surface: #ffffff;
  --catalog-text: #172d42;
  --catalog-muted: #586b79;
  --catalog-border: #d7e0e5;
  --catalog-soft: #edf3f0;
  --catalog-primary: #174d3a;
  --catalog-on-primary: #ffffff;
}
[data-theme="dark"] {
  --catalog-bg: #101c24;
  --catalog-surface: #192b35;
  --catalog-text: #edf4f4;
  --catalog-muted: #b0c0c9;
  --catalog-border: #344b55;
  --catalog-soft: #223940;
  --catalog-primary: #8cd5af;
  --catalog-on-primary: #103a2b;
}`;
    const collection = `:root {
  --catalog-bg: #3a3a3a;
  --catalog-surface: #ffffff;
  --catalog-text: #17283f;
  --catalog-muted: #566477;
  --catalog-border: #dce2eb;
  --catalog-soft: #e6edfe;
  --catalog-primary: #0369a1;
  --catalog-on-primary: #ffffff;
}`;
    const common = {format:1,version:'1.0.0',author:'VargaJoe Media Catalog'};
    const compact = {id:'publisher',title:'Kiadás',fields:['publisher','publication_year','format','location']};
    const card = format.cardFields.filter(key => key !== 'extra');
    const presets = [
        {
            manifest:{...common,id:'dense-v1',name:'Borítópolc',description:'Álló borítók rácsban, részletes gyorsnézettel.'},
            library:{template:'grid',card}, details:{template:'cover'}, theme:classic,
            quickview:{customizable:true,sections:regular}
        },
        {
            manifest:{...common,id:'comfortable-v1',name:'Lista',description:'Kompakt sorok és rövid, hatmezős gyorsnézet.'},
            library:{template:'list',card}, details:{template:'rows'}, theme:classic,
            quickview:{customizable:true,sections:[
                {...compact,title:'Alapadatok',fields:[...compact.fields,'rating','notes']}
            ]}
        },
        {
            manifest:{...common,id:'detailed-v1',name:'Részletes',description:'Bővített kártyák, tagolt adatlap és katalógusdátumok.'},
            library:{template:'expanded',card:format.cardFields}, details:{template:'columns'}, theme:classic,
            quickview:{customizable:true,sections:[...regular,catalog]}
        },
        {
            manifest:{...common,id:'timeline-v1',name:'Gyűjtemény',description:'Világos kártyák sötét háttéren, elöl a saját példány adataival.'},
            library:{template:'collection',card}, details:{template:'cards'}, theme:collection,
            quickview:{customizable:true,sections:[personal,catalog,compact,notes,'links']}
        }
    ];
    if (typeof module !== 'undefined') module.exports = presets;
    else root.SkinPresets = presets;
})(globalThis);
