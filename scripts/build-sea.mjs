import fs from 'node:fs'
import path from 'node:path'
import {stripTypeScriptTypes,isBuiltin} from 'node:module'
import {execFileSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {parseArgs} from 'node:util'

const {platform,arch}=process
const win=platform==='win32',mac=platform==='darwin'
if(!['win32','linux','darwin'].includes(platform)||!['x64','arm64'].includes(arch)||win&&arch!=='x64'){
  throw Error('Unsupported SEA target '+platform+'/'+arch)
}
const {values:{out}}=parseArgs({options:{out:{type:'string'}}})
if(out!==undefined&&!out.trim())throw Error('--out requires a file path')
const target=win?'windows-amd64.exe':platform+'-'+(arch==='x64'?'amd64':'arm64')
const custom=out&&path.resolve(out)
process.chdir(path.resolve(import.meta.dirname,'..'))
const output=custom||path.resolve('bin','slim-cc-'+target)
const alias=path.resolve('bin/slim-cc.exe')
const stage=path.resolve('dist',win?'slim-cc.exe':'slim-cc')
if([stage,process.execPath].some(p=>path.relative(output,p)===''))throw Error('Invalid output path')
fs.mkdirSync('dist',{recursive:true})
const utf8=file=>fs.readFileSync(file,'utf8')
const assets=Object.fromEntries(fs.readdirSync('prompts').sort().map(n=>[n,utf8('prompts/'+n)]))
for(const key of ['guardrails.txt','tools.txt','reminders.json','system.md','plan.md','summary.md']){
  if(!assets[key]?.trim())throw Error('Missing prompt '+key)
}
const modules=fs.readdirSync('src',{recursive:true}).filter(f=>f.endsWith('.ts')).map(f=>'src/'+f.replaceAll('\\','/')).sort()

for(const file of ['core/auth','core/skills','providers/index','providers/openai']){
  if(!modules.includes('src/'+file+'.ts'))throw Error('Missing runtime module '+file)
}
for(const name of ['Agent','Skill','TaskOutput','TaskStop']){
  if(!assets['tools.txt'].split(/\r?\n/).some(line=>line.startsWith(name+'|')))throw Error('Missing tool '+name)
}

// The source tree uses static one-line imports and named declarations. Reject
// unknown syntax instead of leaking external dependencies into the executable.
function link(id){
  const names=[]
  const js=stripTypeScriptTypes(utf8(id).replace(/^#![^\n]*/,''))
    .replace(/^import\s+(.+?)\s+from\s+['"]([^'"]+)['"];?\s*$/gm,(_,spec,request)=>{
      const builtin=isBuiltin(request)
      const ref=builtin?request:path.posix.join(path.posix.dirname(id),request)
      if(!builtin&&!modules.includes(ref))throw Error(id+' cannot link '+request)
      const binding=spec.replace(/\s+as\s+/g,':')
      return 'const '+binding+' = '+(builtin?'require':'load')+'('+JSON.stringify(ref)+');'
    })
    .replace(/^export ((?:async )?(?:class|function|const|let|var)) (\w+)/gm,(_,kind,name)=>{
      names.push(name)
      return kind+' '+name
    })
    .replaceAll('import.meta.url','require("node:url").pathToFileURL(__filename).href')
  if(/^\s*(?:import|export)\b/m.test(js))throw Error('Unsupported module syntax in '+id)
  return 'factories['+JSON.stringify(id)+'] = function(exports){\n'+js+'\nObject.assign(exports,{'+names.join(',')+'});\n};'
}
const bundle=[
  '"use strict";',
  'const __prompts = Object.freeze('+JSON.stringify(assets)+');',
  'const factories=Object.create(null), cache=Object.create(null);',
  'function load(id){ if(!cache[id])factories[id](cache[id]={}); return cache[id]; }',
  ...modules.map(link),
  'load("src/cli.ts");'
].join('\n')
const config={main:'dist/bundle.cjs',output:'dist/sea-prep.blob',disableExperimentalSEAWarning:true,useCodeCache:false}
fs.writeFileSync(config.main,bundle)
fs.writeFileSync('dist/sea-config.json',JSON.stringify(config,null,2)+'\n')
const run=(file,args)=>execFileSync(file,args,{windowsHide:true,encoding:'utf8'})
const version=JSON.parse(utf8('package.json')).version
if(run(process.execPath,[config.main,'--version']).trim()!==version)throw Error('Bundle smoke check failed')
execFileSync(process.execPath,['--experimental-sea-config','dist/sea-config.json'],{stdio:'inherit',windowsHide:true})

// Modify a private staging copy, never the host Node binary. Only publish a
// binary whose fuse, resource data and CLI entry point all passed inspection.
const fuse='NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'
const blob=path.resolve(config.output)
const invoke=(file,args)=>execFileSync(file,args,{stdio:'inherit',windowsHide:true})

function injectWindows(){
  const pe=fs.readFileSync(stage)
  const header=pe.readUInt32LE(0x3c)
  if(pe.toString('ascii',0,2)!=='MZ'||pe.readUInt32LE(header)!==0x4550)throw Error('Invalid PE image')
  const optional=header+24
  const magic=pe.readUInt16LE(optional)
  if(![0x10b,0x20b].includes(magic))throw Error('Unsupported PE optional header')
  const security=optional+(magic===0x20b?112:96)+4*8
  const cert=pe.readUInt32LE(security),length=pe.readUInt32LE(security+4)
  pe.fill(0,security,security+8)
  fs.writeFileSync(stage,cert>0&&cert+length===pe.length?pe.subarray(0,cert):pe)
  invoke(process.env.PYTHON||'python.exe',['-I','-B','-S','scripts/sea-resource.py',stage,blob])
  const image=fs.readFileSync(stage)
  const marker=fuse+':0'
  const offset=image.indexOf(marker)
  if(offset<0||offset!==image.lastIndexOf(marker))throw Error('Expected exactly one Node SEA fuse')
  if(image.readBigUInt64LE(security)!==0n)throw Error('Invalid PE security directory')
  image[offset+marker.length-1]=49
  fs.writeFileSync(stage,image)
}

function injectUnix(){
  fs.chmodSync(stage,0o755)
  if(mac)invoke('codesign',['--remove-signature',stage])
  const args=[stage,'NODE_SEA_BLOB',blob,'--sentinel-fuse',fuse]
  if(mac)args.push('--macho-segment-name','NODE_SEA')
  try{invoke('postject',args)}
  catch(error){
    if(error.code!=='ENOENT')throw error
    invoke('npx',['--yes','postject@1.0.0-alpha.6',...args])
  }
  if(mac){
    invoke('codesign',['--sign','-',stage])
    invoke('codesign',['--verify',stage])
  }
  fs.chmodSync(stage,0o755)
}

// Stage next to the target before replacing it. --out may be on another volume.
function publish(file){
  fs.mkdirSync(path.dirname(file),{recursive:true})
  const temp=file+'.'+randomUUID()+'.tmp'
  try{
    fs.copyFileSync(stage,temp,fs.constants.COPYFILE_EXCL)
    if(!win)fs.chmodSync(temp,0o755)
    fs.renameSync(temp,file)
  }finally{fs.rmSync(temp,{force:true})}
}

fs.rmSync(stage,{force:true})
fs.copyFileSync(process.execPath,stage,fs.constants.COPYFILE_EXCL)
try{
  if(win)injectWindows()
  else injectUnix()
  const image=fs.readFileSync(stage)
  if(!image.includes(fuse+':1')||!image.includes(fs.readFileSync(blob)))throw Error('SEA resource validation failed')
  if(run(stage,['--version']).trim()!==version)throw Error('SEA smoke check failed')
  publish(output)
  const sha256=createHash('sha256').update(image).digest('hex')
  if(win&&!custom){
    publish(alias)
    fs.writeFileSync(path.join(path.dirname(output),'SHA256SUMS.txt'),
      [output,alias].map(file=>sha256+'  '+path.basename(file)+'\n').join(''))
  }
  console.log(JSON.stringify({output,platform,arch,modules:modules.length,prompts:Object.keys(assets).length,
    bytes:image.length,sha256},null,2))
}finally{fs.rmSync(stage,{force:true})}
