import {discover_risk_issues as find,inspect_issue_forensics as inspect,
  summarize_delivery_health as health} from '../src'
import {clean} from '../src/security'
import {risk} from '../src/domain'

import {mockGet} from './forgeApiMock'
jest.mock('@forge/api',()=>jest.requireActual('./forgeApiMock'))
const project={projectKey:'DEMO'}, input={issueKey:'DEMO-1'}
const updated='2026-12-10T00:00:00Z'
const fields={updated,status:{name:'Review',statusCategory:{key:'indeterminate',name:'In Progress'}},
  assignee:null,summary:'x'.repeat(130)}
const item={key:'DEMO-1',fields}
const url=(i=0)=>new URL(mockGet.mock.calls[i][0].value,'https://jira.invalid')
function reply(data:unknown,status=200,after?:string){
  mockGet.mockResolvedValueOnce({status,ok:status===200,json:async()=>data,headers:{get:()=>after}})
}
beforeEach(()=>{
  jest.useFakeTimers({now:Date.parse('2026-12-20T00:00:00Z')})
  jest.spyOn(console,'log').mockImplementation(()=>{})
  mockGet.mockReset()
})
afterEach(()=>{jest.useRealTimers()})

test('GET, safe JQL and cursor, local scoring',async()=>{
  const token='a&fields=*+#'
  reply({issues:[item,{key:'DEMO-2',fields:{...fields,priority:{name:'High'},duedate:'2026-12-19'}}],
    nextPageToken:'more'})
  const result=await find({input:{...project,nextPageToken:token,statuses:'["Review"]',riskTypes:['stale']}})
  expect(result).toMatchObject({ok:true,meta:{truncated:true},data:{returnedCount:2,nextPageToken:'more',
    issues:[{key:'DEMO-2',riskScore:75},{summary:'x'.repeat(120),daysSinceUpdate:10,riskScore:35}]}})
  const q=url().searchParams
  expect(q.get('jql')).toBe('project = "DEMO" AND status IN ("Review") ORDER BY updated DESC, key ASC')
  expect(q.get('nextPageToken')).toBe(token)
  expect(q.getAll('fields')).toHaveLength(1)
  expect(mockGet.mock.calls[0][1].method).toBe('GET')
  for(const name of ['Highest','high','CRITICAL','Blocker','P0','P1']){
    const issue={...item,fields:{...fields,priority:{name}}}
    expect(risk(issue,Date.now(),5).riskTags).toContain('high_priority')
  }
  for(const name of ['High Impact','P10','Not Critical']){
    expect(risk({...item,fields:{...fields,priority:{name}}},Date.now(),5).riskTags)
      .not.toContain('high_priority')
  }
})
test.each([{jql:'x'},{projectKey:'A'},{limit:31},{staleDays:0},{statuses:['X" OR 1']},
  {riskTypes:['__proto__']},{statuses:['x\n']},{assigneeAccountId:'a@b'},{nextPageToken:'x'.repeat(513)}])(
  'invalid %j',async p=>{
    expect(await find({...project,...p})).toMatchObject({ok:false,error:{code:'INVALID_INPUT',retryable:false}})
    expect(mockGet).not.toHaveBeenCalled()
  })
