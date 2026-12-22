export const BLOCKED_WORDS=['Blocked','On Hold','Impeded','Waiting'] as const
export const weights = {stale:25, blocked:35, overdue:25, unassigned:10, high_priority:15}
export type Risk = keyof typeof weights
export type Tool = 'discover_risk_issues'|'inspect_issue_forensics'|'summarize_delivery_health'
const messages = {
  INVALID_INPUT:'Invalid tool parameters.',
  FORBIDDEN_OR_NOT_FOUND:'Unavailable or access denied.',
  RATE_LIMITED:'Jira rate limit reached.',
  UPSTREAM_TIMEOUT:'Request timed out.',
  PARTIAL_DATA:'Some data is unavailable.',
  INTERNAL_ERROR:'Unable to complete the request.'
}
export class Fault extends Error {
  constructor(readonly code:keyof typeof messages){ super(messages[code]) }
  info(){
    const {code,message}=this
    return {code,message,retryable:code==='RATE_LIMITED'||code==='UPSTREAM_TIMEOUT'}
  }
}
type Named = {name?:string}
type Person = {displayName?:string,accountId?:string}
type Status = Named & {statusCategory?:Named & {key?:string}}
type LinkEnd = {key:string,fields?:{summary?:string,status?:Status,priority?:Named}}
export type Link = {type?:Named & {inward?:string,outward?:string},inwardIssue?:LinkEnd,outwardIssue?:LinkEnd}
export type History = {created:string,items:{field:string,fieldId?:string,fromString?:string,toString?:string}[]}
export type Comment = {author?:Person,created:string,body:unknown}
export type Issue = {
  key:string
  fields:{
    summary?:string,description?:unknown,status:Status,priority?:Named,issuetype?:Named,
    assignee?:Person|null,reporter?:Person,updated:string,created?:string,duedate?:string|null,
    labels?:string[],issuelinks?:Link[]
  }
  changelog?:{histories:History[],total?:number}
}
export type Page = {issues:Issue[],nextPageToken?:string,isLast?:boolean}
