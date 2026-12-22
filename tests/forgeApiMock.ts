import type * as Forge from '@forge/api'

export const mockGet=jest.fn()
const sdk=jest.requireActual<typeof Forge>('@forge/api')

// Validated issue keys contain only URL-safe characters. Check every value
// independently against the actual SDK before returning its branded Route.
export function route(parts:TemplateStringsArray,...values:(string|number)[]){
  const expected=values.reduce<string>((s,v,i)=>s+encodeURIComponent(v)+parts[i+1],parts[0])
  const actual=sdk.route(parts,...values)
  if(actual.value!==expected) throw Error('Route encoding mismatch')
  return actual
}
export default {asUser:()=>({requestJira:mockGet})}