test.each([401,403,404])('indistinguishable %i',async status=>{
  reply({},status)
  expect((await inspect(input)).error).toEqual({code:'FORBIDDEN_OR_NOT_FOUND',
    message:'Unavailable or access denied.',retryable:false})
  expect(mockGet).toHaveBeenCalledTimes(1)
})
test('retry cap',async()=>{
  for(let n=0;n<3;n++) reply({},429)
  const r=find(project)
  await jest.advanceTimersByTimeAsync(1600)
  expect(await r).toMatchObject({error:{code:'RATE_LIMITED',retryable:true},meta:{durationMs:1600}})
  expect(mockGet).toHaveBeenCalledTimes(3)
})
test.each([429,502,503,504])('Retry-After %i',async status=>{
  reply({},status,'2')
  reply({issues:[]})
  const r=find(project)
  await jest.advanceTimersByTimeAsync(2000)
  expect(await r).toMatchObject({ok:true,meta:{durationMs:2000}})
})
test('optional failure',async()=>{
  reply(item)
  reply({},403)
  expect(await inspect(input)).toMatchObject({ok:true,data:{recentComments:[]},
    meta:{warnings:[{code:'PARTIAL_DATA',retryable:false},{code:'PARTIAL_DATA'}]}})
})
test('ADF, secret split, bounce, dependencies',async()=>{
  const doc={type:'doc',content:[{type:'paragraph',content:['a@b.co Bear','er xyz 13800138000']
    .map(text=>({type:'text',text}))}]}
  const histories=['Review','Open','Review'].map((toString,i)=>({created:updated,
    items:[{field:'status',fromString:i===1?'Review':'Open',toString}]}))
  reply({...item,fields:{...fields,description:doc,issuelinks:[{type:{name:'Blocks'},inwardIssue:item}]},
    changelog:{histories}})
  reply({comments:[{body:doc,created:updated}]})
  const masked='[REDACTED_EMAIL] [REDACTED_SECRET] [REDACTED_PHONE]'
  expect(await inspect(input)).toMatchObject({data:{issue:{descriptionSnippet:masked},
    forensics:{currentStatusDwellDays:10,statusTransitionCount:3,reopenOrBounceCount:2},
    dependencies:{blockedBy:[{key:item.key}],blocks:[]},recentComments:[{bodySnippet:masked}]}})
  expect(url(1).searchParams.get('orderBy')).toBe('-created')
  expect(clean('Token: xyz AKIA'+'A'.repeat(16))).toBe('[REDACTED_SECRET] [REDACTED_SECRET]')
  expect(JSON.stringify((console.log as jest.Mock).mock.calls)).not.toMatch(/xyz|13800138000|a@b\.co/)
  for(const [fromString,toString,count] of [
    ['Done','Open',1],['Closed','In Progress',1],['Resolved','Review',1],
    ['Review','Reopen',1],['Review','Reopened',1],['Done','Closed',0],
    ['Review','Reopened Later',0],['Unresolved','Open',0]
  ] as const){
    const change={created:updated,items:[{field:'status',fromString,toString}]}
    reply({...item,changelog:{histories:[change]}})
    expect(await inspect({...input,commentLimit:0})).toMatchObject({
      data:{forensics:{statusTransitionCount:1,reopenOrBounceCount:count}}})
  }
})
test('zero rows',async()=>{
  reply({issues:[],isLast:true})
  expect(await health(project)).toMatchObject({data:{sampledCount:0,sampleCapped:false,healthScore:100,
    statusBreakdown:[],topBottleneckStatus:null,assigneeWorkloadTop:[]}})
})
test('bounded sample',async()=>{
  const rows=(n:number,start:number)=>Array.from({length:n},(_,i)=>({...item,key:'DEMO-'+(start+i)}))
  reply({issues:rows(100,1),nextPageToken:'b'})
  reply({issues:rows(20,101),nextPageToken:'c'})
  expect(await health({...project,maxSampleIssues:120})).toMatchObject({meta:{truncated:true},
    data:{sampledCount:120,sampleCapped:true,topBottleneckStatus:'Review',riskSummary:{staleCount:120}}})
  expect(mockGet).toHaveBeenCalledTimes(2)
  expect(url(1).searchParams.get('maxResults')).toBe('20')
  expect(url(1).searchParams.get('nextPageToken')).toBe('b')
})
test.each([8000,12000])('deadline %i including body',async ms=>{
  if(ms===12000) mockGet.mockImplementationOnce(()=>new Promise(resolve=>
    setTimeout(()=>resolve({ok:true,status:200,json:async()=>item}),6500)))
  mockGet.mockResolvedValueOnce({ok:true,status:200,json:()=>new Promise(()=>{})})
  const r=inspect(input)
  await jest.advanceTimersByTimeAsync(ms)
  expect(await r).toMatchObject({error:{code:'UPSTREAM_TIMEOUT',retryable:true},meta:{durationMs:ms}})
})

