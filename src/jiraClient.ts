import api,{route} from '@forge/api'
import {Comment,Fault,Issue,Page} from './types'

const core='status,priority,assignee,updated,duedate,issuelinks'
const searchFields=core+',summary,issuetype'
const detailFields=core+',summary,description,reporter,created,labels'
const timeout=()=>new Fault('UPSTREAM_TIMEOUT')
type Path=ReturnType<typeof route>

export class Jira {
  readonly start=Date.now()
  calls=0
  truncated=false
  readonly warnings=new Set<string>()
  partial(part:string){
    this.truncated=true
    this.warnings.add(part)
  }
  remaining(){
    const ms=this.start+12000-Date.now()
    if(ms<=0) throw timeout()
    return ms
  }

  private async attempt(path:Path){
    const ms=Math.min(8000,this.remaining()), end=Date.now()+ms
    const controller=new AbortController()
    let timer:ReturnType<typeof setTimeout>|undefined
    const expire=new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>{reject(timeout()); controller.abort()},ms)
    })
    const send=async()=>{
      this.calls++
      const r=await api.asUser().requestJira(path,{method:'GET',signal:controller.signal})
      return {status:r.status,body:r.ok?await r.json() as unknown:undefined,
        after:r.headers?.get('Retry-After')}
    }
    try {
      const result=await Promise.race([send(),expire])
      if(Date.now()>=end) throw timeout()
      return result
    } catch(e){
      if(e instanceof Fault) throw e
      const err=e as {name?:string,status?:number}
      if(err?.name==='AbortError'||Date.now()>=end) throw timeout()
      return {status:err?.name==='NEEDS_AUTHENTICATION_ERR'?401:err?.status||0,
        body:undefined,after:null}
    } finally { clearTimeout(timer) }
  }

  private async get<T>(path:Path):Promise<T>{
    for(let i=0;;i++){
      const {status,body,after}=await this.attempt(path)
      if(status===200 && body && typeof body==='object') return body as T
      if([401,403,404].includes(status)) throw new Fault('FORBIDDEN_OR_NOT_FOUND')
      if(![429,502,503,504].includes(status)||i===2)
        throw new Fault(status===429?'RATE_LIMITED':status===400?'INVALID_INPUT':'INTERNAL_ERROR')
      const wait=after && /^\d+$/.test(after)?Number(after)*1000:
        after?Date.parse(after)-Date.now():NaN
      const delay=wait>=0?Math.min(wait,3000):[400,1200][i]
      if(delay>=this.remaining()) throw timeout()
      await new Promise(resolve=>setTimeout(resolve,delay))
    }
  }

  async search(query:string,size:number,light:boolean,token?:string){
    const fields=light?core:searchFields
    const path=token
      ? route`/rest/api/3/search/jql?jql=${query}&maxResults=${size}&fields=${fields}&nextPageToken=${token}`
      : route`/rest/api/3/search/jql?jql=${query}&maxResults=${size}&fields=${fields}`
    const page=await this.get<Page>(path)
    if(!Array.isArray(page.issues)) throw new Fault('INTERNAL_ERROR')
    // A cursor past an oversized page would skip the unconsumed tail.
    if(page.issues.length>size){
      if(!light) throw new Fault('INTERNAL_ERROR')
      this.partial('page')
    }
    const next=page.isLast===true?undefined:page.nextPageToken
    const more=!!next || page.isLast===false || page.issues.length>size
    const cursor=typeof next==='string' && next.length<=512 && next!==token && !/[\p{Cc}]/u.test(next)?next:undefined
    if(more&&!cursor) this.partial('cursor')
    return {issues:page.issues.slice(0,size),cursor,more}
  }
  issue(key:string,history:boolean){
    return this.get<Issue>(history
      ? route`/rest/api/3/issue/${key}?fields=${detailFields}&expand=changelog`
      : route`/rest/api/3/issue/${key}?fields=${detailFields}`)
  }
  comments(key:string,n:number){
    return this.get<{comments:Comment[],total?:number}>(
      route`/rest/api/3/issue/${key}/comment?orderBy=-created&maxResults=${n}`)
  }
}
