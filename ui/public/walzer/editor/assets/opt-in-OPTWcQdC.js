import{l as e}from"./index-CY073vsC.js";var t=/^import\s*(?:\{([^}]*)\}|\*\s*as\s+([A-Za-z_$][\w$]*))\s*from\s*(["'])walzerjs\3[ \t]*;?/m;function n(n,r){let i=[...new Set(r)];if(!i.length)return[];let a=t.exec(n);if(!a)return[{from:0,to:0,insert:i.map(t=>e(t)+`
`).join(``)}];let o=[],s=`samples`;if(a[2])s=`${a[2]}.samples`;else{let e=a[1],t=/\bsamples\s+as\s+([A-Za-z_$][\w$]*)/.exec(e);if(t)s=t[1];else if(!/\bsamples\b/.test(e)){let e=a.index+a[0].indexOf(`{`)+1,t=n[e]===`
`;o.push({from:e,to:e,insert:t?`
  samples,`:` samples,`})}}let c=i.map(t=>e(t,s)),l=a.index+a[0].length,u=n.indexOf(`
`,l),d=u<0?n.length:u,f=n.slice(l,d);if(/^\s*(\/\/.*)?$/.test(f))o.push({from:d,to:d,insert:`\n${c.join(`
`)}`});else{let e=/^[ \t]*/.exec(f)[0].length;o.push({from:l,to:l+e,insert:`\n${c.join(`
`)}\n`})}return o}export{n as optInEdits};