test('latest 50 status changes, link direction and text caps',async()=>{
  const histories=Array.from({length:53},(_,i)=>({
    created:new Date(Date.parse(updated)+i*86400000/10).toISOString(),
    items:[{field:'status',fromString:'Review',toString:'QA'},{field:'priority'}]}))
  const links=Array(12).fill({type:{name:'Blocks'},outwardIssue:item})
  reply({...item,fields:{...fields,description:'x'.repeat(510),labels:Array(11).fill('QA'),issuelinks:links},
    changelog:{histories}})
  reply({comments:Array(11).fill({created:updated,body:'a'.repeat(301)})})
  const r=await inspect({...input,commentLimit:10})
  expect(r).toMatchObject({meta:{truncated:true},data:{forensics:{statusTransitionCount:50,
    lastStatusChangedAt:histories[52].created},issue:{descriptionSnippet:'x'.repeat(500)}}})
  if(!r.data||!('issue' in r.data)) throw Error('missing detail')
  expect(r.data.issue.labels).toHaveLength(10)
  expect(r.data.dependencies.blocks).toHaveLength(10)
  expect(r.data.recentComments).toHaveLength(10)
  expect(r.data.recentComments[0].bodySnippet).toHaveLength(300)
  expect(clean('x'.repeat(499)+'\u{1F680}z',500)).toBe('x'.repeat(499)+'\u{1F680}')
})
test('disabled sections do not fetch',async()=>{
  reply(item)
  expect(await inspect({...input,includeChangelog:false,commentLimit:0})).toMatchObject({
    data:{recentComments:[],forensics:{statusTransitionCount:null,isStale:true}}})
  expect(mockGet).toHaveBeenCalledTimes(1)
  expect(url().searchParams.has('expand')).toBe(false)
})
test('page two unavailable, distinct people with same name',async()=>{
  reply({issues:['id1','id1','id2'].map((accountId,i)=>({key:'DEMO-'+(i+1),
    fields:{...fields,assignee:{accountId,displayName:'Sam'}}})),nextPageToken:'b'})
  reply({},500)
  expect(await health(project)).toMatchObject({ok:true,meta:{truncated:true,warnings:[{code:'PARTIAL_DATA'}]},
    data:{sampleCapped:true,healthScore:72,assigneeWorkloadTop:[{openCount:2},{openCount:1}]}})
  expect(mockGet).toHaveBeenCalledTimes(2)
})
test('errors do not leak, no retry for generic failures',async()=>{
  mockGet.mockRejectedValueOnce(new Error('private@example.org'))
  const r=await find(project)
  expect(r.error?.code).toBe('INTERNAL_ERROR')
  expect(JSON.stringify(r)).not.toContain('private')
  expect(mockGet).toHaveBeenCalledTimes(1)
})
const blocked={...project,riskTypes:['blocked']}
function linked(n:number,incoming=false){
  const end=incoming?{inwardIssue:item}:{outwardIssue:item}
  return {key:'DEMO-'+n,fields:{...fields,summary:'Review',issuelinks:[{type:{name:'Blocks'},...end}]}}
}
test('filtered empty page keeps cursor',async()=>{
  for(let n=2;n<=4;n++) reply({issues:[linked(n)],nextPageToken:'page'+n})
  reply({issues:[linked(5,true)],isLast:true})
  const p={...project,riskTypes:'["blocked"]',limit:1}
  const r=await find(p)
  expect(r).toMatchObject({meta:{truncated:true},
    data:{issues:[],scannedPages:3,returnedCount:0,nextPageToken:'page4'}})
  expect(mockGet).toHaveBeenCalledTimes(3)
  expect(url().searchParams.get('jql')).toContain('statusCategory != Done')
  if(!r.data||!('nextPageToken' in r.data)) throw Error('missing cursor')
  expect(await find({...p,nextPageToken:r.data.nextPageToken})).toMatchObject({
    data:{issues:[{key:'DEMO-5'}],scannedPages:1,nextPageToken:null}})
  expect(url(3).searchParams.get('nextPageToken')).toBe('page4')
})
test('limits and typed flags',async()=>{
  for(const p of [{issueKey:'DEMO-0'},{commentLimit:11},{includeChangelog:1}])
    expect((await inspect({...input,...p})).error?.code).toBe('INVALID_INPUT')
  for(const p of [{maxSampleIssues:201},{lookbackDays:6},{staleDays:91}])
    expect((await health({...project,...p})).error?.code).toBe('INVALID_INPUT')
  expect(mockGet).not.toHaveBeenCalled()
})

