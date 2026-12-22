import {Fault,Issue,Comment,Tool} from './types'
import {blockedOnly,discovery,inspection,overview,jql} from './security'
import {Jira} from './jiraClient'
import {aggregate,inspect,isDone,risk} from './domain'

function usable(item:Issue,j:Jira){
  const f=item?.fields
  if(item?.key && f?.status && Number.isFinite(Date.parse(f.updated))) return true
  j.partial('issue')
  return false
}
function optional(e:unknown,j:Jira,part:string){
  if(e instanceof Fault && e.code==='UPSTREAM_TIMEOUT') throw e
  j.partial(part)
}

async function discoverPage(p:ReturnType<typeof discovery>,j:Jira){
  const query=jql(p), maxPages=blockedOnly(p)?3:1
  const matches=new Map<string,ReturnType<typeof risk>>()
  const seen=new Set<string>()
  let token=p.token, scannedPages=0
  while(scannedPages<maxPages && matches.size<p.limit){
    // Reserve a full request window before starting an optional page.
    if(scannedPages && j.remaining()<8000) break
    if(token) seen.add(token)
    let page
    try {
      // No slicing of matches: consume the entire Jira page before advancing.
      page=await j.search(query,p.limit-matches.size,false,token)
    } catch(e){
      if(!scannedPages || !(e instanceof Fault) || e.code!=='INTERNAL_ERROR') throw e
      j.partial('scan')
      break
    }
    scannedPages++
    for(const item of page.issues){
      if(!usable(item,j)||(!p.statuses.length && isDone(item))||matches.has(item.key)) continue
      const issue=risk(item,j.start,p.staleDays,j)
      if(issue.riskTags.some(t=>p.riskTypes.includes(t))) matches.set(item.key,issue)
    }
    token=page.cursor
    if(!token) break
    if(seen.has(token)){
      j.partial('cursor')
      token=undefined
      break
    }
  }
  j.truncated ||= !!token
  const issues=[...matches.values()].sort((a,b)=>b.riskScore-a.riskScore||a.key.localeCompare(b.key))
  return {projectKey:p.projectKey,sortScope:'page' as const,scannedPages,
    returnedCount:issues.length,nextPageToken:token||null,issues}
}

export function handler(name:Tool){
  return async(raw:unknown)=>{
    const j=new Jira()
    let key:string|null=null
    const run=async()=>{
      if(name==='discover_risk_issues'){
        const p=discovery(raw)
        key=p.projectKey
        return discoverPage(p,j)
      }
      if(name==='inspect_issue_forensics'){
        const p=inspection(raw)
        key=p.issueKey
        const item=await j.issue(key,p.history)
        if(!usable(item,j)) throw new Fault('INTERNAL_ERROR')
        let comments:Comment[]=[]
        if(p.limit){
          try {
            const page=await j.comments(key,p.limit)
            if(!Array.isArray(page.comments)) throw new Fault('INTERNAL_ERROR')
            comments=page.comments.slice(0,p.limit)
            if(Math.max(page.total||0,page.comments.length)>p.limit) j.truncated=true
          } catch(e){ optional(e,j,'comments') }
        }
        return inspect(item,p.history,comments,j)
      }
      const p=overview(raw)
      key=p.projectKey
      const items=new Map<string,Issue>()
      let token:string|undefined, capped=false
      for(let page=0;page<2;page++){
        try {
          const batch=await j.search(jql(p),Math.min(100,p.max-items.size),true,token)
          for(const i of batch.issues) if(usable(i,j)&&!isDone(i)) items.set(i.key,i)
          capped=batch.more
          token=batch.cursor
          if(!token||items.size>=p.max) break
        } catch(e){
          if(!page) throw e
          optional(e,j,'page2')
          break
        }
      }
      j.truncated ||= capped
      return aggregate(key,[...items.values()],capped,j.start,p.staleDays,p.days)
    }
    let data:Awaited<ReturnType<typeof run>>|undefined, failure:Fault|undefined
    try { data=await run(); j.remaining() }
    catch(e){ failure=e instanceof Fault?e:new Fault('INTERNAL_ERROR') }
    const durationMs=Date.now()-j.start, ok=!failure
    const warnings=!failure && j.warnings.size?[...j.warnings].map(part=>({
      ...new Fault('PARTIAL_DATA').info(),message:'Incomplete '+part+'.'
    })):undefined
    console.log({event:'sprintlens',requestId:crypto.randomUUID(),toolName:name,key,ok,
      errorCode:failure?.code||warnings?.[0].code||null,durationMs,jiraCallsCount:j.calls,truncated:j.truncated})
    const meta={truncated:j.truncated,fetchedAt:new Date().toISOString(),durationMs,warnings}
    return failure?{ok,error:failure.info(),meta}:{ok,data,meta}
  }
}
