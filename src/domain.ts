import {BLOCKED_WORDS,Comment,Issue,Link,Risk,weights} from './types'
import {clean} from './security'
import type {Jira} from './jiraClient'

const days=(date:string,now:number)=>Math.max(0,Math.floor((now-Date.parse(date))/86400000))
const done=(s?:Issue['fields']['status'])=>
  (s?.statusCategory?.key||s?.statusCategory?.name)?.toLowerCase()==='done'
const high=/^(highest|high|critical|blocker|p[01])$/i
const isBlockedStatus=(s='')=>BLOCKED_WORDS.some(w=>w.toLowerCase()===s.trim().toLowerCase())
function direction(l:Link){
  const inward=!!l.inwardIssue
  const phrase=(inward?l.type?.inward:l.type?.outward)?.trim()
  if(/^(is blocked by|blocked by)$/i.test(phrase||'')) return 'blockedBy'
  if(/^(blocks|is blocking)$/i.test(phrase||'')) return 'blocks'
  if(/^blocks$/i.test(l.type?.name||'')) return inward?'blockedBy':'blocks'
}
function base({key,fields:f}:Issue,j?:Jira){
  return {key,summary:clean(f.summary,120,j),status:clean(f.status.name)||'Unknown',
    statusCategory:clean(f.status.statusCategory?.name||f.status.statusCategory?.key)||'Unknown',
    priority:clean(f.priority?.name)||null,
    assigneeName:f.assignee?clean(f.assignee.displayName)||'Unknown':'Unassigned',
    updatedAt:f.updated,dueDate:f.duedate||null}
}
export function risk(item:Issue,now:number,threshold:number,j?:Jira){
  const f=item.fields, age=days(f.updated,now)
  const blocked=isBlockedStatus(f.status.name) ||
    f.issuelinks?.some(l=>direction(l)==='blockedBy' &&
      !done((l.inwardIssue||l.outwardIssue)?.fields?.status))
  const riskTags:Risk[]=[]
  if(age>=threshold) riskTags.push('stale')
  if(blocked) riskTags.push('blocked')
  if(f.duedate && f.duedate<new Date(now).toISOString().slice(0,10)) riskTags.push('overdue')
  if(!f.assignee) riskTags.push('unassigned')
  if(high.test(f.priority?.name||'')) riskTags.push('high_priority')
  const riskScore=Math.min(100,riskTags.reduce((n,t)=>n+weights[t],0))
  return {...base(item,j),issueType:clean(f.issuetype?.name)||null,daysSinceUpdate:age,riskTags,riskScore}
}
export const isDone=(i:Issue)=>done(i.fields.status)

function timeline(item:Issue,include:boolean,j:Jira){
  const log=item.changelog, isStale=days(item.fields.updated,j.start)>=5
  if(!include||!Array.isArray(log?.histories)){
    if(include) j.partial('changelog')
    return {currentStatusDwellDays:null,statusTransitionCount:null,reopenOrBounceCount:null,
      lastStatusChangedAt:null,isStale}
  }
  const histories=log.histories.slice().sort((a,b)=>Date.parse(b.created)-Date.parse(a.created))
  let incomplete=(log.total??histories.length)>histories.length
  const changes:{at:string,from?:string,to?:string}[]=[]
  scan: for(const h of histories){
    if(!Array.isArray(h.items)||!Number.isFinite(Date.parse(h.created))){ incomplete=true; continue }
    for(const i of h.items){
      if((i?.fieldId||i?.field)?.toLowerCase()!=='status') continue
      if(changes.length===50){ j.truncated=true; break scan }
      changes.push({at:h.created,from:i.fromString?.trim().toLowerCase(),to:i.toString?.trim().toLowerCase()})
    }
  }
  if(incomplete) j.partial('changelog')
  const seen=new Set<string>(), closed=/^(done|closed|resolved)$/i
  let rebounds=0
  for(const {from,to} of changes.reverse()){
    if(from) seen.add(from)
    if(to && from!==to && (seen.has(to)||(closed.test(from||'')&&!closed.test(to))
      || /^(reopen|reopened)$/i.test(to))) rebounds++
    if(to) seen.add(to)
  }
  const last=changes.at(-1)?.at||null, since=last||(!incomplete && item.fields.created)
  return {currentStatusDwellDays:since && Number.isFinite(Date.parse(since))?days(since,j.start):null,
    statusTransitionCount:changes.length,reopenOrBounceCount:rebounds,lastStatusChangedAt:last,isStale}
}