test('route values',async()=>{
  const token='x?&= +#%2F'
  reply({issues:[]})
  await find({...project,statuses:['QA Sign-Off','Security Review','R&D \u2713'],nextPageToken:token})
  const path=mockGet.mock.calls[0][0].value
  expect(path).toContain('/rest/api/3/search/jql?jql=project%20%3D%20%22DEMO%22')
  expect(path).toContain('QA%20Sign-Off%22%2C%22Security%20Review%22%2C%22R%26D%20%E2%9C%93')
  expect(url().searchParams.get('jql')).toContain('status IN ("QA Sign-Off","Security Review","R&D \u2713")')
  expect(path).toContain('&maxResults=15&fields=status%2Cpriority')
  expect(path).toMatch(/&nextPageToken=x%3F%26%3D%20%2B%23%252F$/)
  expect(url().searchParams.get('nextPageToken')).toBe(token)
})
test('issue routes',async()=>{
  reply(item)
  reply({comments:[]})
  await inspect(input)
  expect(mockGet.mock.calls[0][0].value).toMatch(/^\/rest\/api\/3\/issue\/DEMO-1\?fields=status%2C[^&]+&expand=changelog$/)
  expect(mockGet.mock.calls[1][0].value).toBe('/rest/api/3/issue/DEMO-1/comment?orderBy=-created&maxResults=5')
})
test('blocked candidates',async()=>{
  const closed={...item,fields:{status:{statusCategory:{key:'done'}}}}
  reply({issues:[linked(2,true),linked(3),
    {key:'DEMO-4',fields:{...fields,issuelinks:[{type:{name:'Blocks'},inwardIssue:closed}]}},
    {...item,fields:{...fields,status:{name:'On Hold'}}}]})
  const r=await find(blocked)
  const q=url().searchParams.get('jql')
  expect(q).not.toContain('~')
  expect(q).toContain('AND (status IN ("Blocked","On Hold","Impeded","Waiting") OR issueLinkType = "is blocked by")')
  expect(r.data).toMatchObject({scannedPages:1,returnedCount:2,issues:[{key:'DEMO-1'},{key:'DEMO-2'}]})
  for(const name of ['Blocked','On Hold','Impeded','Waiting']){
    expect(risk({...item,fields:{...fields,status:{name}}},Date.now(),5).riskTags).toContain('blocked')
  }
  const issuelinks=[
    {type:{inward:'is blocked by'},inwardIssue:{key:'DEMO-5'}},
    {type:{inward:'Blocked By'},inwardIssue:{key:'DEMO-6'}},
    {type:{outward:'blocks'},outwardIssue:{key:'DEMO-7'}},
    {type:{outward:'Is Blocking'},outwardIssue:{key:'DEMO-8'}},
    {type:{outward:'also blocks'},outwardIssue:{key:'DEMO-9'}}
  ]
  reply({...item,fields:{...fields,issuelinks}})
  expect(await inspect({...input,commentLimit:0,includeChangelog:false})).toMatchObject({
    data:{dependencies:{blockedBy:[{key:'DEMO-5'},{key:'DEMO-6'}],blocks:[{key:'DEMO-7'},{key:'DEMO-8'}]}}})
})
test('mixed risks',async()=>{
  reply({issues:[item,linked(2,true)],nextPageToken:'more'})
  const r=await find({...project,riskTypes:['blocked','stale']})
  expect(r.data).toMatchObject({scannedPages:1,returnedCount:2,nextPageToken:'more',
    issues:[{key:'DEMO-2'},{key:'DEMO-1'}]})
  expect(mockGet).toHaveBeenCalledTimes(1)
  expect(url().searchParams.get('jql')).not.toMatch(/issueLinkType|status IN|~/)
})
test('30 outward links cannot hide an older inward blocker',async()=>{
  reply({issues:Array.from({length:30},(_,i)=>linked(i+2)),nextPageToken:'x&+?#'})
  const older=linked(32,true)
  older.fields.updated='2026-09-01T00:00:00Z'
  reply({issues:[older],isLast:true})
  const r=await find({...blocked,limit:30})
  expect(r).toMatchObject({ok:true,meta:{truncated:false},data:{sortScope:'page',scannedPages:2,
    returnedCount:1,nextPageToken:null,issues:[{key:'DEMO-32',riskTags:expect.arrayContaining(['blocked'])}]}})
  expect(url(1).searchParams.get('nextPageToken')).toBe('x&+?#')
  expect(url(1).searchParams.get('jql')).toBe(url().searchParams.get('jql'))
  expect(mockGet).toHaveBeenCalledTimes(2)
})
test('remaining slots preserve cursor and page ranking',async()=>{
  const urgent=linked(4,true)
  reply({issues:[linked(2,true),linked(3)],nextPageToken:'b'})
  reply({issues:[{...urgent,fields:{...urgent.fields,priority:{name:'High'}}}],nextPageToken:'c'})
  reply({issues:[linked(5,true)],isLast:true})
  const p={...blocked,limit:2}
  const r=await find(p)
  expect(r.data).toMatchObject({returnedCount:2,scannedPages:2,sortScope:'page',
    issues:[{key:'DEMO-4'},{key:'DEMO-2'}],nextPageToken:'c'})
  expect(mockGet).toHaveBeenCalledTimes(2)
  expect((await find({...p,nextPageToken:'c'})).data).toMatchObject({issues:[{key:'DEMO-5'}],nextPageToken:null})
  expect([0,1,2].map(i=>url(i).searchParams.get('maxResults'))).toEqual(['2','1','2'])
  expect([0,1,2].map(i=>url(i).searchParams.get('nextPageToken'))).toEqual([null,'b','c'])
})
test('explicit statuses use local direction',async()=>{
  const outgoing=linked(2), incoming=linked(3,true)
  outgoing.fields.status.name='QA Sign-Off'
  incoming.fields.status.name='Security Review'
  reply({issues:[outgoing],nextPageToken:'b'})
  reply({issues:[incoming]})
  const r=await find({...blocked,statuses:['QA Sign-Off','Security Review']})
  expect(r.data).toMatchObject({scannedPages:2,issues:[{key:'DEMO-3'}]})
  expect(url().searchParams.get('jql')).toContain('status IN ("QA Sign-Off","Security Review")')
  expect(url().searchParams.get('jql')).not.toContain('issueLinkType')
})
test('short budget preserves unconsumed cursor',async()=>{
  mockGet.mockImplementationOnce(()=>new Promise(resolve=>setTimeout(()=>resolve({
    ok:true,status:200,json:async()=>({issues:[linked(2)],nextPageToken:'b'})}),4500)))
  const r=find(blocked)
  await jest.advanceTimersByTimeAsync(4500)
  expect(await r).toMatchObject({ok:true,meta:{durationMs:4500,truncated:true},
    data:{scannedPages:1,nextPageToken:'b',returnedCount:0}})
  expect(mockGet).toHaveBeenCalledTimes(1)
})
test('failed follow-up preserves its input cursor',async()=>{
  reply({issues:[linked(2,true)],nextPageToken:'b'})
  reply({},500)
  expect(await find(blocked)).toMatchObject({ok:true,meta:{warnings:[{code:'PARTIAL_DATA'}]},
    data:{scannedPages:1,returnedCount:1,nextPageToken:'b'}})
})
test('cyclic cursor stops with warning',async()=>{
  reply({issues:[linked(2)],nextPageToken:'b'})
  reply({issues:[linked(3)],nextPageToken:'a'})
  expect(await find({...blocked,nextPageToken:'a'})).toMatchObject({
    meta:{truncated:true,warnings:[{code:'PARTIAL_DATA'}]},data:{scannedPages:2,nextPageToken:null}})
  expect(mockGet).toHaveBeenCalledTimes(2)
})
test('oversized upstream page cannot advance past unseen matches',async()=>{
  reply({issues:[linked(2,true),linked(3,true)],nextPageToken:'b'})
  expect(await find({...blocked,limit:1})).toMatchObject({ok:false,error:{code:'INTERNAL_ERROR'}})
})
test('page scope',async()=>{
  reply({issues:[item],nextPageToken:'second'})
  expect(await find({...project,limit:30})).toMatchObject({
    data:{sortScope:'page',nextPageToken:'second'},meta:{truncated:true}})
  expect(mockGet).toHaveBeenCalledTimes(1)
  expect(url().searchParams.get('maxResults')).toBe('30')
  expect(url().searchParams.has('nextPageToken')).toBe(false)
})
const ago=(n:number,ms=0)=>new Date(Date.now()-n*86400000-ms).toISOString()
test('90 days stale',async()=>{
  reply({issues:[{...item,fields:{...fields,updated:ago(90)}}]})
  const r=await health({...project,lookbackDays:30})
  expect(url().searchParams.get('jql')).toBe('project = "DEMO" AND statusCategory != Done ORDER BY updated ASC')
  expect(r.data).toMatchObject({lookbackDays:30,updatedWithinLookbackCount:0,sampledCount:1,
    riskSummary:{staleCount:1},stalenessBuckets:{over14d:1},healthScore:65})
})
test('lookback boundary',async()=>{
  reply({issues:[ago(30,1),ago(30),ago(1)].map((updated,i)=>({key:'DEMO-'+(i+1),fields:{...fields,updated}}))})
  expect((await health(project)).data).toMatchObject({lookbackDays:30,updatedWithinLookbackCount:2,
    sampledCount:3,riskSummary:{staleCount:2},stalenessBuckets:{under3d:1,over14d:2}})
})
