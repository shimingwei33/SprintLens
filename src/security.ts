import {BLOCKED_WORDS, Fault, Risk, weights} from './types'

function invalid():never { throw new Fault('INVALID_INPUT') }
const project=/^[A-Z][A-Z0-9_]{1,15}$/
const issue=/^[A-Z][A-Z0-9_]{1,15}-[1-9][0-9]{0,6}$/
const controls=/[\p{Cc}\p{Cf}\u2028\u2029]/u
function str(x:unknown,re:RegExp){
  return typeof x==='string' && re.test(x) ? x : invalid()
}
function num(x:unknown,d:number,min:number,max:number){
  if(x===undefined) return d
  return typeof x==='number' && Number.isInteger(x) && x>=min && x<=max ? x : invalid()
}
function object(x:unknown){
  if(!x || typeof x!=='object'||Array.isArray(x)) invalid()
  return x as Record<string,unknown>
}
function read(raw:unknown,keys:string){
  const src=object(raw), wrapped=Object.hasOwn(src,'input')
  if(wrapped && Object.keys(src).some(k=>k!=='input'&&k!=='context')) invalid()
  const p=wrapped?object(src.input):src
  if(Object.keys(p).some(k=>k!=='context'&&!keys.split(' ').includes(k))) invalid()
  return p
}
function list(x:unknown,n:number,valid:(s:string)=>boolean):string[]{
  if(typeof x==='string' && x.length<=4096){
    try { x=JSON.parse(x) } catch { invalid() }
  }
  if(!Array.isArray(x)||x.length>n) invalid()
  for(const s of x) if(typeof s!=='string'||!valid(s)) invalid()
  return [...new Set<string>(x)]
}
export function discovery(raw:unknown){
  const p=read(raw,'projectKey riskTypes staleDays statuses assigneeAccountId limit nextPageToken')
  const risks=p.riskTypes===undefined?Object.keys(weights).slice(0,4):
    list(p.riskTypes,5,s=>Object.hasOwn(weights,s))
  if(!risks.length) invalid()
  return {
    projectKey:str(p.projectKey,project),riskTypes:risks as Risk[],
    staleDays:num(p.staleDays,5,1,90),limit:num(p.limit,15,1,30),
    statuses:p.statuses===undefined?[]:list(p.statuses,10,s=>
      s.length<=80 && !!s.trim() && [...s].length<=40 && !/["'“”‘’]/.test(s) && !controls.test(s)),
    account:p.assigneeAccountId===undefined?undefined:str(p.assigneeAccountId,/^[\w:-]{1,128}$/),
    token:p.nextPageToken===undefined?undefined:str(p.nextPageToken,/^[^\p{Cc}]{1,512}$/u)
  }
}
export function inspection(raw:unknown){
  const p=read(raw,'issueKey commentLimit includeChangelog')
  const history=p.includeChangelog===undefined?true:p.includeChangelog
  if(typeof history!=='boolean') invalid()
  return {issueKey:str(p.issueKey,issue),limit:num(p.commentLimit,5,0,10),history}
}
export function overview(raw:unknown){
  const p=read(raw,'projectKey lookbackDays staleDays maxSampleIssues')
  return {projectKey:str(p.projectKey,project),days:num(p.lookbackDays,30,7,180),
    staleDays:num(p.staleDays,5,1,90),max:num(p.maxSampleIssues,100,20,200)}
}
const quote=(s:string)=>'"'+s.replace(/["\\]/g,'\\$&')+'"'
export const blockedOnly=(p:ReturnType<typeof discovery>)=>
  p.riskTypes.length===1 && p.riskTypes[0]==='blocked'
export function jql(p:ReturnType<typeof discovery>|ReturnType<typeof overview>){
  const terms=['project = '+quote(p.projectKey)]
  if('days' in p) return terms[0]+' AND statusCategory != Done ORDER BY updated ASC'
  const statusIn=(names:readonly string[])=>'status IN ('+names.map(quote).join(',')+')'
  terms.push(p.statuses.length?statusIn(p.statuses):'statusCategory != Done')
  // A blocked-only predicate would drop other risks in an OR search.
  if(!p.statuses.length && blockedOnly(p))
    terms.push('('+statusIn(BLOCKED_WORDS)+' OR issueLinkType = "is blocked by")')
  if(p.account) terms.push('assignee = '+quote(p.account))
  return terms.join(' AND ')+' ORDER BY updated DESC, key ASC'
}

// Keep adjacent ADF text nodes together even when formatting changes mid-secret.
function plain(x:unknown):string{
  if(typeof x==='string') return x
  const stack=[x], parts:string[]=[]
  while(stack.length){
    const node=stack.pop()
    if(!node||typeof node!=='object') continue
    const {type,text,content}=object(node)
    if(type==='text' && typeof text==='string') parts.push(text)
    if(['paragraph','hardBreak','heading','codeBlock'].includes(String(type))) parts.push(' ')
    if(Array.isArray(content)) for(let i=content.length-1;i>=0;i--) stack.push(content[i])
  }
  return parts.join('')
}
export function clean(x:unknown,max=120,meta?:{truncated:boolean}){
  const s=plain(x).replace(/\p{Cf}/gu,'').replace(/[\s\p{Cc}]+/gu,' ').trim()
    .replace(/(?:bearer|token|api[_ -]?key|secret[_ -]?access[_ -]?key)["']? *(?:[:=] *| +)["']?(?:bearer +)?[^\s,;"'&<>]+/gi,'[REDACTED_SECRET]')
    .replace(/(?:AKIA|ASIA)[A-Z0-9]{16}|ATATT[A-Za-z0-9_=-]{10,}|eyJ[\w-]+\.[\w-]+\.[\w-]+/g,'[REDACTED_SECRET]')
    .replace(/(?<![\w.%+-])[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi,'[REDACTED_EMAIL]')
    .replace(/(?<!\d)\+?(?:\d[ ().-]*){9,14}\d(?!\d)/g,'[REDACTED_PHONE]')
  let out='', n=0
  for(const ch of s){
    if(n++===max){ if(meta) meta.truncated=true; break }
    out+=ch
  }
  return out
}