export function inspect(item:Issue,include:boolean,comments:Comment[],j:Jira){
  const f=item.fields
  function links(side:'blocks'|'blockedBy'){
    const list=(f.issuelinks||[]).filter(l=>direction(l)===side)
    if(list.length>10) j.truncated=true
    return list.slice(0,10).flatMap(l=>{
      const other=l.inwardIssue||l.outwardIssue
      if(!other?.key){ j.partial('links'); return [] }
      const fields=other.fields
      return [{key:other.key,summary:clean(fields?.summary,120,j),status:clean(fields?.status?.name)||null,
        priority:clean(fields?.priority?.name)||null}]
    })
  }
  if((f.labels?.length||0)>10) j.truncated=true
  return {
    issue:{...base(item,j),descriptionSnippet:clean(f.description,500,j),
      reporterName:clean(f.reporter?.displayName)||null,createdAt:f.created||null,
      labels:(f.labels||[]).slice(0,10).map(s=>clean(s))},
    forensics:timeline(item,include,j),dependencies:{blockedBy:links('blockedBy'),blocks:links('blocks')},
    recentComments:comments.map(c=>({authorName:clean(c.author?.displayName)||'Unknown',
      createdAt:c.created,bodySnippet:clean(c.body,300,j)}))
  }
}

export function aggregate(projectKey:string,items:Issue[],sampleCapped:boolean,now:number,threshold:number,lookbackDays:number){
  const groups=new Map<string,{status:string,statusCategory:string,count:number,sum:number}>()
  const people=new Map<string,{assigneeName:string,openCount:number,highPriorityCount:number,staleCount:number}>()
  const counts={staleCount:0,overdueCount:0,blockedCount:0,unassignedCount:0,highPriorityOpenCount:0}
  const buckets={under3d:0,d3to7:0,d7to14:0,over14d:0}
  let open=0,totalRisk=0,assigned=0,updatedWithinLookbackCount=0
  const cutoff=now-lookbackDays*86400000
  for(const item of items){
    const updated=Date.parse(item.fields.updated)
    if(updated>=cutoff && updated<=now) updatedWithinLookbackCount++
    const {status,statusCategory,assigneeName,daysSinceUpdate:d,riskTags:tags,riskScore}=risk(item,now,threshold)
    const id=JSON.stringify([status,statusCategory])
    const g=groups.get(id)||{status,statusCategory,count:0,sum:0}
    g.count++
    g.sum+=d
    groups.set(id,g)
    buckets[d<3?'under3d':d<7?'d3to7':d<=14?'d7to14':'over14d']++
    if(isDone(item)) continue
    open++
    totalRisk+=riskScore
    const stale=+tags.includes('stale'), urgent=+tags.includes('high_priority')
    counts.staleCount+=stale
    counts.highPriorityOpenCount+=urgent
    counts.overdueCount+=+tags.includes('overdue')
    counts.blockedCount+=+tags.includes('blocked')
    const user=item.fields.assignee
    if(!user){ counts.unassignedCount++; continue }
    assigned++
    const uid=user.accountId||assigneeName
    const p=people.get(uid)||{assigneeName,openCount:0,highPriorityCount:0,staleCount:0}
    p.openCount++
    p.highPriorityCount+=urgent
    p.staleCount+=stale
    people.set(uid,p)
  }
  const statusBreakdown=[...groups.values()].sort((a,b)=>b.sum/b.count-a.sum/a.count)
    .map(({sum,...g})=>({...g,avgDaysSinceUpdate:+(sum/g.count).toFixed(2)}))
  const top=[...people.values()].sort((a,b)=>b.openCount-a.openCount).slice(0,8)
  const penalty=assigned>=2?20*Math.max(0,top[0].openCount/assigned-0.5):0
  return {projectKey,sampledCount:items.length,sampleCapped,lookbackDays,updatedWithinLookbackCount,
    healthScore:open?Math.max(0,Math.round(100-totalRisk/open-penalty)):100,
    statusBreakdown,riskSummary:counts,stalenessBuckets:buckets,assigneeWorkloadTop:top,
    topBottleneckStatus:statusBreakdown.find(g=>g.count>=2)?.status??null}
}
